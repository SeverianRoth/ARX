import type { SuiClientTypes } from '@mysten/sui/client'
import { Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519'
import {
  isValidSuiObjectId,
  isValidTransactionDigest,
  normalizeSuiObjectId
} from '@mysten/sui/utils'

import type {
  AddressValidation,
  BalanceSnapshot,
  BroadcastResult,
  ChainAdapter,
  ChainAdapterContext,
  ChainBalance,
  HistorySnapshot,
  ReceiveAddress
} from '../foundation/adapter'
import {
  ChainAdapterError,
  type ChainOperation
} from '../foundation/errors'
import {
  createPreparedTransaction,
  type PreparedTransaction,
  type VerifiedPreparedTransaction
} from '../foundation/preparedTransaction'
import {
  assertFreshSuiObjectRefs,
  collectSuiCoinObjects,
  selectSuiCoins,
  toPreparedObjectRef
} from './coins'
import {
  SUI_CHAIN_ID,
  SUI_COIN_PAGE_SIZE,
  SUI_COIN_TYPE,
  SUI_COIN_TYPE_NUMBER,
  SUI_MAX_COIN_OBJECTS,
  SUI_MAX_TRANSACTION_COIN_OBJECTS,
  SUI_PREVIEW_TTL_MS,
  SUI_SDK_VERSION,
  SUI_SERIALIZED_SIGNATURE_FORMAT,
  SUI_SYMBOL,
  SUI_TRANSACTION_DATA_FORMAT,
  suiDerivationPath,
  type SuiNetworkId
} from './constants'
import { SUI_DESCRIPTOR } from './descriptor'
import { refreshSuiHistory } from './history'
import {
  createSuiRpcClient,
  isInsufficientSuiDiagnostic,
  isStaleSuiDiagnostic,
  type SuiRpcClient
} from './rpc'
import {
  assertSuiEffectsSucceeded,
  buildSuiTransactionData,
  calculateSuiTransactionDigest,
  createSuiTransferTransaction,
  parseDevInspectGas,
  parseDryRunGas,
  verifySuiSerializedSignature,
  type SuiTransferShape
} from './transaction'
import type {
  SuiAdapterTypeMap,
  SuiCoinObject,
  SuiGasSummary,
  SuiObjectRef,
  SuiPreparedData,
  SuiPublicAccount,
  SuiSendRequest,
  SuiSelectedCoins,
  SuiSweepRequest
} from './types'
import {
  assertSafeIndex,
  normalizeAccountAddress,
  normalizeCoinType,
  parseAtomicAmount,
  requireAccountNetwork,
  requireSuiNetwork,
  tryNormalizeAccountAddress,
  validateCoinMetadata
} from './validation'

interface PrepareTransferInput {
  networkId: SuiNetworkId
  from: string
  to: string
  assetId: string
  amountAtomic?: string
  sendAll: boolean
  signingKey: SuiPublicAccount['signingKey']
  operation: 'send' | 'sweep'
}

interface PlannedTransfer {
  shape: SuiTransferShape
  gasCoins: readonly SuiCoinObject[]
  objectRefs: readonly SuiObjectRef[]
  bytes: Uint8Array
  digest: string
  gasPrice: bigint
  gasBudget: bigint
  devInspectGas: SuiGasSummary
  dryRunGas: SuiGasSummary
  intentAmount: bigint
}

function sumCoins(coins: readonly SuiCoinObject[]): bigint {
  return coins.reduce((total, coin) => total + coin.balance, 0n)
}

function mapUnexpectedError(
  error: unknown,
  operation: ChainOperation,
  networkId?: string
): ChainAdapterError {
  if (error instanceof ChainAdapterError) return error
  const diagnostic = error instanceof Error ? error.stack ?? error.message : String(error)
  if (isStaleSuiDiagnostic(diagnostic)) {
    return new ChainAdapterError(
      'stale_state',
      'Sui object state changed during the operation',
      { chainId: SUI_CHAIN_ID, networkId, operation, diagnostic }
    )
  }
  if (isInsufficientSuiDiagnostic(diagnostic)) {
    return new ChainAdapterError(
      'insufficient_balance',
      'Insufficient Sui balance or gas resources',
      { chainId: SUI_CHAIN_ID, networkId, operation, diagnostic }
    )
  }
  return new ChainAdapterError(
    'verification_failed',
    'The Sui operation returned invalid or unverifiable data',
    { chainId: SUI_CHAIN_ID, networkId, operation, diagnostic }
  )
}

function validateCoinBalance(value: SuiClientTypes.Balance): {
  coinType: string
  totalBalance: string
  fundsInAddressBalance: string
  coinObjectBalance: string
} {
  const coinType = normalizeCoinType(value.coinType)
  const total = parseAtomicAmount(value.balance, {
    allowZero: true,
    label: 'Total balance'
  })
  const funds = parseAtomicAmount(value.addressBalance, {
    allowZero: true,
    label: 'Address balance'
  })
  const objectBalance = parseAtomicAmount(value.coinBalance, {
    allowZero: true,
    label: 'Coin-object balance'
  })
  if (funds + objectBalance !== total) {
    throw new ChainAdapterError(
      'verification_failed',
      'The Sui node returned inconsistent address-balance accounting'
    )
  }
  return {
    coinType,
    totalBalance: total.toString(),
    fundsInAddressBalance: funds.toString(),
    coinObjectBalance: objectBalance.toString()
  }
}

async function listAllSuiBalances(
  client: SuiRpcClient,
  owner: string
): Promise<readonly SuiClientTypes.Balance[]> {
  const balances: SuiClientTypes.Balance[] = []
  const cursors = new Set<string>()
  let cursor: string | null | undefined
  do {
    if (cursor) {
      if (cursors.has(cursor)) {
        throw new ChainAdapterError(
          'stale_state',
          'The Sui balance cursor did not advance'
        )
      }
      cursors.add(cursor)
    }
    const page = await client.listBalances({
      owner,
      limit: SUI_COIN_PAGE_SIZE,
      cursor
    })
    if (!Array.isArray(page.balances)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui node returned malformed balance pagination data'
      )
    }
    balances.push(...page.balances)
    if (balances.length > SUI_MAX_COIN_OBJECTS) {
      throw new ChainAdapterError(
        'unsupported',
        'The account has too many distinct Sui coin types for a safe refresh'
      )
    }
    if (page.hasNextPage && !page.cursor) {
      throw new ChainAdapterError(
        'verification_failed',
        'The Sui node omitted the next balance pagination cursor'
      )
    }
    cursor = page.hasNextPage ? page.cursor : undefined
  } while (cursor)
  return balances
}

function preparedObjectRefs(value: unknown): readonly SuiObjectRef[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > SUI_MAX_TRANSACTION_COIN_OBJECTS
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'The prepared Sui object-reference set is invalid'
    )
  }
  const seen = new Set<string>()
  return value.map((raw): SuiObjectRef => {
    if (
      typeof raw !== 'object' ||
      raw === null ||
      Array.isArray(raw) ||
      !('objectId' in raw) ||
      typeof raw.objectId !== 'string' ||
      !isValidSuiObjectId(raw.objectId) ||
      !('version' in raw) ||
      typeof raw.version !== 'string' ||
      !('digest' in raw) ||
      typeof raw.digest !== 'string' ||
      !isValidTransactionDigest(raw.digest) ||
      !('balance' in raw) ||
      typeof raw.balance !== 'string' ||
      !('coinType' in raw) ||
      typeof raw.coinType !== 'string' ||
      !('role' in raw) ||
      (raw.role !== 'asset' && raw.role !== 'gas')
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'A prepared Sui object reference is malformed'
      )
    }
    const objectId = normalizeSuiObjectId(raw.objectId)
    if (seen.has(objectId)) {
      throw new ChainAdapterError(
        'verification_failed',
        'The prepared Sui transaction reuses an object reference'
      )
    }
    seen.add(objectId)
    parseAtomicAmount(raw.version, { allowZero: true, label: 'Object version' })
    parseAtomicAmount(raw.balance, { allowZero: true, label: 'Coin balance' })
    return {
      objectId,
      version: raw.version,
      digest: raw.digest,
      balance: raw.balance,
      coinType: normalizeCoinType(raw.coinType),
      role: raw.role
    }
  })
}

export class SuiAdapter implements ChainAdapter<SuiAdapterTypeMap> {
  readonly descriptor = SUI_DESCRIPTOR
  readonly #context: ChainAdapterContext
  readonly #clients = new Map<SuiNetworkId, SuiRpcClient>()

  constructor(context: ChainAdapterContext) {
    this.#context = context
  }

  #client(networkId: SuiNetworkId): SuiRpcClient {
    let client = this.#clients.get(networkId)
    if (!client) {
      client = createSuiRpcClient(this.#context.transport, networkId)
      this.#clients.set(networkId, client)
    }
    return client
  }

  async derivePublicAccount(
    request: SuiAdapterTypeMap['deriveRequest']
  ): Promise<SuiPublicAccount> {
    const networkId = requireSuiNetwork(request.networkId)
    try {
      assertSafeIndex(request.accountIndex, 'Account index')
      const addressIndex = request.addressIndex ?? 0
      assertSafeIndex(addressIndex, 'Address index')
      const derivationPath = suiDerivationPath(
        request.accountIndex,
        addressIndex
      )
      const derived = await this.#context.deriver.derivePublicAccount({
        chainId: SUI_CHAIN_ID,
        networkId,
        engine: 'wallet-core',
        key: request.key,
        derivationPath,
        coinType: SUI_COIN_TYPE_NUMBER,
        options: { signatureScheme: 'ed25519' }
      })
      if (!derived.publicKey || derived.publicKey.byteLength !== 32) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui deriver did not return a 32-byte Ed25519 public key'
        )
      }
      const publicKey = new Ed25519PublicKey(derived.publicKey)
      const address = normalizeAccountAddress(derived.address)
      if (normalizeAccountAddress(publicKey.toSuiAddress()) !== address) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui deriver returned a mismatched address and public key'
        )
      }
      return {
        chainId: SUI_CHAIN_ID,
        networkId,
        accountId: `${networkId}:${address}`,
        address,
        derivationPath,
        publicKey: Buffer.from(derived.publicKey).toString('hex'),
        signingKey: { ...request.key },
        metadata: { signatureScheme: 'ed25519', coinType: SUI_COIN_TYPE_NUMBER }
      }
    } catch (error) {
      throw mapUnexpectedError(error, 'derivePublicAccount', networkId)
    }
  }

  async validateAddress(
    request: SuiAdapterTypeMap['addressRequest']
  ): Promise<AddressValidation> {
    const networkId = requireSuiNetwork(request.networkId)
    const normalizedAddress = tryNormalizeAccountAddress(request.address)
    return normalizedAddress
      ? { valid: true, normalizedAddress, networkId }
      : { valid: false, networkId, reason: 'invalid Sui address' }
  }

  async refreshBalances(
    request: SuiAdapterTypeMap['balanceRequest']
  ): Promise<BalanceSnapshot> {
    const networkId = requireSuiNetwork(request.networkId)
    try {
      const owner = requireAccountNetwork(networkId, request.account)
      const client = this.#client(networkId)
      const requested = request.assets?.map(normalizeCoinType)
      if (requested && new Set(requested).size !== requested.length) {
        throw new ChainAdapterError(
          'invalid_request',
          'The Sui balance request contains duplicate coin types'
        )
      }
      const rawBalances: SuiClientTypes.Balance[] = []
      if (requested) {
        for (const coinType of requested) {
          rawBalances.push((await client.getBalance({ owner, coinType })).balance)
        }
      } else {
        rawBalances.push(...(await listAllSuiBalances(client, owner)))
      }
      const seen = new Set<string>()
      const balances: ChainBalance[] = []
      for (const [index, rawBalance] of rawBalances.entries()) {
        const balance = validateCoinBalance(rawBalance)
        if (requested && balance.coinType !== requested[index]) {
          throw new ChainAdapterError(
            'verification_failed',
            'The Sui node returned a balance for the wrong coin type'
          )
        }
        if (seen.has(balance.coinType)) {
          throw new ChainAdapterError(
            'verification_failed',
            'The Sui node returned duplicate balance entries'
          )
        }
        seen.add(balance.coinType)
        const rawMetadata =
          balance.coinType === SUI_COIN_TYPE
            ? null
            : (
                await client.getCoinMetadata({ coinType: balance.coinType })
              ).coinMetadata
        const metadata = validateCoinMetadata(balance.coinType, rawMetadata)
        balances.push({
          assetId: balance.coinType,
          symbol: metadata.symbol,
          decimals: metadata.decimals,
          amountAtomic: balance.totalBalance,
          metadata: {
            name: metadata.name,
            description: metadata.description,
            fundsInAddressBalance: balance.fundsInAddressBalance,
            coinObjectBalance: balance.coinObjectBalance,
            addressBalanceSpendUnsupported:
              balance.fundsInAddressBalance !== '0',
            ...(metadata.iconUrl ? { iconUrl: metadata.iconUrl } : {}),
            ...(metadata.metadataObjectId
              ? { metadataObjectId: metadata.metadataObjectId }
              : {})
          }
        })
      }
      return {
        chainId: SUI_CHAIN_ID,
        networkId,
        accountId: request.account.accountId,
        observedAt: new Date(this.#context.now()).toISOString(),
        balances
      }
    } catch (error) {
      throw mapUnexpectedError(error, 'refreshBalances', networkId)
    }
  }

  async refreshHistory(
    request: SuiAdapterTypeMap['historyRequest']
  ): Promise<HistorySnapshot> {
    const networkId = requireSuiNetwork(request.networkId)
    try {
      const owner = requireAccountNetwork(networkId, request.account)
      const client = this.#client(networkId)
      const limit = request.limit ?? 25
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new ChainAdapterError(
          'invalid_request',
          'The Sui history limit must be between 1 and 100'
        )
      }
      return await refreshSuiHistory({
        client,
        networkId,
        accountId: request.account.accountId,
        owner,
        assets: request.assets,
        cursor: request.cursor,
        limit,
        observedAt: new Date(this.#context.now()).toISOString()
      })
    } catch (error) {
      throw mapUnexpectedError(error, 'refreshHistory', networkId)
    }
  }

  async getReceiveAddress(
    request: SuiAdapterTypeMap['receiveRequest']
  ): Promise<ReceiveAddress> {
    const networkId = requireSuiNetwork(request.networkId)
    try {
      const address = requireAccountNetwork(networkId, request.account)
      if (request.addressIndex !== undefined && request.addressIndex !== 0) {
        throw new ChainAdapterError(
          'unsupported',
          'Sui receive addresses are fixed for a derived account'
        )
      }
      return {
        chainId: SUI_CHAIN_ID,
        networkId,
        accountId: request.account.accountId,
        address,
        derivationPath: request.account.derivationPath,
        metadata: { signatureScheme: 'ed25519' }
      }
    } catch (error) {
      throw mapUnexpectedError(error, 'getReceiveAddress', networkId)
    }
  }

  async #planTransfer(input: PrepareTransferInput): Promise<PlannedTransfer> {
    const client = this.#client(input.networkId)
    const sender = normalizeAccountAddress(input.from)
    const recipient = normalizeAccountAddress(input.to)
    const coinType = normalizeCoinType(input.assetId)
    const native = coinType === SUI_COIN_TYPE
    const requestedAmount = input.sendAll
      ? 0n
      : parseAtomicAmount(input.amountAtomic ?? '')

    const assetCoins = await collectSuiCoinObjects(client, sender, coinType)
    const assetTotal = sumCoins(assetCoins)
    if (assetTotal === 0n || (!input.sendAll && assetTotal < requestedAmount)) {
      throw new ChainAdapterError(
        'insufficient_balance',
        `Insufficient ${native ? SUI_SYMBOL : 'coin'} balance`
      )
    }
    const selectedAssets: SuiSelectedCoins = native
      ? { coins: [], total: 0n }
      : selectSuiCoins(assetCoins, requestedAmount, {
          useAll: input.sendAll,
          resourceLabel: 'asset'
        })
    const amount = input.sendAll ? assetTotal : requestedAmount
    const shape: SuiTransferShape = {
      sender,
      recipient,
      amount,
      native,
      sendAll: input.sendAll,
      assetCoins: selectedAssets
    }
    const gasCandidates = native
      ? assetCoins
      : await collectSuiCoinObjects(client, sender, SUI_COIN_TYPE)
    const { referenceGasPrice } = await client.getReferenceGasPrice()
    const gasPrice = parseAtomicAmount(referenceGasPrice, {
      label: 'Reference gas price'
    })
    parseAtomicAmount(gasPrice.toString(), { label: 'Reference gas price' })
    const devInspect = await client.simulateTransaction({
      transaction: createSuiTransferTransaction(shape),
      checksEnabled: false,
      include: { effects: true }
    })
    const devInspectGas = parseDevInspectGas(devInspect, gasPrice)
    let gasBudget = BigInt(devInspectGas.safeBudget)
    let dryRunGas: SuiGasSummary | undefined
    let selectedGas: SuiSelectedCoins | undefined
    let objectRefs: readonly SuiObjectRef[] = []
    let bytes: Uint8Array | undefined

    for (let pass = 0; pass < 3; pass += 1) {
      const requiredGasBalance = native && !input.sendAll
        ? amount + gasBudget
        : gasBudget
      selectedGas = selectSuiCoins(gasCandidates, requiredGasBalance, {
        excludeObjectIds: new Set(
          selectedAssets.coins.map((coin) => coin.objectId)
        ),
        useAll: native && input.sendAll,
        resourceLabel: 'SUI gas'
      })
      objectRefs = [
        ...selectedAssets.coins.map((coin) =>
          toPreparedObjectRef(coin, 'asset')
        ),
        ...selectedGas.coins.map((coin) => toPreparedObjectRef(coin, 'gas'))
      ]
      if (objectRefs.length > SUI_MAX_TRANSACTION_COIN_OBJECTS) {
        throw new ChainAdapterError(
          'unsupported',
          'The Sui transaction requires too many total coin objects'
        )
      }
      await assertFreshSuiObjectRefs(client, sender, objectRefs)
      bytes = await buildSuiTransactionData(
        shape,
        selectedGas,
        gasPrice,
        gasBudget
      )
      const dryRun = await client.simulateTransaction({
        transaction: bytes,
        include: { effects: true }
      })
      dryRunGas = parseDryRunGas(dryRun, gasPrice)
      const requiredBudget = BigInt(dryRunGas.safeBudget)
      if (requiredBudget <= gasBudget) break
      gasBudget = requiredBudget
      if (pass === 2) {
        throw new ChainAdapterError(
          'fee_unavailable',
          'The Sui gas estimate did not converge'
        )
      }
    }
    if (!selectedGas || !bytes || !dryRunGas) {
      throw new ChainAdapterError('internal', 'The Sui transaction plan is incomplete')
    }
    const estimatedFee = BigInt(dryRunGas.netFee)
    const intentAmount = native && input.sendAll ? selectedGas.total - estimatedFee : amount
    if (intentAmount <= 0n) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'Insufficient SUI remaining after the estimated network fee'
      )
    }
    return {
      shape,
      gasCoins: selectedGas.coins,
      objectRefs,
      bytes,
      digest: calculateSuiTransactionDigest(bytes),
      gasPrice,
      gasBudget,
      devInspectGas,
      dryRunGas,
      intentAmount
    }
  }

  async #prepareTransfer(
    input: PrepareTransferInput
  ): Promise<PreparedTransaction<SuiPreparedData>> {
    let staleRebuilds = 0
    for (;;) {
      try {
        const plan = await this.#planTransfer(input)
        const createdAtMs = this.#context.now()
        return createPreparedTransaction({
          chainId: SUI_CHAIN_ID,
          networkId: input.networkId,
          operation: input.operation,
          createdAtMs,
          expiresAtMs: createdAtMs + SUI_PREVIEW_TTL_MS,
          intent: {
            from: plan.shape.sender,
            to: plan.shape.recipient,
            assetId: normalizeCoinType(input.assetId),
            amountAtomic: plan.intentAmount.toString(),
            fee: {
              assetId: SUI_COIN_TYPE,
              amountAtomic: plan.gasBudget.toString(),
              maximum: true
            },
            warnings: [
              ...(input.sendAll && plan.shape.native
                ? [
                    'Sui send-max transfers all selected SUI minus the actual execution gas; the displayed amount is the dry-run estimate.'
                  ]
                : []),
              ...(staleRebuilds > 0
                ? ['Coin object state changed and the preview was rebuilt once.']
                : [])
            ]
          },
          signing: {
            engine: 'wallet-core',
            format: SUI_TRANSACTION_DATA_FORMAT,
            signedFormat: SUI_SERIALIZED_SIGNATURE_FORMAT,
            key: { ...input.signingKey },
            payload: plan.bytes
          },
          chainData: {
            transactionDigest: plan.digest,
            objectRefs: plan.objectRefs,
            gasPrice: plan.gasPrice.toString(),
            gasBudget: plan.gasBudget.toString(),
            devInspectGas: plan.devInspectGas,
            dryRunGas: plan.dryRunGas,
            staleRebuilds,
            amountSemantics:
              input.sendAll && plan.shape.native
                ? 'all-balance-minus-actual-gas'
                : 'exact',
            sdkVersion: SUI_SDK_VERSION
          }
        })
      } catch (error) {
        if (
          error instanceof ChainAdapterError &&
          error.code === 'stale_state' &&
          staleRebuilds === 0
        ) {
          staleRebuilds += 1
          continue
        }
        throw error
      }
    }
  }

  async previewSend(
    request: SuiSendRequest
  ): Promise<PreparedTransaction<SuiPreparedData>> {
    const networkId = requireSuiNetwork(request.networkId)
    try {
      const from = requireAccountNetwork(networkId, request.account)
      if (request.memo) {
        throw new ChainAdapterError(
          'unsupported',
          'Sui coin transfers do not support an attached memo'
        )
      }
      return await this.#prepareTransfer({
        networkId,
        from,
        to: request.to,
        assetId: request.assetId,
        amountAtomic: request.amountAtomic,
        sendAll: request.options?.sendMax === true,
        signingKey: request.account.signingKey,
        operation: 'send'
      })
    } catch (error) {
      throw mapUnexpectedError(error, 'previewSend', networkId)
    }
  }

  async previewSweep(
    request: SuiSweepRequest
  ): Promise<PreparedTransaction<SuiPreparedData>> {
    const networkId = requireSuiNetwork(request.networkId)
    try {
      const destination = requireAccountNetwork(
        networkId,
        request.destinationAccount
      )
      if (request.memo) {
        throw new ChainAdapterError(
          'unsupported',
          'Sui coin transfers do not support an attached memo'
        )
      }
      if (!request.options?.sourceAddress) {
        throw new ChainAdapterError(
          'invalid_request',
          'A public source address is required for a Sui sweep'
        )
      }
      return await this.#prepareTransfer({
        networkId,
        from: request.options.sourceAddress,
        to: destination,
        assetId: request.assetId,
        sendAll: true,
        signingKey: request.sourceKey,
        operation: 'sweep'
      })
    } catch (error) {
      throw mapUnexpectedError(error, 'previewSweep', networkId)
    }
  }

  async broadcastPrepared(
    transaction: VerifiedPreparedTransaction<SuiPreparedData>
  ): Promise<BroadcastResult> {
    const networkId = requireSuiNetwork(transaction.prepared.networkId)
    try {
      if (
        transaction.prepared.chainId !== SUI_CHAIN_ID ||
        transaction.signed.chainId !== SUI_CHAIN_ID ||
        transaction.prepared.signing.format !== SUI_TRANSACTION_DATA_FORMAT ||
        transaction.signed.format !== SUI_SERIALIZED_SIGNATURE_FORMAT
      ) {
        throw new ChainAdapterError(
          'chain_mismatch',
          'The signed payload is not a Sui transaction'
        )
      }
      const sender = normalizeAccountAddress(transaction.prepared.intent.from)
      const bytes = transaction.prepared.signing.payload
      const localDigest = calculateSuiTransactionDigest(bytes)
      if (
        localDigest !== transaction.prepared.chainData.transactionDigest ||
        (transaction.signed.transactionId !== undefined &&
          transaction.signed.transactionId !== localDigest)
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The signed Sui transaction digest does not match the preview'
        )
      }
      const signature = await verifySuiSerializedSignature(
        bytes,
        transaction.signed.encoded,
        sender
      )
      const refs = preparedObjectRefs(transaction.prepared.chainData.objectRefs)
      const client = this.#client(networkId)
      await assertFreshSuiObjectRefs(client, sender, refs)
      let response: SuiClientTypes.TransactionResult<{ effects: true }>
      try {
        response = await client.executeTransaction({
          transaction: bytes,
          signatures: [signature],
          include: { effects: true }
        })
      } catch (error) {
        if (error instanceof ChainAdapterError) throw error
        throw new ChainAdapterError(
          'broadcast_rejected',
          'The Sui node rejected the signed transaction',
          {
            chainId: SUI_CHAIN_ID,
            networkId,
            diagnostic:
              error instanceof Error ? error.stack ?? error.message : String(error)
          }
        )
      }
      const executed =
        response.$kind === 'Transaction'
          ? response.Transaction
          : response.FailedTransaction
      if (
        executed.digest !== localDigest ||
        executed.effects?.transactionDigest !== localDigest
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui node returned a different transaction digest'
        )
      }
      if (!executed.effects) {
        throw new ChainAdapterError(
          'verification_failed',
          'The Sui node omitted transaction effects after broadcast'
        )
      }
      assertSuiEffectsSucceeded(executed.effects, 'broadcast')
      return {
        transactionId: localDigest,
        acceptedAt: new Date(this.#context.now()).toISOString(),
        endpointClass: 'broadcast',
        metadata: {
          executionStatus: executed.status.success ? 'success' : 'failure'
        }
      }
    } catch (error) {
      throw mapUnexpectedError(error, 'broadcastPrepared', networkId)
    }
  }
}
