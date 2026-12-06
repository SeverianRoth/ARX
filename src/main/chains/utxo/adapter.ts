import { payments } from 'bitcoinjs-lib'

import type {
  AddressValidation,
  BalanceSnapshot,
  BroadcastResult,
  ChainAdapter,
  ChainAdapterContext,
  ChainDescriptor,
  ChainHistoryItem,
  ChainModule,
  HistorySnapshot,
  ReceiveAddress
} from '../foundation/adapter'
import { defineChainCapabilities } from '../foundation/adapter'
import { ChainAdapterError, normalizeChainError } from '../foundation/errors'
import {
  createPreparedTransaction,
  type PreparedTransaction,
  type VerifiedPreparedTransaction
} from '../foundation/preparedTransaction'
import {
  addressFromPublicKey,
  decodeUtxoAddress,
  scriptHashForElectrum
} from './address'
import {
  loadFeeRate,
  loadHistoryItems,
  loadHydratedUtxos,
  verifyElectrumNetwork,
  type UtxoScanTarget
} from './dataSource'
import {
  ElectrumRpcError,
  normalizeElectrumEndpoints,
  ProxyElectrumClient,
  type UtxoRpcClient
} from './electrum'
import { normalizeEsploraUrl, ProxyEsploraClient } from './esplora'
import { planUtxoSpend, validateInputWeights, type UtxoPlan } from './planner'
import {
  buildUnsignedUtxoTransaction,
  createUtxoSigningRequest,
  encodeUtxoSigningRequest,
  signingRequestAccounting,
  transactionVirtualSizeFromBytes,
  verifySignedUtxoTransaction
} from './transaction'
import type {
  UtxoAdapterTypeMap,
  UtxoAddressType,
  UtxoBalanceRequest,
  UtxoChainDefinition,
  UtxoDeriveRequest,
  UtxoElectrumEndpoint,
  UtxoHistoryRequest,
  UtxoNetworkDefinition,
  UtxoPreparedData,
  UtxoPublicAccount,
  UtxoReceiveRequest,
  UtxoSendRequest,
  UtxoSweepRequest
} from './types'

const PREVIEW_TTL_MS = 5 * 60_000
const MAX_DERIVATION_INDEX = 0x7fff_ffff
const CHANGE_DISCOVERY_GAP = 20
const MAX_CHANGE_DISCOVERY_INDEX = 1_000
const FINAL_SEQUENCE = 0xffff_ffff
const RBF_SEQUENCE = 0xffff_fffd

const CAPABILITIES = defineChainCapabilities([
  'derivePublicAccount',
  'validateAddress',
  'refreshBalances',
  'refreshHistory',
  'getReceiveAddress',
  'previewSend',
  'previewSweep',
  'broadcastPrepared'
])

type UtxoDataSource =
  | {
      kind: 'electrum-tls'
      endpoints: readonly UtxoElectrumEndpoint[]
    }
  | {
      kind: 'esplora-https'
      url: string
    }

function normalizeDataSource(options: {
  endpoint?: UtxoElectrumEndpoint
  fallbackEndpoints?: readonly UtxoElectrumEndpoint[]
  esploraUrl?: string
}): UtxoDataSource {
  const hasElectrum = options.endpoint !== undefined
  const hasEsplora = options.esploraUrl !== undefined
  if (hasElectrum === hasEsplora) {
    throw new ChainAdapterError(
      'invalid_request',
      'Exactly one UTXO data source must be configured'
    )
  }
  if (hasEsplora) {
    if (
      options.fallbackEndpoints !== undefined &&
      (!Array.isArray(options.fallbackEndpoints) ||
        options.fallbackEndpoints.length !== 0)
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Esplora data sources cannot include Electrum fallback endpoints'
      )
    }
    return {
      kind: 'esplora-https',
      url: normalizeEsploraUrl(options.esploraUrl)
    }
  }
  return {
    kind: 'electrum-tls',
    endpoints: normalizeElectrumEndpoints(
      options.endpoint,
      options.fallbackEndpoints
    )
  }
}

function preparedDataSource(data: UtxoPreparedData): UtxoDataSource {
  try {
    if (
      data.endpointTransport === 'electrum-tls' &&
      data.endpointUrl === ''
    ) {
      return normalizeDataSource({
        endpoint: {
          host: data.endpointHost,
          port: data.endpointPort
        },
        fallbackEndpoints:
          data.fallbackEndpoints as unknown as readonly UtxoElectrumEndpoint[]
      })
    }
    if (
      data.endpointTransport === 'esplora-https' &&
      data.endpointHost === '' &&
      data.endpointPort === 0 &&
      data.fallbackEndpoints.length === 0
    ) {
      return normalizeDataSource({ esploraUrl: data.endpointUrl })
    }
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'Prepared UTXO data-source commitment is malformed',
      { cause: error }
    )
  }
  throw new ChainAdapterError(
    'verification_failed',
    'Prepared UTXO data-source commitment is malformed'
  )
}

async function withVerifiedUtxoClient<T>(options: {
  context: ChainAdapterContext
  network: UtxoNetworkDefinition
  source: UtxoDataSource
  operationEndpointClass?: 'node' | 'broadcast'
  operation: (client: UtxoRpcClient) => Promise<T>
}): Promise<T> {
  let lastFailure: unknown
  if (options.source.kind === 'esplora-https') {
    const client = new ProxyEsploraClient(
      options.context.transport,
      options.source.url
    )
    try {
      await verifyElectrumNetwork({ client, network: options.network })
    } catch (error) {
      if (
        error instanceof ChainAdapterError &&
        (error.code === 'chain_mismatch' ||
          error.code === 'invalid_request' ||
          error.code === 'network_blocked' ||
          error.code === 'network_policy_violation' ||
          error.code === 'verification_failed')
      ) {
        throw error
      }
      lastFailure = error
    }
    if (lastFailure === undefined) {
      try {
        return await options.operation(
          options.operationEndpointClass === 'broadcast'
            ? new ProxyEsploraClient(
                options.context.transport,
                options.source.url,
                'broadcast'
              )
            : client
        )
      } catch (error) {
        if (
          error instanceof ElectrumRpcError ||
          (error instanceof ChainAdapterError &&
            error.code !== 'network_unavailable')
        ) {
          throw error
        }
        lastFailure = error
      }
    }
    throw normalizeChainError(lastFailure, {
      code: 'network_unavailable',
      message: 'The configured Esplora endpoint failed verification or transport',
      networkId: options.network.id
    })
  }
  for (const endpoint of options.source.endpoints) {
    const client = new ProxyElectrumClient(options.context.transport, endpoint)
    const runOnEndpoint = async (): Promise<
      { ok: true; value: T } | { ok: false; error: unknown }
    > => {
      try {
        await verifyElectrumNetwork({ client, network: options.network })
      } catch (error) {
        if (
          error instanceof ChainAdapterError &&
          (error.code === 'chain_mismatch' ||
            error.code === 'invalid_request' ||
            error.code === 'network_blocked' ||
            error.code === 'network_policy_violation')
        ) {
          throw error
        }
        return { ok: false, error }
      }
      try {
        return { ok: true, value: await options.operation(client) }
      } catch (error) {
        if (
          error instanceof ElectrumRpcError ||
          (error instanceof ChainAdapterError &&
            error.code !== 'network_unavailable')
        ) {
          throw error
        }
        return { ok: false, error }
      }
    }
    const outcome =
      options.context.transport.policy.mode === 'deterministic-fake'
        ? await runOnEndpoint()
        : await client.withSession(runOnEndpoint)
    if (outcome.ok) return outcome.value
    lastFailure = outcome.error
  }
  throw normalizeChainError(lastFailure, {
    code: 'network_unavailable',
    message: 'Every configured Electrum endpoint failed verification or transport',
    networkId: options.network.id
  })
}

function networkFor(
  definition: UtxoChainDefinition,
  networkId: string
): UtxoNetworkDefinition {
  const network = definition.networks[networkId]
  if (!network) {
    throw new ChainAdapterError(
      'chain_mismatch',
      `${networkId} is not a ${definition.displayName} network`,
      { chainId: definition.chainId, networkId }
    )
  }
  return network
}

function assertIndex(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DERIVATION_INDEX) {
    throw new ChainAdapterError(
      'invalid_request',
      `${label} must be a non-negative hardened-child-safe integer`
    )
  }
}

function addressTypeFor(
  network: UtxoNetworkDefinition,
  requested?: UtxoAddressType
): UtxoAddressType {
  const addressType = requested ?? network.defaultAddressType
  if (!network.supportedAddressTypes.includes(addressType)) {
    throw new ChainAdapterError(
      'unsupported',
      `${addressType} accounts are not supported on ${network.id}`
    )
  }
  return addressType
}

function assertAccount(
  definition: UtxoChainDefinition,
  networkId: string,
  account: UtxoPublicAccount
): void {
  const network = networkFor(definition, networkId)
  if (
    account.chainId !== definition.chainId ||
    account.networkId !== networkId ||
    !account.accountId ||
    !account.address ||
    !account.derivationPath ||
    !account.publicKey ||
    !account.signingKey?.id ||
    !['vault-profile', 'imported-session', 'hardware', 'watch-only'].includes(
      account.signingKey.kind
    )
  ) {
    throw new ChainAdapterError(
      'chain_mismatch',
      'Account does not belong to the requested chain and network',
      { chainId: definition.chainId, networkId }
    )
  }
  try {
    assertIndex(account.accountIndex, 'Account index')
    assertIndex(account.addressIndex, 'Address index')
    if (!network.supportedAddressTypes.includes(account.addressType)) {
      throw new Error('unsupported account address type')
    }
    if (!/^(?:02|03)[0-9a-f]{64}$/u.test(account.publicKey)) {
      throw new Error('invalid compressed public key')
    }
    const expectedPath = definition.derivationPath(
      networkId,
      account.addressType,
      account.accountIndex,
      0,
      account.addressIndex
    )
    const expectedAccountId = [
      definition.chainId,
      networkId,
      account.addressType,
      account.accountIndex,
      account.addressIndex
    ].join(':')
    const expectedAddress = addressFromPublicKey(
      definition,
      network,
      Buffer.from(account.publicKey, 'hex'),
      account.addressType
    )
    const normalizedAddress = decodeUtxoAddress(
      definition,
      network,
      account.address
    ).normalizedAddress
    if (
      account.derivationPath !== expectedPath ||
      account.accountId !== expectedAccountId ||
      normalizedAddress !== expectedAddress
    ) {
      throw new Error('account fields disagree')
    }
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'Stored account address, public key, and derivation metadata disagree',
      {
        chainId: definition.chainId,
        networkId,
        cause: error
      }
    )
  }
}

function exactAmount(value: string, label: string, allowZero = false): bigint {
  if (!/^(0|[1-9][0-9]*)$/u.test(value)) {
    throw new ChainAdapterError(
      'invalid_amount',
      `${label} must be an exact non-negative base-unit integer`
    )
  }
  const amount = BigInt(value)
  if (!allowZero && amount === 0n) {
    throw new ChainAdapterError('invalid_amount', `${label} must be greater than zero`)
  }
  return amount
}

async function deriveAt(options: {
  definition: UtxoChainDefinition
  network: UtxoNetworkDefinition
  context: ChainAdapterContext
  key: UtxoDeriveRequest['key']
  accountIndex: number
  addressIndex: number
  change: 0 | 1
  addressType: UtxoAddressType
}): Promise<{
  address: string
  publicKey: Uint8Array
  derivationPath: string
}> {
  assertIndex(options.accountIndex, 'Account index')
  assertIndex(options.addressIndex, 'Address index')
  const derivationPath = options.definition.derivationPath(
    options.network.id,
    options.addressType,
    options.accountIndex,
    options.change,
    options.addressIndex
  )
  const derived = await options.context.deriver.derivePublicAccount({
    chainId: options.definition.chainId,
    networkId: options.network.id,
    engine: 'chain-native',
    key: options.key,
    derivationPath,
    coinType: options.definition.coinType,
    options: {
      addressType: options.addressType,
      change: options.change,
      cashAddressPrefix: options.network.cashAddressPrefix ?? ''
    }
  })
  if (
    !derived.publicKey ||
    derived.publicKey.byteLength !== 33 ||
    (derived.publicKey[0] !== 2 && derived.publicKey[0] !== 3)
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Account deriver did not return a compressed secp256k1 public key',
      { chainId: options.definition.chainId, networkId: options.network.id }
    )
  }
  const address = addressFromPublicKey(
    options.definition,
    options.network,
    derived.publicKey,
    options.addressType
  )
  let normalizedDerived: string
  try {
    normalizedDerived = decodeUtxoAddress(
      options.definition,
      options.network,
      derived.address
    ).normalizedAddress
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'Account deriver returned an invalid chain address',
      { cause: error }
    )
  }
  if (normalizedDerived !== address) {
    throw new ChainAdapterError(
      'verification_failed',
      'Locally derived address disagrees with the opaque account deriver'
    )
  }
  return { address, publicKey: derived.publicKey, derivationPath }
}

async function assertAccountKeyBinding(options: {
  definition: UtxoChainDefinition
  network: UtxoNetworkDefinition
  context: ChainAdapterContext
  account: UtxoPublicAccount
}): Promise<void> {
  const derived = await deriveAt({
    definition: options.definition,
    network: options.network,
    context: options.context,
    key: options.account.signingKey,
    accountIndex: options.account.accountIndex,
    addressIndex: options.account.addressIndex,
    change: 0,
    addressType: options.account.addressType
  })
  if (
    derived.address !== options.account.address ||
    derived.derivationPath !== options.account.derivationPath ||
    Buffer.from(derived.publicKey).toString('hex') !== options.account.publicKey
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Opaque signing-key reference does not control the stored account',
      {
        chainId: options.definition.chainId,
        networkId: options.network.id
      }
    )
  }
}

function targetForAccount(
  definition: UtxoChainDefinition,
  network: UtxoNetworkDefinition,
  account: UtxoPublicAccount
): UtxoScanTarget {
  const decoded = decodeUtxoAddress(definition, network, account.address)
  return {
    scriptPubKey: decoded.scriptPubKey,
    addressType: account.addressType,
    derivationPath: account.derivationPath
  }
}

async function discoverAccountTargets(options: {
  definition: UtxoChainDefinition
  network: UtxoNetworkDefinition
  context: ChainAdapterContext
  client: UtxoRpcClient
  account: UtxoPublicAccount
}): Promise<{
  targets: readonly UtxoScanTarget[]
  nextChangeIndex: number
}> {
  const external = targetForAccount(
    options.definition,
    options.network,
    options.account
  )
  const targets: UtxoScanTarget[] = [external]
  const seenScripts = new Set([
    Buffer.from(external.scriptPubKey).toString('hex')
  ])

  let nextExternalIndex = 0
  let externalConsecutiveUnused = 0
  let nextInternalIndex = 0
  let lastUsedChangeIndex = -1
  let internalConsecutiveUnused = 0

  while (
    externalConsecutiveUnused < CHANGE_DISCOVERY_GAP ||
    internalConsecutiveUnused < CHANGE_DISCOVERY_GAP
  ) {
    const pendingProbes: { change: 0 | 1; addressIndex: number }[] = []

    if (externalConsecutiveUnused < CHANGE_DISCOVERY_GAP) {
      const needed = CHANGE_DISCOVERY_GAP - externalConsecutiveUnused
      let added = 0
      while (added < needed) {
        if (nextExternalIndex >= MAX_CHANGE_DISCOVERY_INDEX) {
          throw new ChainAdapterError(
            'verification_failed',
            'External-address discovery exceeded its safety limit'
          )
        }
        const candidateIndex = nextExternalIndex
        nextExternalIndex += 1
        if (candidateIndex === options.account.addressIndex) {
          // Primary account address is already in targets[0]; keep scanning
          // a full gap window past it so higher receive indices are discovered.
          externalConsecutiveUnused = 0
          continue
        }
        pendingProbes.push({ change: 0, addressIndex: candidateIndex })
        added += 1
      }
    }

    if (internalConsecutiveUnused < CHANGE_DISCOVERY_GAP) {
      const needed = CHANGE_DISCOVERY_GAP - internalConsecutiveUnused
      if (nextInternalIndex >= MAX_CHANGE_DISCOVERY_INDEX) {
        throw new ChainAdapterError(
          'verification_failed',
          'Internal-address discovery exceeded its safety limit'
        )
      }
      const count = Math.min(
        needed,
        MAX_CHANGE_DISCOVERY_INDEX - nextInternalIndex
      )
      for (let offset = 0; offset < count; offset += 1) {
        pendingProbes.push({
          change: 1,
          addressIndex: nextInternalIndex + offset
        })
      }
      nextInternalIndex += count
    }

    if (pendingProbes.length === 0) break

    const batch = await Promise.all(
      pendingProbes.map(async (probe) => {
        const derived = await deriveAt({
          definition: options.definition,
          network: options.network,
          context: options.context,
          key: options.account.signingKey,
          accountIndex: options.account.accountIndex,
          addressIndex: probe.addressIndex,
          change: probe.change,
          addressType: options.account.addressType
        })
        const decoded = decodeUtxoAddress(
          options.definition,
          options.network,
          derived.address
        )
        return { ...probe, derived, decoded }
      })
    )
    const histories = await options.client.requestBatch<unknown>(
      batch.map((item) => ({
        method: 'blockchain.scripthash.get_history',
        params: [scriptHashForElectrum(item.decoded.scriptPubKey)]
      }))
    )

    for (let offset = 0; offset < batch.length; offset += 1) {
      const history = histories[offset]
      const item = batch[offset]
      if (!Array.isArray(history)) {
        throw new ChainAdapterError(
          'verification_failed',
          item.change === 1
            ? 'Electrum internal-address history response is malformed'
            : 'Electrum external-address history response is malformed'
        )
      }
      if (
        item.change === 0 &&
        externalConsecutiveUnused >= CHANGE_DISCOVERY_GAP
      ) {
        continue
      }
      if (
        item.change === 1 &&
        internalConsecutiveUnused >= CHANGE_DISCOVERY_GAP
      ) {
        continue
      }
      const scriptHex = Buffer.from(item.decoded.scriptPubKey).toString('hex')
      if (seenScripts.has(scriptHex)) {
        throw new ChainAdapterError(
          'verification_failed',
          'Account derivation produced a duplicate external/internal script'
        )
      }
      seenScripts.add(scriptHex)
      targets.push({
        scriptPubKey: item.decoded.scriptPubKey,
        addressType: options.account.addressType,
        derivationPath: item.derived.derivationPath,
        historyUsed: history.length > 0
      })
      if (item.change === 0) {
        if (history.length > 0) {
          externalConsecutiveUnused = 0
        } else {
          externalConsecutiveUnused += 1
        }
      } else {
        if (history.length > 0) {
          lastUsedChangeIndex = item.addressIndex
          internalConsecutiveUnused = 0
        } else {
          internalConsecutiveUnused += 1
        }
      }
    }
  }
  return {
    targets,
    nextChangeIndex: lastUsedChangeIndex + 1
  }
}

function warningsForPlan(
  definition: UtxoChainDefinition,
  plan: UtxoPlan,
  rbf: boolean
): string[] {
  const warnings = [
    `Fee rate: ${plan.feeRateAtomicPerVbyte.toString()} ${definition.symbol} atomic units/vB; planned fee: ${plan.fee.toString()} atomic units.`,
    plan.change === 0n
      ? 'No change output is created; any sub-dust remainder is included in the exact miner fee.'
      : `Change output: ${plan.change.toString()} atomic units.`
  ]
  if (rbf) warnings.push('The transaction uses an opt-in RBF sequence.')
  if (plan.excludedTokenUtxos > 0 || plan.excludedUnknownTokenUtxos > 0) {
    warnings.push(
      `${plan.excludedTokenUtxos + plan.excludedUnknownTokenUtxos} token-bearing, malformed, or unverified UTXO(s) were excluded and cannot be burned by this transaction.`
    )
  }
  return warnings
}

function protocolMemoOutput(memo: string | undefined):
  | { value: bigint; scriptPubKey: Uint8Array; change: false }
  | undefined {
  if (memo === undefined) return undefined
  const bytes = Buffer.from(memo, 'utf8')
  if (bytes.byteLength < 1 || bytes.byteLength > 80) {
    throw new ChainAdapterError(
      'invalid_request',
      'UTXO transaction memo must contain 1 to 80 UTF-8 bytes'
    )
  }
  const output = payments.embed({ data: [bytes] }).output
  if (!output) {
    throw new ChainAdapterError(
      'verification_failed',
      'UTXO transaction memo could not be encoded'
    )
  }
  return {
    value: 0n,
    scriptPubKey: Uint8Array.from(output),
    change: false
  }
}

function createPrepared(options: {
  definition: UtxoChainDefinition
  networkId: string
  operation: 'send' | 'sweep'
  from: string
  to: string
  key: UtxoPublicAccount['signingKey']
  source: UtxoDataSource
  plan: UtxoPlan
  rbf: boolean
  context: ChainAdapterContext
  memo?: string
}): PreparedTransaction<UtxoPreparedData> {
  const sequence = options.rbf ? RBF_SEQUENCE : FINAL_SEQUENCE
  const unsigned = buildUnsignedUtxoTransaction({
    transactionVersion: options.definition.transactionVersion,
    inputs: options.plan.inputs,
    outputs: options.plan.outputs,
    sequence
  })
  const signingRequest = createUtxoSigningRequest({
    chainId: options.definition.chainId,
    networkId: options.networkId,
    transaction: unsigned,
    sighashMode: options.definition.sighashMode,
    inputs: options.plan.inputs,
    sighashType: options.definition.sighashType
  })
  const createdAtMs = options.context.now()
  const tokenSafety = options.definition.cashTokens
    ? 'cash-tokens-excluded-fail-closed'
    : 'not-applicable'
  return createPreparedTransaction<UtxoPreparedData>({
    chainId: options.definition.chainId,
    networkId: options.networkId,
    operation: options.operation,
    createdAtMs,
    expiresAtMs: createdAtMs + PREVIEW_TTL_MS,
    intent: {
      from: options.from,
      to: options.to,
      assetId: options.definition.assetId,
      amountAtomic: options.plan.amount.toString(),
      ...(options.memo ? { memo: options.memo } : {}),
      fee: {
        assetId: options.definition.assetId,
        amountAtomic: options.plan.fee.toString(),
        maximum: false
      },
      warnings: warningsForPlan(options.definition, options.plan, options.rbf)
    },
    signing: {
      engine: 'chain-native',
      format: 'arx-utxo-signing-request-v1',
      signedFormat: `raw-${options.definition.chainId}-transaction-v1`,
      key: options.key,
      payload: encodeUtxoSigningRequest(signingRequest)
    },
    chainData: {
      endpointTransport: options.source.kind,
      endpointHost:
        options.source.kind === 'electrum-tls'
          ? options.source.endpoints[0].host
          : '',
      endpointPort:
        options.source.kind === 'electrum-tls'
          ? options.source.endpoints[0].port
          : 0,
      endpointUrl:
        options.source.kind === 'esplora-https' ? options.source.url : '',
      fallbackEndpoints:
        options.source.kind === 'electrum-tls'
          ? options.source.endpoints.slice(1).map((endpoint) => ({
              host: endpoint.host,
              port: endpoint.port
            }))
          : [],
      feeRateAtomicPerVbyte: options.plan.feeRateAtomicPerVbyte.toString(),
      estimatedVbytes: options.plan.estimatedVbytes,
      selectedInputCount: options.plan.inputs.length,
      selectedTotalAtomic: options.plan.selectedTotal.toString(),
      changeAtomic: options.plan.change.toString(),
      sendMax: options.plan.sendMax,
      rbf: options.rbf,
      tokenSafety,
      memoHex: options.memo
        ? Buffer.from(options.memo, 'utf8').toString('hex')
        : ''
    }
  })
}

class UtxoChainAdapter implements ChainAdapter<UtxoAdapterTypeMap> {
  readonly descriptor: ChainDescriptor
  readonly #definition: UtxoChainDefinition
  readonly #context: ChainAdapterContext

  constructor(
    definition: UtxoChainDefinition,
    descriptor: ChainDescriptor,
    context: ChainAdapterContext
  ) {
    this.#definition = definition
    this.descriptor = {
      ...descriptor,
      networkIds: [...descriptor.networkIds],
      capabilities: { ...descriptor.capabilities }
    }
    this.#context = context
  }

  async derivePublicAccount(request: UtxoDeriveRequest): Promise<UtxoPublicAccount> {
    const network = networkFor(this.#definition, request.networkId)
    const addressIndex = request.addressIndex ?? 0
    const addressType = addressTypeFor(network, request.addressType)
    const derived = await deriveAt({
      definition: this.#definition,
      network,
      context: this.#context,
      key: request.key,
      accountIndex: request.accountIndex,
      addressIndex,
      change: 0,
      addressType
    })
    return {
      chainId: this.#definition.chainId,
      networkId: request.networkId,
      accountId: [
        this.#definition.chainId,
        request.networkId,
        addressType,
        request.accountIndex,
        addressIndex
      ].join(':'),
      address: derived.address,
      derivationPath: derived.derivationPath,
      publicKey: Buffer.from(derived.publicKey).toString('hex'),
      signingKey: { ...request.key },
      accountIndex: request.accountIndex,
      addressIndex,
      addressType,
      metadata: {
        addressType,
        coinType: this.#definition.coinType
      }
    }
  }

  async validateAddress(request: {
    networkId: string
    address: string
  }): Promise<AddressValidation> {
    const network = networkFor(this.#definition, request.networkId)
    try {
      const decoded = decodeUtxoAddress(
        this.#definition,
        network,
        request.address
      )
      return {
        valid: true,
        normalizedAddress: decoded.normalizedAddress,
        networkId: request.networkId,
        metadata: { outputKind: decoded.outputKind }
      }
    } catch (error) {
      if (error instanceof ChainAdapterError && error.code === 'invalid_address') {
        return { valid: false, networkId: request.networkId, reason: error.message }
      }
      throw error
    }
  }

  async refreshBalances(request: UtxoBalanceRequest): Promise<BalanceSnapshot> {
    const network = networkFor(this.#definition, request.networkId)
    assertAccount(this.#definition, request.networkId, request.account)
    const source = normalizeDataSource(request)
    const utxos = await withVerifiedUtxoClient({
      context: this.#context,
      network,
      source,
      operation: async (client) => {
        const discovered = await discoverAccountTargets({
          definition: this.#definition,
          network,
          context: this.#context,
          client,
          account: request.account
        })
        return await loadHydratedUtxos({
          client,
          definition: this.#definition,
          targets: discovered.targets
        })
      }
    })
    const total = utxos.reduce((sum, utxo) => sum + utxo.value, 0n)
    const spendable = utxos
      .filter((utxo) => utxo.tokenStatus === 'none')
      .reduce((sum, utxo) => sum + utxo.value, 0n)
    const confirmed = utxos
      .filter((utxo) => utxo.height > 0)
      .reduce((sum, utxo) => sum + utxo.value, 0n)
    return {
      chainId: this.#definition.chainId,
      networkId: request.networkId,
      accountId: request.account.accountId,
      observedAt: new Date(this.#context.now()).toISOString(),
      balances: [
        {
          assetId: this.#definition.assetId,
          symbol: this.#definition.symbol,
          decimals: this.#definition.decimals,
          amountAtomic: total.toString(),
          metadata: {
            confirmedAtomic: confirmed.toString(),
            spendableAtomic: spendable.toString(),
            tokenLockedAtomic: (total - spendable).toString(),
            utxoCount: utxos.length
          }
        }
      ]
    }
  }

  async refreshHistory(request: UtxoHistoryRequest): Promise<HistorySnapshot> {
    const network = networkFor(this.#definition, request.networkId)
    assertAccount(this.#definition, request.networkId, request.account)
    const source = normalizeDataSource(request)
    const result = await withVerifiedUtxoClient({
      context: this.#context,
      network,
      source,
      operation: async (client) => {
        const discovered = await discoverAccountTargets({
          definition: this.#definition,
          network,
          context: this.#context,
          client,
          account: request.account
        })
        return await loadHistoryItems({
          client,
          definition: this.#definition,
          targets: discovered.targets,
          assetId: this.#definition.assetId,
          cursor: request.cursor,
          limit: request.limit
        })
      }
    })
    return {
      chainId: this.#definition.chainId,
      networkId: request.networkId,
      accountId: request.account.accountId,
      observedAt: new Date(this.#context.now()).toISOString(),
      items: result.items as readonly ChainHistoryItem[],
      nextCursor: result.nextCursor,
      complete: result.complete
    }
  }

  async getReceiveAddress(request: UtxoReceiveRequest): Promise<ReceiveAddress> {
    const network = networkFor(this.#definition, request.networkId)
    assertAccount(this.#definition, request.networkId, request.account)
    await assertAccountKeyBinding({
      definition: this.#definition,
      network,
      context: this.#context,
      account: request.account
    })
    const addressIndex = request.addressIndex ?? request.account.addressIndex
    const derived = await deriveAt({
      definition: this.#definition,
      network,
      context: this.#context,
      key: request.account.signingKey,
      accountIndex: request.account.accountIndex,
      addressIndex,
      change: 0,
      addressType: request.account.addressType
    })
    return {
      chainId: this.#definition.chainId,
      networkId: request.networkId,
      accountId: request.account.accountId,
      address: derived.address,
      derivationPath: derived.derivationPath,
      metadata: { addressType: request.account.addressType }
    }
  }

  async previewSend(
    request: UtxoSendRequest
  ): Promise<PreparedTransaction<UtxoPreparedData>> {
    const network = networkFor(this.#definition, request.networkId)
    assertAccount(this.#definition, request.networkId, request.account)
    await assertAccountKeyBinding({
      definition: this.#definition,
      network,
      context: this.#context,
      account: request.account
    })
    if (request.assetId !== this.#definition.assetId) {
      throw new ChainAdapterError('unsupported', 'Only the native asset is supported')
    }
    const source = normalizeDataSource(request)
    const recipient = decodeUtxoAddress(this.#definition, network, request.to)
    const scan = await withVerifiedUtxoClient({
      context: this.#context,
      network,
      source,
      operation: async (client) => {
        const discovered = await discoverAccountTargets({
          definition: this.#definition,
          network,
          context: this.#context,
          client,
          account: request.account
        })
        const [utxos, feeRate] = await Promise.all([
          loadHydratedUtxos({
            client,
            definition: this.#definition,
            targets: discovered.targets
          }),
          loadFeeRate({
            client,
            definition: this.#definition,
            explicit: request.feeRateAtomicPerVbyte
          })
        ])
        return { discovered, utxos, feeRate }
      }
    })
    const changeIndex =
      request.changeAddressIndex ?? scan.discovered.nextChangeIndex
    if (changeIndex !== scan.discovered.nextChangeIndex) {
      throw new ChainAdapterError(
        'invalid_request',
        `Change address index must be the next unused internal index (${scan.discovered.nextChangeIndex})`
      )
    }
    const change = await deriveAt({
      definition: this.#definition,
      network,
      context: this.#context,
      key: request.account.signingKey,
      accountIndex: request.account.accountIndex,
      addressIndex: changeIndex,
      change: 1,
      addressType: request.account.addressType
    })
    const changeDecoded = decodeUtxoAddress(
      this.#definition,
      network,
      change.address
    )
    const memoOutput = protocolMemoOutput(request.memo)
    const plan = planUtxoSpend({
      definition: this.#definition,
      utxos: scan.utxos,
      recipientScript: recipient.scriptPubKey,
      changeScript: changeDecoded.scriptPubKey,
      amount: request.sendMax
        ? undefined
        : exactAmount(request.amountAtomic, 'Send amount'),
      feeRateAtomicPerVbyte: scan.feeRate,
      sendMax: request.sendMax === true,
      confirmedOnly: request.confirmedOnly === true,
      ...(memoOutput ? { trailingOutputs: [memoOutput] } : {})
    })
    const rbf = this.#definition.supportsRbf && request.rbf === true
    return createPrepared({
      definition: this.#definition,
      networkId: request.networkId,
      operation: 'send',
      from: request.account.address,
      to: recipient.normalizedAddress,
      key: request.account.signingKey,
      source,
      plan,
      rbf,
      context: this.#context,
      ...(request.memo ? { memo: request.memo } : {})
    })
  }

  async previewSweep(
    request: UtxoSweepRequest
  ): Promise<PreparedTransaction<UtxoPreparedData>> {
    const network = networkFor(this.#definition, request.networkId)
    assertAccount(this.#definition, request.networkId, request.destinationAccount)
    await assertAccountKeyBinding({
      definition: this.#definition,
      network,
      context: this.#context,
      account: request.destinationAccount
    })
    if (request.assetId !== this.#definition.assetId) {
      throw new ChainAdapterError('unsupported', 'Only the native asset is supported')
    }
    const source = normalizeDataSource(request)
    const addressTypes = request.sourceAddressTypes ?? network.supportedAddressTypes
    if (
      addressTypes.length === 0 ||
      new Set(addressTypes).size !== addressTypes.length ||
      addressTypes.some((type) => !network.supportedAddressTypes.includes(type))
    ) {
      throw new ChainAdapterError(
        'invalid_request',
        'Sweep address types are empty, duplicated, or unsupported'
      )
    }
    const accountIndex = request.sourceAccountIndex ?? 0
    const addressIndex = request.sourceAddressIndex ?? 0
    const sources = await Promise.all(
      addressTypes.map(async (addressType) => ({
        addressType,
        derived: await deriveAt({
          definition: this.#definition,
          network,
          context: this.#context,
          key: request.sourceKey,
          accountIndex,
          addressIndex,
          change: 0,
          addressType
        })
      }))
    )
    const targets: UtxoScanTarget[] = sources.map((source) => ({
      scriptPubKey: decodeUtxoAddress(
        this.#definition,
        network,
        source.derived.address
      ).scriptPubKey,
      addressType: source.addressType,
      derivationPath: source.derived.derivationPath
    }))
    const destination = decodeUtxoAddress(
      this.#definition,
      network,
      request.destinationAccount.address
    )
    const [utxos, feeRate] = await withVerifiedUtxoClient({
      context: this.#context,
      network,
      source,
      operation: async (client) =>
        await Promise.all([
          loadHydratedUtxos({ client, definition: this.#definition, targets }),
          loadFeeRate({
            client,
            definition: this.#definition,
            explicit: request.feeRateAtomicPerVbyte
          })
        ])
    })
    const plan = planUtxoSpend({
      definition: this.#definition,
      utxos,
      recipientScript: destination.scriptPubKey,
      feeRateAtomicPerVbyte: feeRate,
      sendMax: true,
      confirmedOnly: request.confirmedOnly === true
    })
    const rbf = this.#definition.supportsRbf && request.rbf === true
    return createPrepared({
      definition: this.#definition,
      networkId: request.networkId,
      operation: 'sweep',
      from: sources.map((source) => source.derived.address).join(', '),
      to: destination.normalizedAddress,
      key: request.sourceKey,
      source,
      plan,
      rbf,
      context: this.#context
    })
  }

  async broadcastPrepared(
    transaction: VerifiedPreparedTransaction<UtxoPreparedData>
  ): Promise<BroadcastResult> {
    const network = this.#definition.networks[transaction.prepared.networkId]
    if (
      transaction.prepared.chainId !== this.#definition.chainId ||
      !network
    ) {
      throw new ChainAdapterError(
        'chain_mismatch',
        'Prepared transaction belongs to a different chain or network'
      )
    }
    if (!network.broadcastEnabled) {
      throw new ChainAdapterError(
        'network_policy_violation',
        `${this.#definition.displayName} mainnet broadcast is disabled until the packaged product gate is complete`,
        {
          chainId: this.#definition.chainId,
          networkId: transaction.prepared.networkId,
          operation: 'broadcastPrepared'
        }
      )
    }
    const expectedTxid = verifySignedUtxoTransaction(
      transaction.prepared.signing.payload,
      transaction.signed.encoded
    )
    const accounting = signingRequestAccounting(
      transaction.prepared.signing.payload
    )
    const feeRate = exactAmount(
      transaction.prepared.chainData.feeRateAtomicPerVbyte,
      'Prepared fee rate'
    )
    const selectedTotal = exactAmount(
      transaction.prepared.chainData.selectedTotalAtomic,
      'Prepared selected total'
    )
    const change = exactAmount(
      transaction.prepared.chainData.changeAtomic,
      'Prepared change',
      true
    )
    const preparedAmount = exactAmount(
      transaction.prepared.intent.amountAtomic,
      'Prepared amount'
    )
    const preparedFee = transaction.prepared.intent.fee
    const actualVbytes = transactionVirtualSizeFromBytes(
      transaction.signed.encoded
    )
    const recipient = decodeUtxoAddress(
      this.#definition,
      network,
      transaction.prepared.intent.to
    )
    const memoHex = transaction.prepared.chainData.memoHex
    const memo = memoHex
      ? Buffer.from(memoHex, 'hex').toString('utf8')
      : undefined
    const expectedMemoOutput = protocolMemoOutput(memo)
    const expectedOutputCount =
      1 + (change === 0n ? 0 : 1) + (expectedMemoOutput ? 1 : 0)
    const expectedSequence = transaction.prepared.chainData.rbf
      ? RBF_SEQUENCE
      : FINAL_SEQUENCE
    const expectedTokenSafety = this.#definition.cashTokens
      ? 'cash-tokens-excluded-fail-closed'
      : 'not-applicable'
    if (
      accounting.chainId !== this.#definition.chainId ||
      accounting.networkId !== transaction.prepared.networkId ||
      transaction.prepared.signing.engine !== 'chain-native' ||
      transaction.prepared.signing.format !==
        'arx-utxo-signing-request-v1' ||
      transaction.prepared.signing.signedFormat !==
        `raw-${this.#definition.chainId}-transaction-v1` ||
      !Number.isSafeInteger(
        transaction.prepared.chainData.selectedInputCount
      ) ||
      transaction.prepared.chainData.selectedInputCount < 1 ||
      transaction.prepared.chainData.selectedInputCount >
        this.#definition.maxInputs ||
      accounting.inputCount !==
        transaction.prepared.chainData.selectedInputCount ||
      accounting.outputCount !== expectedOutputCount ||
      accounting.sequences.some(
        (sequence) => sequence !== expectedSequence
      ) ||
      accounting.outputScriptPubKeyHexes[0] !==
        Buffer.from(recipient.scriptPubKey).toString('hex') ||
      (expectedMemoOutput !== undefined &&
        (accounting.outputScriptPubKeyHexes.at(-1) !==
          Buffer.from(expectedMemoOutput.scriptPubKey).toString('hex') ||
          accounting.outputValues.at(-1) !== 0n)) ||
      (expectedMemoOutput === undefined &&
        transaction.prepared.intent.memo !== undefined) ||
      (expectedMemoOutput !== undefined &&
        transaction.prepared.intent.memo !== memo) ||
      recipient.normalizedAddress !== transaction.prepared.intent.to ||
      accounting.inputTotal !== selectedTotal ||
      accounting.recipientAmount !== preparedAmount ||
      accounting.change !== change ||
      !preparedFee ||
      preparedFee.assetId !== this.#definition.assetId ||
      preparedFee.maximum !== false ||
      exactAmount(preparedFee.amountAtomic, 'Prepared fee') !==
        accounting.fee ||
      transaction.prepared.intent.assetId !== this.#definition.assetId ||
      feeRate < this.#definition.minimumFeeRateAtomicPerVbyte ||
      feeRate > this.#definition.maximumFeeRateAtomicPerVbyte ||
      !Number.isSafeInteger(transaction.prepared.chainData.estimatedVbytes) ||
      transaction.prepared.chainData.estimatedVbytes < 1 ||
      actualVbytes > transaction.prepared.chainData.estimatedVbytes ||
      accounting.fee < BigInt(actualVbytes) * feeRate ||
      typeof transaction.prepared.chainData.rbf !== 'boolean' ||
      (transaction.prepared.chainData.rbf &&
        !this.#definition.supportsRbf) ||
      typeof transaction.prepared.chainData.sendMax !== 'boolean' ||
      transaction.prepared.chainData.tokenSafety !== expectedTokenSafety ||
      (transaction.prepared.operation === 'sweep' &&
        transaction.prepared.chainData.sendMax !== true) ||
      (transaction.prepared.chainData.sendMax === true && change !== 0n)
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Prepared UTXO accounting does not match the signed transaction'
      )
    }
    if (
      transaction.signed.transactionId !== undefined &&
      transaction.signed.transactionId.toLowerCase() !== expectedTxid
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Signer-reported txid does not match the signed transaction bytes'
      )
    }
    const source = preparedDataSource(transaction.prepared.chainData)
    let returned: unknown
    try {
      returned = await withVerifiedUtxoClient({
        context: this.#context,
        network,
        source,
        operationEndpointClass: 'broadcast',
        operation: async (client) =>
          await client.request<unknown>('blockchain.transaction.broadcast', [
            Buffer.from(transaction.signed.encoded).toString('hex')
          ])
      })
    } catch (error) {
      if (error instanceof ElectrumRpcError) {
        const rejection = this.#definition.relayRejection(error.message)
        throw new ChainAdapterError(rejection.code, rejection.message, {
          chainId: this.#definition.chainId,
          networkId: transaction.prepared.networkId,
          operation: 'broadcastPrepared',
          diagnostic: error.message
        })
      }
      throw normalizeChainError(error, {
        code: 'network_unavailable',
        message: 'Transaction broadcast failed through the proxy transport',
        chainId: this.#definition.chainId,
        networkId: transaction.prepared.networkId,
        operation: 'broadcastPrepared'
      })
    }
    if (
      typeof returned !== 'string' ||
      !/^[0-9a-f]{64}$/iu.test(returned) ||
      returned.toLowerCase() !== expectedTxid
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum returned a txid that does not match the signed bytes'
      )
    }
    return {
      transactionId: expectedTxid,
      acceptedAt: new Date(this.#context.now()).toISOString(),
      endpointClass: 'broadcast'
    }
  }
}

function validateDefinition(definition: UtxoChainDefinition): void {
  const fixedDust = definition.fixedDustPolicy
  if (
    !/^[a-z0-9][a-z0-9-]*$/u.test(definition.chainId) ||
    !definition.displayName ||
    !definition.assetId ||
    !definition.symbol ||
    Object.keys(definition.networks).length === 0 ||
    Object.values(definition.networks).some(
      (network) => typeof network.broadcastEnabled !== 'boolean'
    ) ||
    definition.minimumFeeRateAtomicPerVbyte < 1n ||
    definition.defaultFeeRateAtomicPerVbyte <
      definition.minimumFeeRateAtomicPerVbyte ||
    definition.maximumFeeRateAtomicPerVbyte <
      definition.defaultFeeRateAtomicPerVbyte ||
    definition.minimumDustAtomic < 0n ||
    definition.dustRelayFeeAtomicPerKvb < 0n ||
    (definition.dustFeeMultiplier !== undefined &&
      definition.dustFeeMultiplier < 1n) ||
    definition.sighashType > 0xff ||
    (definition.sighashType & 0x03) < 1 ||
    (definition.sighashType & 0x03) > 3 ||
    (definition.sighashType & ~(0x03 | 0x40 | 0x80)) !== 0 ||
    ((definition.sighashType & 0x40) !== 0) !==
      (definition.sighashMode === 'forkid') ||
    (fixedDust !== undefined &&
      (fixedDust.hardThresholdAtomic < 0n ||
        fixedDust.softThresholdAtomic < fixedDust.hardThresholdAtomic ||
        fixedDust.softOutputFeeAtomic < 0n)) ||
    !Number.isSafeInteger(definition.maxInputs) ||
    definition.maxInputs < 1
  ) {
    throw new ChainAdapterError('invalid_request', 'UTXO chain definition is invalid')
  }
  validateInputWeights(definition.inputWeights)
}

export function createUtxoChainModule(
  definition: UtxoChainDefinition
): ChainModule<UtxoAdapterTypeMap> {
  validateDefinition(definition)
  const descriptor: ChainDescriptor = {
    chainId: definition.chainId,
    displayName: definition.displayName,
    networkIds: Object.freeze(Object.keys(definition.networks).sort()),
    capabilities: CAPABILITIES
  }
  return Object.freeze({
    descriptor,
    create(context: ChainAdapterContext): ChainAdapter<UtxoAdapterTypeMap> {
      return new UtxoChainAdapter(definition, descriptor, context)
    }
  })
}
