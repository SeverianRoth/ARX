import {
  getBytes,
  getAddress,
  hexlify,
  Interface,
  isAddress,
  Transaction,
  type FeeData,
  type JsonRpcProvider,
  type TransactionLike,
  type TransactionRequest
} from 'ethers'

import type {
  EvmOutgoingTransaction,
  EvmPendingTransactionAction,
  WalletAssetId,
  WalletNetworkId
} from '../../shared/wallet'
import type {
  CustomEvmNetworkDefinition,
  CustomEvmNetworkId
} from '../../shared/assets'
import type {
  AddressValidation,
  BalanceSnapshot,
  BroadcastResult,
  ChainAdapter,
  ChainAdapterContext,
  ChainPublicAccount,
  ChainSendRequest,
  ChainSweepRequest,
  HistorySnapshot,
  JsonObject,
  ReceiveAddress,
  SigningKeyReference
} from '../chains/foundation/adapter'
import { EVM_CHAIN_DESCRIPTOR } from '../chains/evm/descriptor'
import { ChainAdapterError } from '../chains/foundation/errors'
import {
  createPreparedTransaction,
  type PreparedTransaction,
  type SignedTransaction,
  type VerifiedPreparedTransaction
} from '../chains/foundation/preparedTransaction'
import type { NetworkTransport } from '../network/transport'
import { selectEvmFees } from './evmFees'
import {
  getEvmFeePreviewWarning,
  getEvmNetworkConfig,
  getEvmNetworkConfigByChainId,
  isEvmBroadcastEnabled,
  type EvmFeePolicy,
  type EvmTokenConfig,
  type EvmTokenAssetId,
  type WalletIntegratedEvmNetworkId,
  type WalletIntegratedEvmNetworkConfig
} from './evmNetworks'
import {
  isRetryableEvmProviderError,
  withEvmProvider,
  type EvmRpcEndpointMetadata
} from './evmRpc'
import { EvmHistoryClient } from './evmHistory'
import { signEvmTransaction } from './evmSigning'
import { parseDecimalUnits } from './amounts'
import {
  legacyNetworkTransport,
  type ExistingWalletChainAccount,
  type PreviewPresentation
} from './chainAdapterSupport'

const ERC20_INTERFACE = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address,uint256) returns (bool)'
])
const EVM_PREVIEW_TTL_MS = 2 * 60_000

function isSpendableEvmRecipient(address: string): boolean {
  return isAddress(address) && BigInt(getAddress(address)) !== 0n
}

interface EvmAccountMetadata extends JsonObject {
  accountIndex: number
}

interface EvmChainAccount extends ExistingWalletChainAccount {
  chainId: 'evm'
  metadata: EvmAccountMetadata
}

interface EvmSendRequest extends ChainSendRequest<EvmChainAccount> {
  signingKey: SigningKeyReference
}

export interface EvmWalletConnectTransactionRequest {
  networkId: WalletIntegratedEvmNetworkId | CustomEvmNetworkId
  from: string
  signingKey: SigningKeyReference
  transaction: {
    chainId: number
    to: string
    value: bigint
    data: string
    accessList?: TransactionRequest['accessList']
  }
  metadata: JsonObject
  warnings: string[]
}

export interface CustomEvmAdapterNetwork {
  readonly networkId: string
  readonly name: string
  readonly chainId: number
  readonly nativeSymbol: string
  readonly rpcUrl: string
  readonly supportsEip1559: boolean
  /** Adding a custom RPC is an explicit opt-in; built-in mainnet policy is unchanged. */
  readonly allowBroadcast: boolean
}

export interface CustomEvmAdapterToken {
  readonly assetId: string
  readonly address: string
  readonly symbol: string
  readonly decimals: number
}

export interface CreateEvmChainAdapterOptions {
  readonly customNetwork?: CustomEvmAdapterNetwork
  readonly customToken?: CustomEvmAdapterToken
}

export function createCustomEvmNetworkAdapterOptions(
  network: CustomEvmNetworkDefinition
): CreateEvmChainAdapterOptions {
  const protectedNetwork = getEvmNetworkConfigByChainId(network.chainId)
  if (protectedNetwork) {
    throw new Error(
      `Custom EVM chain ID ${network.chainId} collides with ${protectedNetwork.name}`
    )
  }
  return {
    customNetwork: {
      networkId: network.id,
      name: network.name,
      chainId: network.chainId,
      nativeSymbol: network.nativeSymbol,
      rpcUrl: network.rpcUrl,
      supportsEip1559: network.supportsEip1559,
      // The saved custom-network flow validates the endpoint and chain ID
      // before it enters the profile catalog. Every broadcast still requires
      // ARX's immutable exact-preview confirmation.
      allowBroadcast: true
    }
  }
}

interface OperationalEvmNetwork {
  readonly networkId: string
  readonly name: string
  readonly chainId: number
  readonly nativeAssetId: string
  readonly nativeSymbol: string
  readonly nativeDecimals: number
  readonly rpcUrls: readonly string[]
  readonly rpcEndpoints?: readonly EvmRpcEndpointMetadata[]
  readonly fees: EvmFeePolicy
  readonly broadcastEnabled: boolean
  readonly feeWarning?: string
  readonly custom: boolean
}

interface OperationalEvmToken {
  readonly address: string
  readonly decimals: number
  readonly symbol: string
}

function evmAccount(account: ChainPublicAccount): EvmChainAccount {
  if (account.chainId !== 'evm' || !isAddress(account.address)) {
    throw new ChainAdapterError('invalid_request', 'EVM account metadata is invalid')
  }
  return account as EvmChainAccount
}

function operationalStaticNetwork(
  network: WalletIntegratedEvmNetworkConfig
): OperationalEvmNetwork {
  return {
    networkId: network.networkId,
    name: network.name,
    chainId: network.chainId,
    nativeAssetId: network.nativeAssetId,
    nativeSymbol: network.nativeSymbol,
    nativeDecimals: network.nativeDecimals,
    rpcUrls: network.rpcUrls,
    rpcEndpoints: network.rpcEndpoints,
    fees: network.fees,
    broadcastEnabled: isEvmBroadcastEnabled(network),
    feeWarning: getEvmFeePreviewWarning(network),
    custom: false
  }
}

function operationalCustomNetwork(
  network: CustomEvmAdapterNetwork
): OperationalEvmNetwork {
  return {
    networkId: network.networkId,
    name: network.name,
    chainId: network.chainId,
    nativeAssetId: `evm:native:${network.chainId}`,
    nativeSymbol: network.nativeSymbol,
    nativeDecimals: 18,
    rpcUrls: [network.rpcUrl],
    fees: {
      preferredEnvelope: network.supportsEip1559 ? 'eip1559' : 'legacy',
      acceptedEnvelopes: network.supportsEip1559
        ? ['eip1559', 'legacy']
        : ['legacy'],
      accounting: 'standard',
      previewCoverage: 'maximum-total'
    },
    broadcastEnabled: network.allowBroadcast,
    custom: true
  }
}

function getOperationalNetwork(
  networkId: string,
  options: CreateEvmChainAdapterOptions = {}
): OperationalEvmNetwork {
  const customNetwork = options.customNetwork
  return (
    customNetwork?.networkId === networkId
      ? operationalCustomNetwork(customNetwork)
      : (() => {
          const configured = getEvmNetworkConfig(networkId)
          if (!configured) throw new Error(`${networkId} is not an EVM network`)
          return operationalStaticNetwork(configured)
        })()
  )
}

function getConfig(
  assetId: string,
  networkId: string,
  options: CreateEvmChainAdapterOptions = {}
): { network: OperationalEvmNetwork; token?: OperationalEvmToken } {
  const network = getOperationalNetwork(networkId, options)
  const customToken = options.customToken
  const token =
    customToken?.assetId === assetId
      ? {
          address: getAddress(customToken.address.toLowerCase()),
          decimals: customToken.decimals,
          symbol: customToken.symbol
        }
      : undefined
  if (token) return { network, token }

  if (network.custom) {
    if (assetId === network.nativeAssetId) return { network }
    throw new Error(`${assetId.toUpperCase()} is not configured on ${networkId}`)
  }
  const staticNetwork = getEvmNetworkConfig(networkId)
  if (!staticNetwork) {
    throw new Error(`${networkId} is not an integrated EVM network`)
  }
  const configuredToken: EvmTokenConfig | undefined =
    assetId === staticNetwork.nativeAssetId
      ? undefined
      : staticNetwork.tokens[assetId as EvmTokenAssetId]
  if (assetId !== staticNetwork.nativeAssetId && !configuredToken) {
    throw new Error(`${assetId.toUpperCase()} is not configured on ${networkId}`)
  }
  return {
    network: operationalStaticNetwork(staticNetwork),
    token: configuredToken
      ? {
          address: configuredToken.address,
          decimals: configuredToken.decimals,
          symbol: assetId.toUpperCase()
        }
      : undefined
  }
}

async function getTokenBalance(
  provider: JsonRpcProvider,
  tokenAddress: string,
  owner: string
): Promise<bigint> {
  const result = await provider.call({
    to: tokenAddress,
    data: ERC20_INTERFACE.encodeFunctionData('balanceOf', [owner])
  })
  return ERC20_INTERFACE.decodeFunctionResult('balanceOf', result)[0] as bigint
}

async function assertErc20TransferSimulation(
  provider: JsonRpcProvider,
  networkId: string,
  tokenAddress: string,
  from: string,
  transferData: string
): Promise<void> {
  const result = await provider.call({
    from,
    to: tokenAddress,
    value: 0n,
    data: transferData
  })
  // A few legacy ERC-20 contracts return no data. SafeERC20-compatible
  // behavior accepts empty data, accepts an explicit true, and rejects false
  // or malformed return values before the wallet signs anything.
  if (result === '0x') return
  let accepted: boolean
  try {
    accepted = ERC20_INTERFACE.decodeFunctionResult('transfer', result)[0] as boolean
  } catch (error) {
    throw new ChainAdapterError(
      'broadcast_rejected',
      'ERC-20 transfer simulation returned malformed data',
      { chainId: 'evm', networkId, cause: error }
    )
  }
  if (!accepted) {
    throw new ChainAdapterError(
      'broadcast_rejected',
      'ERC-20 transfer simulation returned false',
      { chainId: 'evm', networkId }
    )
  }
}

async function fetchFeeData(
  provider: JsonRpcProvider,
  network: OperationalEvmNetwork
): Promise<Pick<FeeData, 'gasPrice' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>> {
  if (!network.fees.acceptedEnvelopes.includes('eip1559')) {
    const rawGasPrice = await provider.send('eth_gasPrice', [])
    const gasPrice =
      typeof rawGasPrice === 'string' ||
      typeof rawGasPrice === 'number' ||
      typeof rawGasPrice === 'bigint'
        ? BigInt(rawGasPrice)
        : null
    return {
      gasPrice,
      maxFeePerGas: null,
      maxPriorityFeePerGas: null
    }
  }
  return provider.getFeeData()
}

async function populateFees(
  provider: JsonRpcProvider,
  network: OperationalEvmNetwork,
  request: TransactionRequest,
  from: string
): Promise<{
  transaction: TransactionRequest
  fee: bigint
}> {
  const [estimatedGasLimit, feeData] = await Promise.all([
    provider.estimateGas({
      ...request,
      from
    }),
    fetchFeeData(provider, network)
  ])
  const gasLimit = paddedGasLimit(estimatedGasLimit, request)
  const selected = selectEvmFees(network.fees, request, gasLimit, feeData)
  return {
    transaction: selected.transaction,
    fee: selected.maximumFee
  }
}

function paddedGasLimit(
  estimatedGasLimit: bigint,
  request: TransactionRequest
): bigint {
  const hasContractExecution =
    estimatedGasLimit > 21_000n ||
    (typeof request.data === 'string' && request.data !== '0x')
  return hasContractExecution
    ? (estimatedGasLimit * 120n + 99n) / 100n
    : estimatedGasLimit
}

function isSendMaxRequest(request: ChainSendRequest): boolean {
  const sendMax = request.options?.sendMax
  if (sendMax !== undefined && typeof sendMax !== 'boolean') {
    throw new ChainAdapterError(
      'invalid_request',
      'EVM send-max must be a boolean'
    )
  }
  return sendMax === true
}

async function populateNativeSendMax(
  provider: JsonRpcProvider,
  network: OperationalEvmNetwork,
  request: Omit<TransactionRequest, 'value'>,
  from: string,
  balance: bigint
): Promise<{
  transaction: TransactionRequest
  fee: bigint
  amount: bigint
}> {
  if (network.fees.previewCoverage !== 'maximum-total') {
    throw new ChainAdapterError(
      'fee_unavailable',
      `Max is unavailable for native ${network.nativeSymbol} on ${network.name} because ARX cannot reserve a complete maximum network fee on this chain`
    )
  }
  if (balance <= 1n) {
    throw new ChainAdapterError(
      'insufficient_balance',
      `Insufficient ${network.nativeSymbol} balance for gas`
    )
  }

  let candidateAmount = 1n
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const populated = await populateFees(
      provider,
      network,
      { ...request, value: candidateAmount },
      from
    )
    if (balance <= populated.fee) {
      throw new ChainAdapterError(
        'insufficient_balance',
        `Insufficient ${network.nativeSymbol} balance for gas`
      )
    }
    const amount = balance - populated.fee
    if (amount === candidateAmount) {
      return {
        transaction: populated.transaction,
        fee: populated.fee,
        amount
      }
    }
    candidateAmount = amount
  }
  throw new ChainAdapterError(
    'fee_unavailable',
    'The native Max fee did not stabilize; review a fresh transaction'
  )
}

function getNetworkWarnings(
  network: OperationalEvmNetwork
): string[] {
  const feeWarning = network.feeWarning
  return [
    ...(feeWarning ? [feeWarning] : []),
    network.broadcastEnabled
      ? 'The transaction will be broadcast directly to a configured public RPC.'
      : `Broadcasting on ${network.name} is disabled by default.`
  ]
}

function createEvmPrepared(
  now: () => number,
  request: {
    network: OperationalEvmNetwork
    operation: 'send' | 'sweep'
    assetId: string
    from: string
    to: string
    amount: bigint
    fee: bigint
    decimals: number
    transaction: TransactionRequest
    signingKey: SigningKeyReference
    warnings: string[]
    replacement?: {
      action: EvmPendingTransactionAction
      originalTxHash: string
    }
    walletConnect?: JsonObject
  }
): PreparedTransaction {
  const createdAtMs = now()
  const unsigned = Transaction.from(
    request.transaction as unknown as TransactionLike<string>
  )
  const payload = getBytes(unsigned.unsignedSerialized)
  const presentation: PreviewPresentation = {
    assetDecimals: request.decimals,
    feeDecimals: 18,
    feeSymbol: request.network.nativeSymbol
  }
  return createPreparedTransaction({
    chainId: 'evm',
    networkId: request.network.networkId,
    operation: request.operation,
    createdAtMs,
    expiresAtMs: createdAtMs + EVM_PREVIEW_TTL_MS,
    intent: {
      from: request.from,
      to: request.to,
      assetId: request.assetId,
      amountAtomic: request.amount.toString(),
      fee: {
        assetId: request.network.nativeAssetId,
        amountAtomic: request.fee.toString(),
        maximum: true
      },
      warnings: request.warnings
    },
    signing: {
      engine: 'ethers-v6',
      format: 'evm.unsigned-transaction',
      signedFormat: 'evm.signed-transaction',
      key: request.signingKey,
      payload
    },
    chainData: {
      chainId: request.network.chainId.toString(),
      nonce: unsigned.nonce.toString(),
      presentation: {
        assetDecimals: presentation.assetDecimals,
        feeDecimals: presentation.feeDecimals,
        feeSymbol: presentation.feeSymbol
      },
      ...(request.network.custom
        ? {
            customNetwork: {
              networkId: request.network.networkId,
              name: request.network.name,
              chainId: request.network.chainId,
              nativeSymbol: request.network.nativeSymbol
            }
          }
        : {}),
      ...(request.replacement
        ? {
            replacement: {
              action: request.replacement.action,
              originalTxHash: request.replacement.originalTxHash
            }
          }
        : {}),
      ...(request.walletConnect
        ? { walletConnect: request.walletConnect }
        : {})
    }
  })
}

async function prepareEvmSend(
  context: ChainAdapterContext,
  request: EvmSendRequest,
  options: CreateEvmChainAdapterOptions = {}
): Promise<PreparedTransaction> {
  const account = evmAccount(request.account)
  if (!isSpendableEvmRecipient(request.to)) {
    throw new ChainAdapterError(
      'invalid_address',
      'Invalid or zero EVM recipient address'
    )
  }
  const { network, token } = getConfig(
    request.assetId,
    request.networkId,
    options
  )
  const transport = legacyNetworkTransport(context.transport, 'rpc')
  return withEvmProvider(network, transport, async (provider) => {
    const decimals = token?.decimals ?? 18
    const sendMax = isSendMaxRequest(request)
    const [nonce, nativeBalance, tokenBalance] = await Promise.all([
      provider.getTransactionCount(account.address, 'pending'),
      provider.getBalance(account.address),
      token
        ? getTokenBalance(provider, token.address, account.address)
        : Promise.resolve(undefined)
    ])
    const amount = sendMax && token
      ? tokenBalance!
      : BigInt(request.amountAtomic)
    if (amount <= 0n && !(sendMax && !token)) {
      throw new ChainAdapterError(
        sendMax ? 'insufficient_balance' : 'invalid_amount',
        sendMax ? 'Insufficient asset balance' : 'EVM amount must be positive'
      )
    }

    if (sendMax && !token) {
      let populated: Awaited<ReturnType<typeof populateNativeSendMax>>
      try {
        populated = await populateNativeSendMax(
          provider,
          network,
          {
            chainId: network.chainId,
            nonce,
            to: request.to
          },
          account.address,
          nativeBalance
        )
      } catch (error) {
        if (error instanceof ChainAdapterError) throw error
        if (isRetryableEvmProviderError(error)) throw error
        throw new ChainAdapterError(
          'broadcast_rejected',
          'EVM node rejected native send-max simulation or fee estimation',
          { chainId: 'evm', networkId: request.networkId, cause: error }
        )
      }
      return createEvmPrepared(context.now, {
        network,
        operation: 'send',
        assetId: request.assetId as WalletAssetId,
        from: account.address,
        to: request.to,
        amount: populated.amount,
        fee: populated.fee,
        decimals,
        transaction: populated.transaction,
        signingKey: request.signingKey,
        warnings: [
          'Max reserves the reviewed maximum gas fee. If the network charges less, the difference remains in this wallet.',
          ...getNetworkWarnings(network)
        ]
      })
    }

    const transferData = token
      ? ERC20_INTERFACE.encodeFunctionData('transfer', [request.to, amount])
      : undefined
    const baseRequest: TransactionRequest = token
      ? {
          chainId: network.chainId,
          nonce,
          to: token.address,
          value: 0n,
          data: transferData
        }
      : {
          chainId: network.chainId,
          nonce,
          to: request.to,
          value: amount
        }
    let populated: Awaited<ReturnType<typeof populateFees>>
    try {
      if (token && transferData) {
        await assertErc20TransferSimulation(
          provider,
          request.networkId,
          token.address,
          account.address,
          transferData
        )
      }
      populated = await populateFees(provider, network, baseRequest, account.address)
    } catch (error) {
      if (error instanceof ChainAdapterError) throw error
      if (isRetryableEvmProviderError(error)) throw error
      throw new ChainAdapterError(
        'broadcast_rejected',
        'EVM node rejected transaction simulation or fee estimation',
        { chainId: 'evm', networkId: request.networkId, cause: error }
      )
    }
    const assetBalance = token ? tokenBalance! : nativeBalance
    if (assetBalance < amount) {
      throw new ChainAdapterError('insufficient_balance', 'Insufficient asset balance')
    }
    if (nativeBalance < populated.fee + (token ? 0n : amount)) {
      throw new ChainAdapterError(
        'insufficient_balance',
        `Insufficient ${network.nativeSymbol} for amount and gas`
      )
    }
    return createEvmPrepared(context.now, {
      network,
      operation: 'send',
      assetId: request.assetId as WalletAssetId,
      from: account.address,
      to: request.to,
      amount,
      fee: populated.fee,
      decimals,
      transaction: populated.transaction,
      signingKey: request.signingKey,
      warnings: [
        'Gas is a maximum estimate; the network may charge less.',
        ...(options.customToken
          ? [
              `Custom token contract ${token!.address} on EVM chain ID ${network.chainId}. Verify both before signing.`
            ]
          : []),
        ...getNetworkWarnings(network)
      ]
    })
  })
}

/**
 * Prepares arbitrary dApp calldata through the same immutable EVM signing,
 * nonce lane, journal, proxy RPC, and broadcast boundary as ordinary sends.
 * Dapp-supplied nonce, gas, and fee fields are deliberately not accepted;
 * ARX derives them again from live chain state.
 */
export async function prepareEvmWalletConnectTransaction(
  context: ChainAdapterContext,
  request: EvmWalletConnectTransactionRequest,
  options: CreateEvmChainAdapterOptions = {}
): Promise<PreparedTransaction> {
  const network = getOperationalNetwork(request.networkId, options)
  const from = getAddress(request.from)
  const to = getAddress(request.transaction.to)
  if (BigInt(to) === 0n) {
    throw new ChainAdapterError(
      'invalid_address',
      'WalletConnect transaction recipient cannot be the zero address'
    )
  }
  if (request.transaction.chainId !== network.chainId) {
    throw new ChainAdapterError(
      'chain_mismatch',
      `WalletConnect transaction chain ID does not match ${network.name}`
    )
  }
  if (
    !/^0x(?:[a-fA-F0-9]{2})*$/u.test(request.transaction.data) ||
    getBytes(request.transaction.data).byteLength > 128 * 1024 ||
    request.transaction.value < 0n
  ) {
    throw new ChainAdapterError(
      'invalid_request',
      'WalletConnect transaction value or calldata is invalid'
    )
  }
  if (!network.broadcastEnabled) {
    throw new ChainAdapterError(
      'unsupported',
      `WalletConnect transaction broadcasting is disabled on ${network.name}`
    )
  }

  const transport = legacyNetworkTransport(context.transport, 'rpc')
  return withEvmProvider(network, transport, async (provider) => {
    const [nonce, nativeBalance] = await Promise.all([
      provider.getTransactionCount(from, 'pending'),
      provider.getBalance(from)
    ])
    const baseRequest: TransactionRequest = {
      chainId: network.chainId,
      nonce,
      to,
      value: request.transaction.value,
      data: request.transaction.data,
      ...(request.transaction.accessList
        ? { accessList: request.transaction.accessList }
        : {})
    }
    let populated: Awaited<ReturnType<typeof populateFees>>
    try {
      if (
        request.transaction.data !== '0x' ||
        request.transaction.value > 0n
      ) {
        await provider.call({ ...baseRequest, from, blockTag: 'pending' })
      }
      populated = await populateFees(provider, network, baseRequest, from)
    } catch (error) {
      throw new ChainAdapterError(
        'broadcast_rejected',
        'The EVM node rejected WalletConnect simulation or fee estimation',
        {
          chainId: 'evm',
          networkId: request.networkId,
          cause: error
        }
      )
    }
    if (nativeBalance < request.transaction.value + populated.fee) {
      throw new ChainAdapterError(
        'insufficient_balance',
        `Insufficient ${network.nativeSymbol} for value and maximum gas fee`
      )
    }
    return createEvmPrepared(context.now, {
      network,
      operation: 'send',
      assetId: network.nativeAssetId,
      from,
      to,
      amount: request.transaction.value,
      fee: populated.fee,
      decimals: network.nativeDecimals,
      transaction: populated.transaction,
      signingKey: request.signingKey,
      walletConnect: request.metadata,
      warnings: [
        'ARX replaced the dApp nonce, gas limit, and fee fields with live proxy-RPC values.',
        ...request.warnings,
        ...getNetworkWarnings(network)
      ]
    })
  })
}

async function prepareEvmSweep(
  context: ChainAdapterContext,
  request: ChainSweepRequest<EvmChainAccount>,
  options: CreateEvmChainAdapterOptions = {}
): Promise<PreparedTransaction> {
  const destination = evmAccount(request.destinationAccount)
  const { network, token } = getConfig(
    request.assetId,
    request.networkId,
    options
  )
  const source = await context.deriver.derivePublicAccount({
    chainId: 'evm',
    networkId: request.networkId,
    engine: 'ethers-v6',
    key: request.sourceKey,
    derivationPath: 'imported/evm'
  })
  if (!isAddress(source.address)) {
    throw new ChainAdapterError('verification_failed', 'Imported EVM key is invalid')
  }
  if (source.address.toLowerCase() === destination.address.toLowerCase()) {
    throw new ChainAdapterError(
      'invalid_request',
      'Source private key already belongs to this ARX wallet'
    )
  }
  const transport = legacyNetworkTransport(context.transport, 'rpc')
  return withEvmProvider(network, transport, async (provider) => {
    const nonce = await provider.getTransactionCount(source.address, 'pending')
    let amount: bigint
    let transaction: TransactionRequest
    let fee: bigint
    if (token) {
      amount = await getTokenBalance(provider, token.address, source.address)
      if (amount <= 0n) {
        throw new ChainAdapterError('insufficient_balance', 'The source has no token balance')
      }
      const transferData = ERC20_INTERFACE.encodeFunctionData('transfer', [
        destination.address,
        amount
      ])
      await assertErc20TransferSimulation(
        provider,
        request.networkId,
        token.address,
        source.address,
        transferData
      )
      const populated = await populateFees(
        provider,
        network,
        {
          chainId: network.chainId,
          nonce,
          to: token.address,
          value: 0n,
          data: transferData
        },
        source.address
      )
      transaction = populated.transaction
      fee = populated.fee
      if ((await provider.getBalance(source.address)) < fee) {
        throw new ChainAdapterError(
          'insufficient_balance',
          `The source needs ${network.nativeSymbol} to pay the token transfer gas`
        )
      }
    } else {
      const balance = await provider.getBalance(source.address)
      const populated = await populateNativeSendMax(
        provider,
        network,
        {
          chainId: network.chainId,
          nonce,
          to: destination.address
        },
        source.address,
        balance
      )
      fee = populated.fee
      amount = populated.amount
      transaction = populated.transaction
    }
    return createEvmPrepared(context.now, {
      network,
      operation: 'sweep',
      assetId: request.assetId as WalletAssetId,
      from: source.address,
      to: destination.address,
      amount,
      fee,
      decimals: token?.decimals ?? 18,
      transaction,
      signingKey: request.sourceKey,
      warnings: [
        token
          ? 'This transfers the full token balance; remaining network gas stays at the source.'
          : 'This sends the full spendable native balance after the maximum gas estimate.',
        'The imported private key is held in memory only until this preview is confirmed, cancelled, or expires.',
        ...getNetworkWarnings(network)
      ]
    })
  })
}

export async function signEvmPreparedTransaction(
  prepared: PreparedTransaction,
  privateKeyBytes: Uint8Array
): Promise<SignedTransaction> {
  if (
    prepared.chainId !== 'evm' ||
    prepared.signing.format !== 'evm.unsigned-transaction'
  ) {
    throw new ChainAdapterError('chain_mismatch', 'Expected an EVM transaction')
  }
  const configuredNetwork = getEvmNetworkConfig(prepared.networkId)
  const customNetwork = prepared.chainData.customNetwork
  const network =
    configuredNetwork
      ? configuredNetwork
      : (() => {
          if (
            typeof customNetwork !== 'object' ||
            customNetwork === null ||
            Array.isArray(customNetwork)
          ) {
            throw new ChainAdapterError(
              'unsupported',
              'EVM network is not integrated and has no committed custom-network identity'
            )
          }
          const record = customNetwork as Readonly<Record<string, unknown>>
          if (
            record.networkId !== prepared.networkId ||
            typeof record.name !== 'string' ||
            typeof record.chainId !== 'number' ||
            !Number.isSafeInteger(record.chainId) ||
            record.chainId <= 0
          ) {
            throw new ChainAdapterError(
              'unsupported',
              'The committed custom EVM network identity is invalid'
            )
          }
          return {
            name: record.name,
            chainId: record.chainId
          }
        })()
  const unsigned = Transaction.from(hexlify(prepared.signing.payload))
  if (unsigned.unsignedSerialized !== hexlify(prepared.signing.payload)) {
    throw new ChainAdapterError(
      'verification_failed',
      'Unsigned EVM transaction did not round-trip exactly'
    )
  }
  const signingRequest: TransactionRequest = {
    type: unsigned.type,
    to: unsigned.to,
    data: unsigned.data,
    value: unsigned.value,
    nonce: unsigned.nonce,
    gasLimit: unsigned.gasLimit,
    chainId: unsigned.chainId,
    accessList: unsigned.accessList,
    ...(unsigned.gasPrice === null ? {} : { gasPrice: unsigned.gasPrice }),
    ...(unsigned.maxFeePerGas === null
      ? {}
      : { maxFeePerGas: unsigned.maxFeePerGas }),
    ...(unsigned.maxPriorityFeePerGas === null
      ? {}
      : { maxPriorityFeePerGas: unsigned.maxPriorityFeePerGas })
  }
  const signedHex = await signEvmTransaction(
    network,
    signingRequest,
    privateKeyBytes
  )
  const signed = Transaction.from(signedHex)
  if (
    signed.unsignedSerialized !== unsigned.unsignedSerialized ||
    !signed.hash ||
    signed.from?.toLowerCase() !== prepared.intent.from.toLowerCase()
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Signed EVM transaction does not match the previewed bytes or sender'
    )
  }
  return {
    chainId: prepared.chainId,
    networkId: prepared.networkId,
    preparedCommitment: prepared.commitment,
    signingPayloadHash: prepared.signing.payloadHash,
    format: prepared.signing.signedFormat,
    encoded: getBytes(signedHex),
    transactionId: signed.hash
  }
}

/**
 * Revalidates a normal EVM send's nonce immediately before signing and
 * broadcasting it. Previews are deliberately short-lived, but another ARX
 * operation can still consume their nonce while the confirmation sheet is
 * open. A stale preview is rejected instead of becoming a same-nonce
 * replacement transaction by accident.
 */
export async function assertEvmPreparedNonceCurrent(
  transport: NetworkTransport,
  prepared: PreparedTransaction,
  customNetwork?: CustomEvmNetworkDefinition
): Promise<void> {
  if (prepared.chainId !== 'evm') return
  const configured = getEvmNetworkConfig(prepared.networkId)
  const network =
    configured
      ? configured
      : (() => {
          if (
            !customNetwork ||
            customNetwork.id !== prepared.networkId ||
            getEvmNetworkConfigByChainId(customNetwork.chainId)
          ) {
            throw new ChainAdapterError(
              'unsupported',
              'Custom EVM nonce verification has no safe network identity'
            )
          }
          return {
            chainId: customNetwork.chainId,
            name: customNetwork.name,
            rpcUrls: [customNetwork.rpcUrl]
          }
        })()
  const unsigned = Transaction.from(hexlify(prepared.signing.payload))
  if (unsigned.chainId !== BigInt(network.chainId)) {
    throw new ChainAdapterError(
      'verification_failed',
      'The previewed EVM transaction has the wrong chain ID'
    )
  }
  const pendingNonce = await withEvmProvider(network, transport, (provider) =>
    provider.getTransactionCount(prepared.intent.from, 'pending')
  )
  if (pendingNonce !== unsigned.nonce) {
    throw new ChainAdapterError(
      'stale_state',
      'The account nonce changed while this preview was open; review a fresh transaction',
      {
        chainId: 'evm',
        networkId: prepared.networkId,
        operation: 'broadcastPrepared'
      }
    )
  }
}

async function broadcastEvm(
  context: ChainAdapterContext,
  verified: VerifiedPreparedTransaction,
  options: CreateEvmChainAdapterOptions = {}
): Promise<BroadcastResult> {
  const network = getOperationalNetwork(verified.prepared.networkId, options)
  if (!network.broadcastEnabled) {
    throw new ChainAdapterError(
      'unsupported',
      `Broadcasting on ${network.name} is disabled by the ARX network policy`,
      {
        chainId: 'evm',
        networkId: verified.prepared.networkId,
        operation: 'broadcastPrepared'
      }
    )
  }
  const signedHex = hexlify(verified.signed.encoded)
  const signed = Transaction.from(signedHex)
  const expectedHash = signed.hash
  if (
    !expectedHash ||
    expectedHash.toLowerCase() !== verified.signed.transactionId?.toLowerCase() ||
    signed.unsignedSerialized !== hexlify(verified.prepared.signing.payload)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Signed EVM transaction hash or unsigned bytes do not match the preview'
    )
  }
  const transport = legacyNetworkTransport(context.transport, 'broadcast')
  try {
    await withEvmProvider(network, transport, async (provider) => {
      const response = await provider.broadcastTransaction(signedHex)
      if (response.hash.toLowerCase() !== expectedHash.toLowerCase()) {
        throw new ChainAdapterError(
          'verification_failed',
          'EVM RPC returned an unexpected transaction hash'
        )
      }
    })
  } catch (broadcastError) {
    try {
      const transactionOnChain = await withEvmProvider(
        network,
        transport,
        (provider) => provider.getTransaction(expectedHash)
      )
      if (!transactionOnChain) throw broadcastError
    } catch {
      const causeText =
        broadcastError instanceof Error
          ? `${broadcastError.message} ${JSON.stringify((broadcastError as { info?: unknown }).info ?? '')}`
          : String(broadcastError)
      const definitiveRejection =
        /(?:insufficient funds|nonce too low|replacement transaction underpriced|transaction underpriced|max fee per gas less than block base fee|intrinsic gas too low|exceeds block gas limit|execution reverted|invalid sender|oversized data|tx fee .* exceeds|gas limit)/iu.test(
          causeText
        )
      throw new ChainAdapterError(
        'broadcast_rejected',
        'EVM RPC rejected the prepared transaction',
        {
          chainId: 'evm',
          networkId: verified.prepared.networkId,
          retryable: !definitiveRejection,
          cause: broadcastError
        }
      )
    }
  }
  return {
    transactionId: expectedHash,
    acceptedAt: new Date(context.now()).toISOString(),
    endpointClass: 'broadcast'
  }
}

export function createEvmReplacementRequest(
  original: TransactionRequest,
  sender: string,
  action: 'replace' | 'cancel',
  bumpPercent = 10
): TransactionRequest {
  if (original.nonce === undefined || original.nonce === null) {
    throw new Error('Replacement transactions require the original nonce')
  }
  if (!Number.isSafeInteger(bumpPercent) || bumpPercent < 10) {
    throw new Error('Replacement fee bump must be at least ten percent')
  }
  const bump = (value: bigint): bigint =>
    (value * BigInt(100 + bumpPercent) + 99n) / 100n
  const replacement: TransactionRequest = {
    ...original,
    ...(original.gasPrice === undefined || original.gasPrice === null
      ? {}
      : { gasPrice: bump(BigInt(original.gasPrice)) }),
    ...(original.maxFeePerGas === undefined || original.maxFeePerGas === null
      ? {}
      : { maxFeePerGas: bump(BigInt(original.maxFeePerGas)) }),
    ...(original.maxPriorityFeePerGas === undefined ||
    original.maxPriorityFeePerGas === null
      ? {}
      : {
          maxPriorityFeePerGas: bump(BigInt(original.maxPriorityFeePerGas))
        })
  }
  return action === 'cancel'
    ? { ...replacement, to: sender, value: 0n, data: '0x' }
    : replacement
}

function maximum(first: bigint | null, second: bigint | null): bigint | null {
  if (first === null) return second
  if (second === null) return first
  return first > second ? first : second
}

function transactionRequestFromSigned(transaction: Transaction): TransactionRequest {
  return {
    type: transaction.type,
    chainId: transaction.chainId,
    nonce: transaction.nonce,
    gasLimit: transaction.gasLimit,
    to: transaction.to,
    value: transaction.value,
    data: transaction.data,
    accessList: transaction.accessList,
    ...(transaction.gasPrice === null
      ? {}
      : { gasPrice: transaction.gasPrice }),
    ...(transaction.maxFeePerGas === null
      ? {}
      : { maxFeePerGas: transaction.maxFeePerGas }),
    ...(transaction.maxPriorityFeePerGas === null
      ? {}
      : { maxPriorityFeePerGas: transaction.maxPriorityFeePerGas })
  }
}

/**
 * Builds a same-nonce EVM replacement from the exact durable signed bytes.
 * Like OneKey, ARX starts at a ten-percent bump and raises either fee field to
 * the node's current normal estimate when that is higher.
 */
export async function prepareEvmPendingTransactionAction(
  transport: NetworkTransport,
  now: () => number,
  original: EvmOutgoingTransaction,
  expectedSender: string,
  action: EvmPendingTransactionAction,
  signingKey: SigningKeyReference
): Promise<PreparedTransaction> {
  const { network, token } = getConfig(original.assetId, original.networkId)
  const decoded = Transaction.from(original.rawTransaction)
  if (
    !decoded.hash ||
    decoded.hash.toLowerCase() !== original.txHash.toLowerCase() ||
    decoded.from?.toLowerCase() !== expectedSender.toLowerCase() ||
    decoded.from?.toLowerCase() !== original.from.toLowerCase() ||
    decoded.chainId !== BigInt(network.chainId) ||
    decoded.nonce !== original.nonce
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Pending EVM transaction no longer matches the active wallet or network'
    )
  }

  return withEvmProvider(
    network,
    transport,
    async (provider) => {
      const [receipt, confirmedNonce, feeData] = await Promise.all([
        provider.getTransactionReceipt(original.txHash),
        provider.getTransactionCount(expectedSender, 'latest'),
        provider.getFeeData()
      ])
      if (receipt || confirmedNonce > original.nonce) {
        throw new ChainAdapterError(
          'stale_state',
          'The pending transaction nonce has already been confirmed or replaced'
        )
      }

      let replacement = createEvmReplacementRequest(
        transactionRequestFromSigned(decoded),
        expectedSender,
        action === 'speed-up' ? 'replace' : 'cancel'
      )
      if (replacement.gasPrice !== undefined && replacement.gasPrice !== null) {
        replacement = {
          ...replacement,
          gasPrice: maximum(BigInt(replacement.gasPrice), feeData.gasPrice)
        }
      } else {
        const maxPriorityFeePerGas = maximum(
          replacement.maxPriorityFeePerGas === undefined ||
            replacement.maxPriorityFeePerGas === null
            ? null
            : BigInt(replacement.maxPriorityFeePerGas),
          feeData.maxPriorityFeePerGas
        )
        let maxFeePerGas = maximum(
          replacement.maxFeePerGas === undefined ||
            replacement.maxFeePerGas === null
            ? null
            : BigInt(replacement.maxFeePerGas),
          feeData.maxFeePerGas
        )
        maxFeePerGas = maximum(maxFeePerGas, maxPriorityFeePerGas)
        if (maxFeePerGas === null || maxPriorityFeePerGas === null) {
          throw new ChainAdapterError(
            'fee_unavailable',
            'The EVM node did not return replacement fee data'
          )
        }
        replacement = {
          ...replacement,
          maxFeePerGas,
          maxPriorityFeePerGas
        }
      }

      if (action === 'cancel') {
        let cancelGasLimit = 21_000n
        try {
          const estimated = await provider.estimateGas({
            from: expectedSender,
            to: expectedSender,
            value: 0n
          })
          if (estimated > cancelGasLimit) {
            cancelGasLimit = (estimated * 12n + 9n) / 10n
          }
        } catch {
          // Fall back to standard 21,000 gas only if the RPC omits estimateGas.
        }
        replacement = {
          ...replacement,
          gasLimit: cancelGasLimit,
          accessList: decoded.accessList === null ? undefined : []
        }
      }
      const gasLimit = BigInt(replacement.gasLimit ?? decoded.gasLimit)
      const feePerGas =
        replacement.gasPrice === undefined || replacement.gasPrice === null
          ? BigInt(replacement.maxFeePerGas ?? 0)
          : BigInt(replacement.gasPrice)
      const maximumFee = gasLimit * feePerGas
      const nativeValue =
        action === 'speed-up' && !token ? decoded.value : 0n
      if ((await provider.getBalance(expectedSender)) < maximumFee + nativeValue) {
        throw new ChainAdapterError(
          'insufficient_balance',
          `Insufficient ${network.nativeSymbol} for the replacement transaction`
        )
      }

      return createEvmPrepared(now, {
        network,
        operation: 'send',
        assetId: original.assetId,
        from: expectedSender,
        to: action === 'cancel' ? expectedSender : original.to,
        amount: action === 'cancel' ? 0n : BigInt(original.amountAtomic),
        fee: maximumFee,
        decimals: token?.decimals ?? network.nativeDecimals,
        transaction: replacement,
        signingKey,
        replacement: {
          action,
          originalTxHash: original.txHash
        },
        warnings: [
          action === 'cancel'
            ? 'This sends a zero-value transaction with the same nonce. Cancellation is only successful if it confirms before the original.'
            : 'This resubmits the exact transaction intent with the same nonce and a higher network fee.',
          'Replacement fees start at ten percent above the original and use the current normal network fee when higher.',
          ...getNetworkWarnings(network)
        ]
      })
    }
  )
}

export function createEvmChainAdapter(
  context: ChainAdapterContext,
  options: CreateEvmChainAdapterOptions = {}
): ChainAdapter {
  const transport = legacyNetworkTransport(context.transport, 'rpc')
  const historyClient = new EvmHistoryClient(context.transport, context.now)
  return {
    descriptor: {
      ...EVM_CHAIN_DESCRIPTOR,
      networkIds: options.customNetwork
        ? [...EVM_CHAIN_DESCRIPTOR.networkIds, options.customNetwork.networkId]
        : EVM_CHAIN_DESCRIPTOR.networkIds
    },
    async derivePublicAccount(request) {
      const path = `m/44'/60'/0'/0/${request.addressIndex ?? 0}`
      const derived = await context.deriver.derivePublicAccount({
        chainId: 'evm',
        networkId: request.networkId,
        engine: 'ethers-v6',
        key: request.key,
        derivationPath: path,
        options: { addressIndex: request.addressIndex ?? 0 }
      })
      return {
        chainId: 'evm',
        networkId: request.networkId,
        accountId: `${request.key.id}:${request.networkId}`,
        address: derived.address,
        derivationPath: path,
        metadata: { accountIndex: request.accountIndex }
      }
    },
    async validateAddress(request): Promise<AddressValidation> {
      return isSpendableEvmRecipient(request.address)
        ? {
            valid: true,
            normalizedAddress: getAddress(request.address),
            networkId: request.networkId
          }
        : { valid: false, reason: 'Invalid or zero EVM address' }
    },
    async refreshBalances(request): Promise<BalanceSnapshot> {
      const account = evmAccount(request.account)
      const assets = request.assets ?? []
      if (assets.length === 0) {
        return {
          chainId: 'evm',
          networkId: request.networkId,
          accountId: account.accountId,
          observedAt: new Date(context.now()).toISOString(),
          balances: []
        }
      }
      const configs = assets.map((assetId) => ({
        assetId,
        ...getConfig(assetId, request.networkId, options)
      }))
      const network = configs[0].network
      const balances = await withEvmProvider(
        network,
        transport,
        async (provider) =>
          Promise.all(
            configs.map(async ({ assetId, token }) => {
              const amount = token
                ? await getTokenBalance(provider, token.address, account.address)
                : await provider.getBalance(account.address, 'pending')
              return {
                assetId,
                symbol: token?.symbol ?? network.nativeSymbol,
                decimals: token?.decimals ?? network.nativeDecimals,
                amountAtomic: amount.toString()
              }
            })
          )
      )
      return {
        chainId: 'evm',
        networkId: request.networkId,
        accountId: account.accountId,
        observedAt: new Date(context.now()).toISOString(),
        balances
      }
    },
    async refreshHistory(request): Promise<HistorySnapshot> {
      const account = evmAccount(request.account)
      if (options.customNetwork || options.customToken) {
        return {
          chainId: 'evm',
          networkId: request.networkId,
          accountId: account.accountId,
          observedAt: new Date(context.now()).toISOString(),
          items: [],
          complete: false
        }
      }
      if (request.cursor) {
        throw new ChainAdapterError(
          'unsupported',
          'EVM history continuation is not exposed by the Wallet portfolio yet'
        )
      }
      const network = getEvmNetworkConfig(
        request.networkId as WalletNetworkId
      )
      if (!network) {
        throw new ChainAdapterError(
          'unsupported',
          `${request.networkId} is not an active EVM Wallet network`
        )
      }
      const assets = [
        ...new Set(
          request.assets && request.assets.length > 0
            ? request.assets
            : [network.nativeAssetId, ...Object.keys(network.tokens)]
        )
      ] as WalletAssetId[]
      const configuredAssets = assets.map((assetId) => ({
        assetId,
        ...getConfig(assetId, request.networkId as WalletNetworkId)
      })) as Array<{
        assetId: WalletAssetId
        network: OperationalEvmNetwork
        token?: EvmTokenConfig
      }>
      const snapshots = await Promise.all(
        configuredAssets.map(({ assetId, token }) =>
          historyClient.getHistory({
            network,
            accountId: account.accountId,
            owner: account.address,
            assetId,
            token,
            limit: request.limit
          })
        )
      )
      const items = snapshots
        .flatMap((snapshot) => snapshot.items)
        .sort((left, right) => {
          const byTimestamp = (right.timestamp ?? '').localeCompare(
            left.timestamp ?? ''
          )
          return byTimestamp || right.id.localeCompare(left.id)
        })
      const limitedItems =
        request.limit === undefined ? items : items.slice(0, request.limit)
      return {
        chainId: 'evm',
        networkId: request.networkId,
        accountId: account.accountId,
        observedAt: new Date(context.now()).toISOString(),
        items: limitedItems,
        complete:
          snapshots.every((snapshot) => snapshot.complete) &&
          limitedItems.length === items.length
      }
    },
    async getReceiveAddress(request): Promise<ReceiveAddress> {
      const account = evmAccount(request.account)
      return {
        chainId: 'evm',
        networkId: request.networkId,
        accountId: account.accountId,
        address: account.address,
        derivationPath: account.derivationPath
      }
    },
    previewSend: (request) =>
      prepareEvmSend(context, request as EvmSendRequest, options),
    previewSweep: (request) =>
      prepareEvmSweep(
        context,
        request as ChainSweepRequest<EvmChainAccount>,
        options
      ),
    broadcastPrepared: (transaction) =>
      broadcastEvm(context, transaction, options)
  }
}
