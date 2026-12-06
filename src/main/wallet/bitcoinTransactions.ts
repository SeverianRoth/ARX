import { createHash } from 'node:crypto'

import {
  address,
  crypto,
  initEccLib,
  networks,
  payments,
  Psbt,
  Transaction,
  type Network as BitcoinNetwork
} from 'bitcoinjs-lib'
import { ECPairFactory, type ECPairInterface } from 'ecpair'
import * as ecc from 'tiny-secp256k1'

import {
  BTC_ADDRESS_TYPE_NETWORK_IDS,
  type BtcPublicAccount,
  type BtcAddressType,
  type WalletNetworkId
} from '../../shared/wallet'
import type {
  AddressValidation,
  BalanceSnapshot,
  BroadcastResult,
  ChainAdapter,
  ChainAdapterContext,
  ChainHistoryRequest,
  ChainPublicAccount,
  ChainSendRequest,
  ChainSweepRequest,
  HistorySnapshot,
  JsonObject,
  ReceiveAddress,
  SigningKeyReference
} from '../chains/foundation/adapter'
import { BITCOIN_CHAIN_DESCRIPTOR } from '../chains/bitcoin/descriptor'
import { ChainAdapterError } from '../chains/foundation/errors'
import {
  createPreparedTransaction,
  type PreparedTransaction,
  type SignedTransaction,
  type VerifiedPreparedTransaction
} from '../chains/foundation/preparedTransaction'
import type { NetworkTransport } from '../network/transport'
import { parseNonnegativeDecimalUnits } from './amounts'
import {
  deriveBtcAddressFromXpub,
  deriveBtcPrivateNode,
  deriveBtcPublicKeyFromXpub,
  wipeBtcPrivateNode
} from './derivation'
import { addressToElectrumScriptHash, ElectrumClient } from './electrum'
import {
  legacyNetworkTransport,
  type ExistingWalletChainAccount,
  type PreviewPresentation
} from './chainAdapterSupport'
import { getBtcSnapshot } from './portfolio'

initEccLib(ecc)
const ECPair = ECPairFactory(ecc)

const BITCOIN_PREVIEW_TTL_MS = 5 * 60_000
const BTC_DECIMALS = 8
const GAP_LIMIT = 20
const MAX_DERIVATION_INDEX = 1_000
const DUST_LIMIT = 546n
const MEMPOOL_API = 'https://mempool.space/api'
const FETCH_TIMEOUT_MS = 15_000

export const BITCOIN_PREVIEW_PRESENTATION: PreviewPresentation = {
  assetDecimals: BTC_DECIMALS,
  feeDecimals: BTC_DECIMALS,
  feeSymbol: 'BTC'
}

interface ElectrumHistoryItem {
  tx_hash: string
  height: number
}

interface ElectrumUtxo {
  tx_hash: string
  tx_pos: number
  value: number
  height: number
}

interface BitcoinRpcClient {
  requestBatch<T>(calls: readonly { method: string; params?: readonly unknown[] }[]): Promise<T[]>
}

interface OwnedUtxo {
  txid: string
  vout: number
  value: bigint
  address: string
  addressType: BtcAddressType
  change: 0 | 1
  index: number
  publicKey: Uint8Array
}

export interface LegacyBitcoinPrevoutClaim {
  txid: string
  vout: number
  value: bigint
  address: string
}

interface ScanResult {
  utxos: OwnedUtxo[]
  firstUnusedAddress: string
}

interface BitcoinAccountMetadata extends JsonObject {
  accountIndex: number
  addressType: BtcAddressType
  accountPath: string
  xpub: string
  receiveIndex: number
}

interface BitcoinChainAccount extends ExistingWalletChainAccount {
  chainId: 'bitcoin'
  metadata: BitcoinAccountMetadata
}

interface BitcoinSendRequest extends ChainSendRequest<BitcoinChainAccount> {
  signingKey: SigningKeyReference
}

function bitcoinAccount(account: ChainPublicAccount): BitcoinChainAccount {
  const metadata = account.metadata as Partial<BitcoinAccountMetadata> | undefined
  if (
    account.chainId !== 'bitcoin' ||
    !metadata ||
    !BTC_ADDRESS_TYPE_NETWORK_IDS[metadata.addressType as BtcAddressType] ||
    typeof metadata.xpub !== 'string' ||
    typeof metadata.accountPath !== 'string' ||
    !Number.isSafeInteger(metadata.accountIndex) ||
    !Number.isSafeInteger(metadata.receiveIndex)
  ) {
    throw new ChainAdapterError('invalid_request', 'Bitcoin account metadata is incomplete', {
      chainId: 'bitcoin',
      networkId: account.networkId
    })
  }
  return account as BitcoinChainAccount
}

interface SelectedCoins {
  inputs: OwnedUtxo[]
  fee: bigint
  change: bigint
}

interface FeeEstimates {
  fastestFee?: number
  halfHourFee?: number
  hourFee?: number
  economyFee?: number
  minimumFee?: number
}

const NETWORK_TO_TYPE = Object.fromEntries(
  Object.entries(BTC_ADDRESS_TYPE_NETWORK_IDS).map(([type, networkId]) => [
    networkId,
    type
  ])
) as Partial<Record<WalletNetworkId, BtcAddressType>>

interface BitcoinRuntime {
  network: BitcoinNetwork
  coinType: 0
  mempoolApi: string
}

function bitcoinRuntime(networkId: string): BitcoinRuntime {
  if (!(Object.values(BTC_ADDRESS_TYPE_NETWORK_IDS) as string[]).includes(networkId)) {
    throw new ChainAdapterError(
      'chain_mismatch',
      `${networkId} is not a configured Bitcoin network`
    )
  }
  return {
    network: networks.bitcoin,
    coinType: 0,
    mempoolApi: MEMPOOL_API
  }
}

async function bitcoinClient(
  context: ChainAdapterContext,
  networkId: string,
  endpointClass: 'node' | 'broadcast' = 'node'
): Promise<BitcoinRpcClient> {
  bitcoinRuntime(networkId)
  return new ElectrumClient(
    legacyNetworkTransport(context.transport, endpointClass)
  )
}

function toXOnly(publicKey: Uint8Array): Buffer {
  return Buffer.from(publicKey.length === 32 ? publicKey : publicKey.slice(1, 33))
}

export function getBitcoinAddressForPublicKey(
  publicKey: Uint8Array,
  addressType: BtcAddressType,
  network: BitcoinNetwork = networks.bitcoin
): string {
  const pubkey = Buffer.from(publicKey)
  let payment: ReturnType<typeof payments.p2pkh>
  if (addressType === 'taproot') {
    payment = payments.p2tr({
      internalPubkey: toXOnly(pubkey),
      network
    })
  } else if (addressType === 'nativeSegwit') {
    payment = payments.p2wpkh({ pubkey, network })
  } else if (addressType === 'nestedSegwit') {
    payment = payments.p2sh({
      redeem: payments.p2wpkh({ pubkey, network }),
      network
    })
  } else {
    payment = payments.p2pkh({ pubkey, network })
  }
  if (!payment.address) throw new Error(`Unable to derive ${addressType} address`)
  return payment.address
}

function getAddressType(networkId: WalletNetworkId): BtcAddressType {
  const addressType = NETWORK_TO_TYPE[networkId]
  if (!addressType) throw new Error(`${networkId} is not a Bitcoin address format`)
  return addressType
}

async function fetchJson<T>(transport: NetworkTransport, url: string): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const response = await transport.fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    })
    if (!response.ok) throw new Error(`Fee service returned HTTP ${response.status}`)
    return (await response.json()) as T
  } finally {
    clearTimeout(timer)
  }
}

async function getFeeRate(transport: NetworkTransport, mempoolApi = MEMPOOL_API): Promise<number> {
  const estimates = await fetchJson<FeeEstimates>(transport, `${mempoolApi}/v1/fees/recommended`)
  const candidate = estimates.halfHourFee ?? estimates.hourFee ?? estimates.fastestFee
  if (typeof candidate !== 'number' || !Number.isFinite(candidate)) {
    throw new Error('Bitcoin fee service returned an invalid fee rate')
  }
  return Math.max(1, Math.min(500, Math.ceil(candidate)))
}

async function scanHdBranch(
  client: BitcoinRpcClient,
  account: BitcoinChainAccount,
  addressType: BtcAddressType,
  change: 0 | 1,
  network: BitcoinNetwork
): Promise<ScanResult> {
  const publicAccount = {
    addressType,
    xpub: account.metadata.xpub
  }
  const utxos: OwnedUtxo[] = []
  let firstUnusedAddress = deriveBtcAddressFromXpub(publicAccount, change, 0, network)
  let hasFirstUnusedAddress = false

  for (let start = 0; start < MAX_DERIVATION_INDEX; start += GAP_LIMIT) {
    const page = Array.from({ length: GAP_LIMIT }, (_, offset) => {
      const index = start + offset
      const bitcoinAddress = deriveBtcAddressFromXpub(publicAccount, change, index, network)
      return {
        address: bitcoinAddress,
        index,
        scriptHash: addressToElectrumScriptHash(bitcoinAddress, network)
      }
    })
    const histories = await client.requestBatch<unknown>(
      page.map((item) => ({
        method: 'blockchain.scripthash.get_history',
        params: [item.scriptHash]
      }))
    )
    const usedItems = page.filter(
      (_item, offset) => Array.isArray(histories[offset]) && histories[offset].length > 0
    )
    const unspentResults = usedItems.length
      ? await client.requestBatch<unknown>(
          usedItems.map((item) => ({
            method: 'blockchain.scripthash.listunspent',
            params: [item.scriptHash]
          }))
        )
      : []
    const unspentByScriptHash = new Map(
      usedItems.map((item, offset) => [item.scriptHash, unspentResults[offset] as ElectrumUtxo[]])
    )
    const pageUsed = usedItems.length > 0
    page.forEach((item, offset) => {
      const history = histories[offset] as ElectrumHistoryItem[]
      const addressUtxos = unspentByScriptHash.get(item.scriptHash) ?? []
      const used = Array.isArray(history) && history.length > 0
      if (!used && !hasFirstUnusedAddress) {
        firstUnusedAddress = item.address
        hasFirstUnusedAddress = true
      }
      if (Array.isArray(addressUtxos)) {
        for (const utxo of addressUtxos) {
          utxos.push({
            txid: utxo.tx_hash,
            vout: utxo.tx_pos,
            value: BigInt(utxo.value),
            address: item.address,
            addressType,
            change,
            index: item.index,
            publicKey: deriveBtcPublicKeyFromXpub(publicAccount, change, item.index, network)
          })
        }
      }
    })

    if (!pageUsed) break
  }

  return { utxos, firstUnusedAddress }
}

function inputVbytes(addressType: BtcAddressType): number {
  if (addressType === 'taproot') return 58
  if (addressType === 'nativeSegwit') return 68
  if (addressType === 'nestedSegwit') return 91
  return 148
}

function outputVbytes(bitcoinAddress: string, network: BitcoinNetwork = networks.bitcoin): number {
  const script = address.toOutputScript(bitcoinAddress, network)
  return 8 + 1 + script.length
}

function estimateFee(
  inputs: OwnedUtxo[],
  outputAddresses: string[],
  feeRate: number,
  network: BitcoinNetwork = networks.bitcoin
): bigint {
  const vbytes =
    11 +
    inputs.reduce((total, input) => total + inputVbytes(input.addressType), 0) +
    outputAddresses.reduce(
      (total, outputAddress) => total + outputVbytes(outputAddress, network),
      0
    )
  return BigInt(Math.ceil(vbytes * feeRate))
}

export function selectBitcoinCoins(
  available: OwnedUtxo[],
  amount: bigint,
  recipient: string,
  changeAddress: string,
  feeRate: number,
  network: BitcoinNetwork = networks.bitcoin
): SelectedCoins {
  if (amount < DUST_LIMIT) {
    throw new Error('Bitcoin recipient amount is below the dust threshold')
  }
  const sorted = [...available].sort((first, second) =>
    first.value === second.value ? 0 : first.value > second.value ? -1 : 1
  )
  const selected: OwnedUtxo[] = []
  let total = 0n

  for (const utxo of sorted) {
    selected.push(utxo)
    total += utxo.value
    const withChangeFee = estimateFee(selected, [recipient, changeAddress], feeRate, network)
    if (total >= amount + withChangeFee) {
      const change = total - amount - withChangeFee
      if (change >= DUST_LIMIT) {
        return {
          inputs: selected,
          fee: withChangeFee,
          change
        }
      }
    }

    const noChangeFee = estimateFee(selected, [recipient], feeRate, network)
    if (total >= amount + noChangeFee) {
      return {
        inputs: selected,
        fee: total - amount,
        change: 0n
      }
    }
  }

  throw new Error('Insufficient spendable Bitcoin balance after the network fee')
}

async function getLegacyTransactions(
  client: BitcoinRpcClient,
  inputs: OwnedUtxo[],
  network: BitcoinNetwork
): Promise<Map<string, Buffer>> {
  const txids = [
    ...new Set(inputs.filter((input) => input.addressType === 'legacy').map((input) => input.txid))
  ]
  const hexes = await client.requestBatch<string>(
    txids.map((txid) => ({
      method: 'blockchain.transaction.get',
      params: [txid, false]
    }))
  )
  const transactions = new Map(txids.map((txid, index) => [txid, Buffer.from(hexes[index], 'hex')]))
  for (const input of inputs) {
    if (input.addressType !== 'legacy') continue
    const raw = transactions.get(input.txid)
    if (!raw) {
      throw new ChainAdapterError(
        'verification_failed',
        'Legacy Bitcoin previous transaction is missing'
      )
    }
    verifyLegacyBitcoinPrevout(input, raw, network)
  }
  return transactions
}

export function verifyLegacyBitcoinPrevout(
  claim: LegacyBitcoinPrevoutClaim,
  raw: Uint8Array,
  network: BitcoinNetwork = networks.bitcoin
): void {
  try {
    const transaction = Transaction.fromBuffer(Buffer.from(raw))
    const previousOutput = transaction.outs[claim.vout]
    const expectedScript = address.toOutputScript(claim.address, network)
    if (
      transaction.getId().toLowerCase() !== claim.txid.toLowerCase() ||
      !previousOutput ||
      previousOutput.value !== claim.value ||
      !Buffer.from(previousOutput.script).equals(expectedScript) ||
      !Buffer.from(transaction.toBuffer()).equals(Buffer.from(raw))
    ) {
      throw new Error('Previous output does not match the Electrum UTXO claim')
    }
  } catch (error) {
    if (error instanceof ChainAdapterError) throw error
    throw new ChainAdapterError(
      'verification_failed',
      'Legacy Bitcoin UTXO does not match its txid-committed previous output',
      { chainId: 'bitcoin', cause: error }
    )
  }
}

function tweakTaprootSigner(signer: ECPairInterface, network: BitcoinNetwork): ECPairInterface {
  if (!signer.privateKey) throw new Error('Taproot signing requires a private key')
  let privateKey = Buffer.from(signer.privateKey)
  if (signer.publicKey[0] === 3) {
    const negatedPrivateKey = Buffer.from(ecc.privateNegate(privateKey))
    privateKey.fill(0)
    privateKey = negatedPrivateKey
  }
  const tweak = crypto.taggedHash('TapTweak', toXOnly(signer.publicKey))
  const tweaked = ecc.privateAdd(privateKey, tweak)
  privateKey.fill(0)
  if (!tweaked) throw new Error('Unable to tweak the Taproot private key')
  const result = ECPair.fromPrivateKey(Buffer.from(tweaked), {
    network
  })
  tweaked.fill(0)
  return result
}

async function buildPsbt(
  inputs: OwnedUtxo[],
  outputs: Array<
    | { address: string; value: bigint }
    | { script: Uint8Array; value: bigint }
  >,
  client: BitcoinRpcClient,
  network: BitcoinNetwork
): Promise<Psbt> {
  const legacyTransactions = await getLegacyTransactions(client, inputs, network)
  const psbt = new Psbt({
    network,
    maximumFeeRate: 1_000
  })

  inputs.forEach((input) => {
    const publicKey = Buffer.from(input.publicKey)
    const outputScript = address.toOutputScript(input.address, network)
    if (input.addressType === 'legacy') {
      const nonWitnessUtxo = legacyTransactions.get(input.txid)
      if (!nonWitnessUtxo) throw new Error('Missing legacy Bitcoin transaction')
      psbt.addInput({
        hash: input.txid,
        index: input.vout,
        nonWitnessUtxo
      })
      return
    }

    const inputData: Parameters<Psbt['addInput']>[0] = {
      hash: input.txid,
      index: input.vout,
      witnessUtxo: {
        script: outputScript,
        value: input.value
      }
    }
    if (input.addressType === 'taproot') {
      inputData.tapInternalKey = toXOnly(publicKey)
    } else if (input.addressType === 'nestedSegwit') {
      const redeem = payments.p2wpkh({
        pubkey: publicKey,
        network
      }).output
      if (!redeem) throw new Error('Unable to build nested SegWit redeem script')
      inputData.redeemScript = redeem
    }
    psbt.addInput(inputData)
  })

  for (const output of outputs) psbt.addOutput(output)
  return psbt
}

async function getSingleKeyUtxos(
  derived: Array<{
    address: string
    addressType: BtcAddressType
    publicKey: Uint8Array
  }>,
  client: BitcoinRpcClient
): Promise<{ addresses: string[]; utxos: OwnedUtxo[] }> {
  const results = await client.requestBatch<ElectrumUtxo[]>(
    derived.map((item) => ({
      method: 'blockchain.scripthash.listunspent',
      params: [addressToElectrumScriptHash(item.address)]
    }))
  )
  return {
    addresses: derived.map((item) => item.address),
    utxos: derived.flatMap((item, index) =>
      (results[index] ?? []).map((utxo) => ({
        txid: utxo.tx_hash,
        vout: utxo.tx_pos,
        value: BigInt(utxo.value),
        address: item.address,
        addressType: item.addressType,
        change: 0 as const,
        index: 0,
        publicKey: Uint8Array.from(item.publicKey)
      }))
    )
  }
}

interface BitcoinInputKey extends JsonObject {
  addressType: BtcAddressType
  change: 0 | 1
  index: number
}

function inputKeyData(inputs: OwnedUtxo[]): BitcoinInputKey[] {
  return inputs.map((input) => ({
    addressType: input.addressType,
    change: input.change,
    index: input.index
  }))
}

function createBitcoinPrepared(
  context: ChainAdapterContext,
  request: {
    networkId: string
    operation: 'send' | 'sweep'
    from: string
    to: string
    amount: bigint
    fee: bigint
    warnings: string[]
    signingKey: SigningKeyReference
    psbt: Psbt
    inputs: OwnedUtxo[]
  }
): PreparedTransaction {
  const createdAtMs = context.now()
  return createPreparedTransaction({
    chainId: 'bitcoin',
    networkId: request.networkId,
    operation: request.operation,
    createdAtMs,
    expiresAtMs: createdAtMs + BITCOIN_PREVIEW_TTL_MS,
    intent: {
      from: request.from,
      to: request.to,
      assetId: 'btc',
      amountAtomic: request.amount.toString(),
      fee: {
        assetId: 'btc',
        amountAtomic: request.fee.toString(),
        maximum: false
      },
      warnings: request.warnings
    },
    signing: {
      engine: 'chain-native',
      format: 'bitcoin.psbt-v0',
      signedFormat: 'bitcoin.raw-transaction',
      key: request.signingKey,
      payload: request.psbt.toBuffer()
    },
    chainData: {
      inputKeys: inputKeyData(request.inputs),
      presentation: {
        assetDecimals: BITCOIN_PREVIEW_PRESENTATION.assetDecimals,
        feeDecimals: BITCOIN_PREVIEW_PRESENTATION.feeDecimals,
        feeSymbol: BITCOIN_PREVIEW_PRESENTATION.feeSymbol
      }
    }
  })
}

async function prepareBitcoinSend(
  context: ChainAdapterContext,
  request: BitcoinSendRequest
): Promise<PreparedTransaction> {
  const account = bitcoinAccount(request.account)
  if (account.networkId !== request.networkId) {
    throw new ChainAdapterError('chain_mismatch', 'Bitcoin account network mismatch')
  }
  const addressType = getAddressType(request.networkId as WalletNetworkId)
  const runtime = bitcoinRuntime(request.networkId)
  if (account.metadata.addressType !== addressType) {
    throw new ChainAdapterError('chain_mismatch', 'Bitcoin address mode mismatch')
  }
  try {
    address.toOutputScript(request.to.trim(), runtime.network)
  } catch {
    throw new ChainAdapterError(
      'invalid_address',
      'Invalid Bitcoin mainnet recipient address'
    )
  }
  const amount = BigInt(request.amountAtomic)
  if (amount <= 0n) {
    throw new ChainAdapterError('invalid_amount', 'Bitcoin amount must be positive')
  }
  if (amount < DUST_LIMIT) {
    throw new ChainAdapterError(
      'invalid_amount',
      'Bitcoin recipient amount is below the dust threshold'
    )
  }
  const transport = legacyNetworkTransport(context.transport, 'node')
  const client = await bitcoinClient(context, request.networkId)
  const [[receiving, change], feeRate] = await Promise.all([
    (async () => {
      const receiveBranch = await scanHdBranch(client, account, addressType, 0, runtime.network)
      const changeBranch = await scanHdBranch(client, account, addressType, 1, runtime.network)
      return [receiveBranch, changeBranch] as const
    })(),
    getFeeRate(transport, runtime.mempoolApi)
  ])
  let selected: SelectedCoins
  try {
    selected = selectBitcoinCoins(
      [...receiving.utxos, ...change.utxos],
      amount,
      request.to.trim(),
      change.firstUnusedAddress,
      feeRate,
      runtime.network
    )
  } catch (error) {
    throw new ChainAdapterError(
      'insufficient_balance',
      'Insufficient spendable Bitcoin balance after the network fee',
      { cause: error }
    )
  }
  const outputs = [{ address: request.to.trim(), value: amount }]
  if (selected.change > 0n) {
    outputs.push({
      address: change.firstUnusedAddress,
      value: selected.change
    })
  }
  const psbt = await buildPsbt(selected.inputs, outputs, client, runtime.network)
  return createBitcoinPrepared(context, {
    networkId: request.networkId,
    operation: 'send',
    from: account.address,
    to: request.to.trim(),
    amount,
    fee: selected.fee,
    warnings: [
      `Fee rate: ${feeRate} sat/vB. Coin selection uses largest inputs first.`,
      selected.change === 0n
        ? 'No change output is created; sub-dust remainder is added to the miner fee.'
        : `Change returns to the next unused ${addressType} change address.`
    ],
    signingKey: request.signingKey,
    psbt,
    inputs: selected.inputs
  })
}

async function prepareBitcoinSweep(
  context: ChainAdapterContext,
  request: ChainSweepRequest<BitcoinChainAccount>
): Promise<PreparedTransaction> {
  const destination = bitcoinAccount(request.destinationAccount)
  if (destination.networkId !== request.networkId) {
    throw new ChainAdapterError('chain_mismatch', 'Bitcoin account network mismatch')
  }
  getAddressType(request.networkId as WalletNetworkId)
  const derived = await Promise.allSettled(
    (['taproot', 'nativeSegwit', 'nestedSegwit', 'legacy'] as const).map(async (addressType) => {
      const result = await context.deriver.derivePublicAccount({
        chainId: 'bitcoin',
        networkId: request.networkId,
        engine: 'chain-native',
        key: request.sourceKey,
        derivationPath: `imported/bitcoin/${addressType}`,
        options: { addressType }
      })
      if (!result.publicKey) {
        throw new ChainAdapterError(
          'verification_failed',
          'Imported Bitcoin key did not return a public key'
        )
      }
      return {
        address: result.address,
        addressType,
        publicKey: result.publicKey
      }
    })
  )
  const sourceAccounts = derived.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : []
  )
  if (sourceAccounts.length === 0) {
    throw new ChainAdapterError(
      'invalid_request',
      'The imported Bitcoin key has no supported address mode'
    )
  }
  const transport = legacyNetworkTransport(context.transport, 'node')
  const client = await bitcoinClient(context, request.networkId)
  const [{ addresses: sourceAddresses, utxos }, feeRate] = await Promise.all([
    getSingleKeyUtxos(sourceAccounts, client),
    getFeeRate(transport)
  ])
  if (utxos.length === 0) {
    throw new ChainAdapterError('insufficient_balance', 'No spendable Bitcoin found for this key')
  }
  const total = utxos.reduce((sum, utxo) => sum + utxo.value, 0n)
  const fee = estimateFee(utxos, [destination.address], feeRate, networks.bitcoin)
  const amount = total - fee
  if (amount <= DUST_LIMIT) {
    throw new ChainAdapterError(
      'insufficient_balance',
      'Bitcoin balance is below the fee and dust threshold'
    )
  }
  const psbt = await buildPsbt(
    utxos,
    [{ address: destination.address, value: amount }],
    client,
    networks.bitcoin
  )
  return createBitcoinPrepared(context, {
    networkId: request.networkId,
    operation: 'sweep',
    from: sourceAddresses.join(', '),
    to: destination.address,
    amount,
    fee,
    warnings: [
      `All supported address encodings for this WIF were scanned; ${utxos.length} UTXO${utxos.length === 1 ? '' : 's'} will be spent.`,
      `Fee rate: ${feeRate} sat/vB. The imported WIF is held in memory only until this preview is confirmed, cancelled, or expires.`
    ],
    signingKey: request.sourceKey,
    psbt,
    inputs: utxos
  })
}

export type BitcoinInputSignerResolver = (input: BitcoinInputKey) => ECPairInterface

function readBitcoinInputKeys(transaction: PreparedTransaction): BitcoinInputKey[] {
  const value = transaction.chainData.inputKeys
  if (!Array.isArray(value)) {
    throw new ChainAdapterError('verification_failed', 'Bitcoin input map is missing')
  }
  return value.map((item) => {
    if (
      typeof item !== 'object' ||
      item === null ||
      !('addressType' in item) ||
      !('change' in item) ||
      !('index' in item) ||
      !['taproot', 'nativeSegwit', 'nestedSegwit', 'legacy'].includes(String(item.addressType)) ||
      (item.change !== 0 && item.change !== 1) ||
      !Number.isSafeInteger(item.index) ||
      Number(item.index) < 0
    ) {
      throw new ChainAdapterError('verification_failed', 'Bitcoin input map is malformed')
    }
    return {
      addressType: item.addressType as BtcAddressType,
      change: item.change,
      index: Number(item.index)
    }
  })
}

export function signBitcoinPreparedTransaction(
  transaction: PreparedTransaction,
  resolveKey: BitcoinInputSignerResolver
): SignedTransaction {
  if (transaction.chainId !== 'bitcoin' || transaction.signing.format !== 'bitcoin.psbt-v0') {
    throw new ChainAdapterError('chain_mismatch', 'Expected a Bitcoin PSBT')
  }
  const network = networks.bitcoin
  const psbt = Psbt.fromBuffer(Buffer.from(transaction.signing.payload), {
    network,
    maximumFeeRate: 1_000
  })
  if (!Buffer.from(psbt.toBuffer()).equals(Buffer.from(transaction.signing.payload))) {
    throw new ChainAdapterError('verification_failed', 'Bitcoin PSBT did not round-trip exactly')
  }
  const inputKeys = readBitcoinInputKeys(transaction)
  if (inputKeys.length !== psbt.inputCount) {
    throw new ChainAdapterError(
      'verification_failed',
      'Bitcoin PSBT input map does not match the prepared bytes'
    )
  }
  inputKeys.forEach((input, index) => {
    const key = resolveKey(input)
    try {
      if (input.addressType === 'taproot') {
        const tweaked = tweakTaprootSigner(key, network)
        try {
          psbt.signTaprootInput(index, tweaked)
        } finally {
          tweaked.privateKey?.fill(0)
        }
      } else {
        psbt.signInput(index, key)
      }
    } finally {
      key.privateKey?.fill(0)
    }
  })
  const valid = psbt.validateSignaturesOfAllInputs((publicKey, hash, signature) =>
    publicKey.length === 32
      ? Boolean(ecc.verifySchnorr(hash, publicKey, signature))
      : ecc.verify(hash, publicKey, signature)
  )
  if (!valid) {
    throw new ChainAdapterError('signing_failed', 'Bitcoin signature validation failed')
  }
  psbt.finalizeAllInputs()
  const signed = psbt.extractTransaction()
  return {
    chainId: transaction.chainId,
    networkId: transaction.networkId,
    preparedCommitment: transaction.commitment,
    signingPayloadHash: transaction.signing.payloadHash,
    format: transaction.signing.signedFormat,
    encoded: Uint8Array.from(signed.toBuffer()),
    transactionId: signed.getId()
  }
}

async function broadcastBitcoin(
  context: ChainAdapterContext,
  verified: VerifiedPreparedTransaction
): Promise<BroadcastResult> {
  const raw = Buffer.from(verified.signed.encoded)
  const transaction = Transaction.fromBuffer(raw)
  if (!Buffer.from(transaction.toBuffer()).equals(raw)) {
    throw new ChainAdapterError(
      'verification_failed',
      'Signed Bitcoin transaction did not round-trip exactly'
    )
  }
  const expectedTxid = transaction.getId()
  if (verified.signed.transactionId?.toLowerCase() !== expectedTxid) {
    throw new ChainAdapterError(
      'verification_failed',
      'Signed Bitcoin transaction ID does not match its bytes'
    )
  }
  const client = await bitcoinClient(context, verified.prepared.networkId, 'broadcast')
  try {
    const [txid] = await client.requestBatch<string>([
      {
        method: 'blockchain.transaction.broadcast',
        params: [transaction.toHex()]
      }
    ])
    if (txid.toLowerCase() !== expectedTxid) {
      throw new ChainAdapterError(
        'verification_failed',
        'Electrum returned an unexpected Bitcoin transaction ID'
      )
    }
  } catch (broadcastError) {
    try {
      const [existing] = await client.requestBatch<string>([
        {
          method: 'blockchain.transaction.get',
          params: [expectedTxid, false]
        }
      ])
      if (Transaction.fromHex(existing).getId() !== expectedTxid) {
        throw broadcastError
      }
    } catch {
      throw new ChainAdapterError(
        'broadcast_rejected',
        'Bitcoin node rejected the prepared transaction',
        {
          chainId: 'bitcoin',
          networkId: verified.prepared.networkId,
          cause: broadcastError
        }
      )
    }
  }
  return {
    transactionId: expectedTxid,
    acceptedAt: new Date(context.now()).toISOString(),
    endpointClass: 'broadcast'
  }
}

function snapshotHistory(
  request: ChainHistoryRequest<BitcoinChainAccount>,
  snapshot: Awaited<ReturnType<typeof getBtcSnapshot>>
): HistorySnapshot {
  return {
    chainId: 'bitcoin',
    networkId: request.networkId,
    accountId: request.account.accountId,
    observedAt: snapshot.updatedAt,
    items: snapshot.activity.map((item) => ({
      id: item.id,
      transactionId: item.txid,
      status: item.status,
      direction: item.direction,
      assetId: 'btc',
      amountAtomic: toBitcoinActivityAmountAtomic(item.amount),
      counterparty: item.counterparty,
      timestamp: item.timestamp
    })),
    complete: snapshot.activityComplete
  }
}

export function toBitcoinActivityAmountAtomic(amount: string): string {
  return parseNonnegativeDecimalUnits(amount, BTC_DECIMALS).toString()
}

export interface BitcoinDataTransferPlan {
  readonly networkId: 'bitcoin-taproot'
  readonly accountIndex: number
  readonly sourceAddress: string
  readonly recipient: string
  readonly changeAddress: string
  readonly amountSats: bigint
  readonly feeSats: bigint
  readonly feeRateSatsPerVbyte: number
  readonly nulldataPayloadHex: string
  readonly outputOrder:
    | 'recipient-change-op-return'
    | 'recipient-op-return-change'
  readonly psbtBase64: string
  readonly inputKeys: readonly {
    readonly addressType: BtcAddressType
    readonly change: 0 | 1
    readonly index: number
  }[]
  readonly inputOutpoints: readonly {
    readonly txid: string
    readonly vout: number
    readonly value: bigint
  }[]
  readonly commitment: string
}

export interface BitcoinMemoTransferPlan extends BitcoinDataTransferPlan {
  readonly memo: string
  readonly outputOrder: 'recipient-change-op-return'
}

export interface SignedBitcoinMemoTransfer {
  readonly txid: string
  readonly rawTransactionHex: string
  readonly feeSats: bigint
  readonly virtualSize: number
}

function nulldataOutputScript(data: Uint8Array, label: string): Buffer {
  const payload = Buffer.from(data)
  if (data.byteLength === 0 || data.byteLength > 80) {
    throw new Error(`Bitcoin ${label} must fit the standard 80-byte OP_RETURN`)
  }
  const output = payments.embed({ data: [payload] }).output
  if (!output) throw new Error('Unable to construct the Bitcoin OP_RETURN output')
  return Buffer.from(output)
}

function memoOutputScript(memo: string): Buffer {
  return nulldataOutputScript(Buffer.from(memo, 'utf8'), 'THORChain memo')
}

function estimateMemoFee(
  inputs: readonly OwnedUtxo[],
  recipient: string,
  changeAddress: string,
  memoScript: Uint8Array,
  feeRate: number
): bigint {
  const vbytes =
    11 +
    inputs.reduce(
      (total, input) => total + inputVbytes(input.addressType),
      0
    ) +
    outputVbytes(recipient) +
    outputVbytes(changeAddress) +
    8 +
    1 +
    memoScript.byteLength
  return BigInt(Math.ceil(vbytes * feeRate))
}

export function estimateBitcoinMemoTransferFee(input: {
  readonly recipient: string
  readonly memo: string
  readonly feeRateSatsPerVbyte: number
  readonly inputCount?: number
}): { readonly feeSats: bigint; readonly estimatedVbytes: number } {
  return estimateBitcoinDataTransferFee({
    recipient: input.recipient,
    nulldataPayload: Buffer.from(input.memo, 'utf8'),
    feeRateSatsPerVbyte: input.feeRateSatsPerVbyte,
    inputCount: input.inputCount,
    label: 'THORChain memo'
  })
}

export function estimateBitcoinDataTransferFee(input: {
  readonly recipient: string
  readonly nulldataPayload: Uint8Array
  readonly feeRateSatsPerVbyte: number
  readonly inputCount?: number
  readonly label?: string
}): { readonly feeSats: bigint; readonly estimatedVbytes: number } {
  address.toOutputScript(input.recipient, networks.bitcoin)
  const memoScript = nulldataOutputScript(
    input.nulldataPayload,
    input.label ?? 'protocol payload'
  )
  if (
    !Number.isFinite(input.feeRateSatsPerVbyte) ||
    input.feeRateSatsPerVbyte <= 0 ||
    input.feeRateSatsPerVbyte > 1_000
  ) {
    throw new Error('Bitcoin protocol fee rate is outside ARX policy')
  }
  const inputCount = input.inputCount ?? 1
  if (!Number.isSafeInteger(inputCount) || inputCount < 1 || inputCount > 100) {
    throw new Error('Bitcoin protocol input estimate is outside ARX policy')
  }
  const estimatedVbytes =
    11 +
    inputCount * inputVbytes('taproot') +
    outputVbytes(input.recipient) +
    // Taproot self-change output.
    8 +
    1 +
    34 +
    8 +
    1 +
    memoScript.byteLength
  return {
    feeSats: BigInt(
      Math.ceil(estimatedVbytes * Math.ceil(input.feeRateSatsPerVbyte))
    ),
    estimatedVbytes
  }
}

function selectBitcoinMemoCoins(
  available: readonly OwnedUtxo[],
  amount: bigint,
  recipient: string,
  changeAddress: string,
  memoScript: Uint8Array,
  feeRate: number
): SelectedCoins {
  if (amount < DUST_LIMIT) {
    throw new Error('Bitcoin recipient amount is below the dust threshold')
  }
  const sorted = [...available].sort((left, right) =>
    left.value === right.value ? 0 : left.value > right.value ? -1 : 1
  )
  const inputs: OwnedUtxo[] = []
  let total = 0n
  for (const input of sorted) {
    inputs.push(input)
    total += input.value
    const fee = estimateMemoFee(
      inputs,
      recipient,
      changeAddress,
      memoScript,
      feeRate
    )
    const change = total - amount - fee
    if (change >= DUST_LIMIT) return { inputs, fee, change }
  }
  throw new Error(
    'Insufficient spendable Bitcoin balance for amount, change, memo, and fee'
  )
}

function bitcoinDataPlanCommitment(input: {
  readonly recipient: string
  readonly changeAddress: string
  readonly amountSats: bigint
  readonly feeSats: bigint
  readonly feeRateSatsPerVbyte: number
  readonly nulldataPayloadHex: string
  readonly outputOrder: BitcoinDataTransferPlan['outputOrder']
  readonly psbt: Psbt
  readonly inputOutpoints: BitcoinDataTransferPlan['inputOutpoints']
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        recipient: input.recipient,
        changeAddress: input.changeAddress,
        amountSats: input.amountSats.toString(),
        feeSats: input.feeSats.toString(),
        feeRateSatsPerVbyte: input.feeRateSatsPerVbyte,
        nulldataPayloadHex: input.nulldataPayloadHex,
        outputOrder: input.outputOrder,
        psbt: input.psbt.toBase64(),
        inputOutpoints: input.inputOutpoints.map((outpoint) => ({
          ...outpoint,
          value: outpoint.value.toString()
        }))
      })
    )
    .digest('hex')
}

/**
 * Builds the official XChainJS-style Bitcoin THORChain action while retaining
 * ARX's independently verified Electrum scan, PSBT, and key-derivation path.
 * Output order is inbound vault, self change, then standard OP_RETURN memo.
 */
export async function prepareBitcoinMemoTransfer(input: {
  readonly transport: NetworkTransport
  readonly accountIndex: number
  readonly account: BtcPublicAccount
  readonly recipient: string
  readonly amountSats: bigint
  readonly memo: string
  readonly minimumFeeRateSatsPerVbyte?: number
}): Promise<BitcoinMemoTransferPlan> {
  const plan = await prepareBitcoinDataTransfer({
    transport: input.transport,
    accountIndex: input.accountIndex,
    account: input.account,
    recipient: input.recipient,
    amountSats: input.amountSats,
    nulldataPayload: Buffer.from(input.memo, 'utf8'),
    outputOrder: 'recipient-change-op-return',
    minimumFeeRateSatsPerVbyte: input.minimumFeeRateSatsPerVbyte,
    label: 'THORChain memo'
  })
  return { ...plan, memo: input.memo, outputOrder: 'recipient-change-op-return' }
}

export async function prepareBitcoinDataTransfer(input: {
  readonly transport: NetworkTransport
  readonly accountIndex: number
  readonly account: BtcPublicAccount
  readonly recipient: string
  readonly amountSats: bigint
  readonly nulldataPayload: Uint8Array
  readonly outputOrder: BitcoinDataTransferPlan['outputOrder']
  readonly minimumFeeRateSatsPerVbyte?: number
  readonly label?: string
}): Promise<BitcoinDataTransferPlan> {
  if (input.account.addressType !== 'taproot') {
    throw new Error('Protocol Bitcoin source requires the active Taproot account')
  }
  try {
    address.toOutputScript(input.recipient, networks.bitcoin)
  } catch {
    throw new Error('Protocol returned an invalid Bitcoin inbound address')
  }
  const nulldataPayload = Buffer.from(input.nulldataPayload)
  const memoScript = nulldataOutputScript(
    nulldataPayload,
    input.label ?? 'protocol payload'
  )
  const sourceAddress = deriveBtcAddressFromXpub(
    input.account,
    0,
    input.account.receiveIndex
  )
  const account: BitcoinChainAccount = {
    chainId: 'bitcoin',
    networkId: 'bitcoin-taproot',
    accountId: `thorchain:bitcoin-taproot:${sourceAddress}`,
    address: sourceAddress,
    derivationPath: `${input.account.accountPath}/0/${input.account.receiveIndex}`,
    metadata: {
      accountIndex: input.accountIndex,
      addressType: input.account.addressType,
      accountPath: input.account.accountPath,
      xpub: input.account.xpub,
      receiveIndex: input.account.receiveIndex
    }
  }
  const client: BitcoinRpcClient = new ElectrumClient(input.transport)
  const [[receiving, change], discoveredFeeRate] = await Promise.all([
    (async () => {
      const receive = await scanHdBranch(
        client,
        account,
        'taproot',
        0,
        networks.bitcoin
      )
      const changeBranch = await scanHdBranch(
        client,
        account,
        'taproot',
        1,
        networks.bitcoin
      )
      return [receive, changeBranch] as const
    })(),
    getFeeRate(input.transport)
  ])
  const requestedRate = input.minimumFeeRateSatsPerVbyte ?? 0
  if (
    !Number.isFinite(requestedRate) ||
    requestedRate < 0 ||
    requestedRate > 1_000
  ) {
    throw new Error('Protocol Bitcoin fee rate is invalid')
  }
  const feeRateSatsPerVbyte = Math.min(
    1_000,
    Math.max(discoveredFeeRate, Math.ceil(requestedRate))
  )
  const selected = selectBitcoinMemoCoins(
    [...receiving.utxos, ...change.utxos],
    input.amountSats,
    input.recipient,
    change.firstUnusedAddress,
    memoScript,
    feeRateSatsPerVbyte
  )
  const changeOutput = {
    address: change.firstUnusedAddress,
    value: selected.change
  }
  const nulldataOutput = { script: memoScript, value: 0n }
  const outputs = input.outputOrder === 'recipient-op-return-change'
    ? [
        { address: input.recipient, value: input.amountSats },
        nulldataOutput,
        changeOutput
      ]
    : [
        { address: input.recipient, value: input.amountSats },
        changeOutput,
        nulldataOutput
      ]
  const psbt = await buildPsbt(
    selected.inputs,
    outputs,
    client,
    networks.bitcoin
  )
  const inputOutpoints = selected.inputs.map((item) => ({
    txid: item.txid,
    vout: item.vout,
    value: item.value
  }))
  const nulldataPayloadHex = nulldataPayload.toString('hex')
  const commitment = bitcoinDataPlanCommitment({
    recipient: input.recipient,
    changeAddress: change.firstUnusedAddress,
    amountSats: input.amountSats,
    feeSats: selected.fee,
    feeRateSatsPerVbyte,
    nulldataPayloadHex,
    outputOrder: input.outputOrder,
    psbt,
    inputOutpoints
  })
  return {
    networkId: 'bitcoin-taproot',
    accountIndex: input.accountIndex,
    sourceAddress,
    recipient: input.recipient,
    changeAddress: change.firstUnusedAddress,
    amountSats: input.amountSats,
    feeSats: selected.fee,
    feeRateSatsPerVbyte,
    nulldataPayloadHex,
    outputOrder: input.outputOrder,
    psbtBase64: psbt.toBase64(),
    inputKeys: inputKeyData(selected.inputs),
    inputOutpoints,
    commitment
  }
}

export function signBitcoinMemoTransfer(
  plan: BitcoinMemoTransferPlan,
  seed: Uint8Array
): SignedBitcoinMemoTransfer {
  if (
    plan.outputOrder !== 'recipient-change-op-return' ||
    plan.nulldataPayloadHex !== Buffer.from(plan.memo, 'utf8').toString('hex')
  ) {
    throw new Error('THORChain Bitcoin memo plan is inconsistent')
  }
  return signBitcoinDataTransfer(plan, seed)
}

export function signBitcoinDataTransfer(
  plan: BitcoinDataTransferPlan,
  seed: Uint8Array
): SignedBitcoinMemoTransfer {
  const psbt = Psbt.fromBase64(plan.psbtBase64, {
    network: networks.bitcoin,
    maximumFeeRate: 1_000
  })
  if (psbt.toBase64() !== plan.psbtBase64 || psbt.inputCount !== plan.inputKeys.length) {
    throw new Error('Protocol Bitcoin PSBT failed exact round-trip validation')
  }
  const commitment = bitcoinDataPlanCommitment({
    recipient: plan.recipient,
    changeAddress: plan.changeAddress,
    amountSats: plan.amountSats,
    feeSats: plan.feeSats,
    feeRateSatsPerVbyte: plan.feeRateSatsPerVbyte,
    nulldataPayloadHex: plan.nulldataPayloadHex,
    outputOrder: plan.outputOrder,
    psbt,
    inputOutpoints: plan.inputOutpoints
  })
  if (commitment !== plan.commitment) {
    throw new Error('Protocol Bitcoin plan changed after review')
  }
  plan.inputKeys.forEach((inputKey, index) => {
    const node = deriveBtcPrivateNode(
      seed,
      inputKey.addressType,
      plan.accountIndex,
      inputKey.change,
      inputKey.index
    )
    const privateKey = node.privateKey ? Buffer.from(node.privateKey) : undefined
    try {
      if (!privateKey) throw new Error('Bitcoin derivation omitted the private key')
      const signer = ECPair.fromPrivateKey(privateKey, { network: networks.bitcoin })
      try {
        const tweaked = tweakTaprootSigner(signer, networks.bitcoin)
        try {
          psbt.signTaprootInput(index, tweaked)
        } finally {
          tweaked.privateKey?.fill(0)
        }
      } finally {
        signer.privateKey?.fill(0)
      }
    } finally {
      privateKey?.fill(0)
      wipeBtcPrivateNode(node)
    }
  })
  if (
    !psbt.validateSignaturesOfAllInputs((publicKey, hash, signature) =>
      publicKey.length === 32
        ? ecc.verifySchnorr(hash, publicKey, signature)
        : ecc.verify(hash, publicKey, signature)
    )
  ) {
    throw new Error('Protocol Bitcoin PSBT signature validation failed')
  }
  psbt.finalizeAllInputs()
  const transaction = psbt.extractTransaction()
  const outputs = transaction.outs
  const recipientScript = address.toOutputScript(plan.recipient, networks.bitcoin)
  const changeScript = address.toOutputScript(plan.changeAddress, networks.bitcoin)
  const expectedMemoScript = nulldataOutputScript(
    Buffer.from(plan.nulldataPayloadHex, 'hex'),
    'protocol payload'
  )
  const changeIndex =
    plan.outputOrder === 'recipient-op-return-change' ? 2 : 1
  const nulldataIndex =
    plan.outputOrder === 'recipient-op-return-change' ? 1 : 2
  if (
    outputs.length !== 3 ||
    outputs[0].value !== plan.amountSats ||
    !Buffer.from(outputs[0].script).equals(recipientScript) ||
    outputs[changeIndex].value <= 0n ||
    !Buffer.from(outputs[changeIndex].script).equals(changeScript) ||
    outputs[nulldataIndex].value !== 0n ||
    !Buffer.from(outputs[nulldataIndex].script).equals(expectedMemoScript)
  ) {
    throw new Error('Signed protocol Bitcoin outputs differ from the plan')
  }
  const inputTotal = plan.inputOutpoints.reduce(
    (sum, input) => sum + input.value,
    0n
  )
  const outputTotal = outputs.reduce((sum, output) => sum + output.value, 0n)
  const feeSats = inputTotal - outputTotal
  if (feeSats !== plan.feeSats) {
    throw new Error('Signed protocol Bitcoin fee differs from the plan')
  }
  return {
    txid: transaction.getId(),
    rawTransactionHex: transaction.toHex(),
    feeSats,
    virtualSize: transaction.virtualSize()
  }
}

export async function broadcastBitcoinRawTransaction(
  transport: NetworkTransport,
  rawTransactionHex: string
): Promise<string> {
  const transaction = Transaction.fromHex(rawTransactionHex)
  if (transaction.toHex() !== rawTransactionHex.toLowerCase()) {
    throw new Error('Bitcoin raw transaction failed exact round-trip validation')
  }
  const txid = transaction.getId()
  const client: BitcoinRpcClient = new ElectrumClient(transport)
  try {
    const [accepted] = await client.requestBatch<string>([
      {
        method: 'blockchain.transaction.broadcast',
        params: [rawTransactionHex]
      }
    ])
    if (accepted.toLowerCase() !== txid.toLowerCase()) {
      throw new Error('Bitcoin relay returned the wrong transaction ID')
    }
  } catch (error) {
    const [existing] = await client.requestBatch<string>([
      {
        method: 'blockchain.transaction.get',
        params: [txid, false]
      }
    ]).catch(() => [''])
    if (!existing || Transaction.fromHex(existing).getId() !== txid) throw error
  }
  return txid
}

export async function isBitcoinRawTransactionKnown(
  transport: NetworkTransport,
  txid: string
): Promise<boolean> {
  if (!/^[0-9a-fA-F]{64}$/u.test(txid)) return false
  const client: BitcoinRpcClient = new ElectrumClient(transport)
  const [raw] = await client.requestBatch<string>([
    {
      method: 'blockchain.transaction.get',
      params: [txid, false]
    }
  ]).catch(() => [''])
  return Boolean(raw) && Transaction.fromHex(raw).getId() === txid.toLowerCase()
}

export function createBitcoinChainAdapter(context: ChainAdapterContext): ChainAdapter {
  const transport = legacyNetworkTransport(context.transport, 'node')
  const pendingSnapshots = new Map<string, Promise<Awaited<ReturnType<typeof getBtcSnapshot>>>>()
  const getSnapshot = (
    account: BitcoinChainAccount,
    includeHistory: boolean
  ): Promise<Awaited<ReturnType<typeof getBtcSnapshot>>> => {
    const key = [
      account.accountId,
      account.networkId,
      account.metadata.addressType,
      account.metadata.xpub,
      includeHistory ? 'full' : 'balance'
    ].join(':')
    let pending = pendingSnapshots.get(key)
    if (!pending) {
      pending = (async () => {
        const runtime = bitcoinRuntime(account.networkId)
        return getBtcSnapshot(transport, account.metadata, {
          client: await bitcoinClient(context, account.networkId),
          network: runtime.network,
          networkId: account.networkId as WalletNetworkId,
          mempoolApi: runtime.mempoolApi,
          includeHistory
        })
      })()
      pendingSnapshots.set(key, pending)
      void pending
        .finally(() => {
          if (pendingSnapshots.get(key) === pending) pendingSnapshots.delete(key)
        })
        .catch(() => undefined)
    }
    return pending
  }
  return {
    descriptor: { ...BITCOIN_CHAIN_DESCRIPTOR },
    async derivePublicAccount(request) {
      const addressType = String(request.options?.addressType ?? '') as BtcAddressType
      if (!BTC_ADDRESS_TYPE_NETWORK_IDS[addressType]) {
        throw new ChainAdapterError('invalid_request', 'Bitcoin address mode is required')
      }
      const runtime = bitcoinRuntime(request.networkId)
      const expectedNetworkId = BTC_ADDRESS_TYPE_NETWORK_IDS[addressType]
      if (request.networkId !== expectedNetworkId) {
        throw new ChainAdapterError(
          'chain_mismatch',
          'Bitcoin address mode does not match the requested network'
        )
      }
      const addressIndex = request.addressIndex ?? 0
      const path = `m/${addressType === 'taproot' ? 86 : addressType === 'nativeSegwit' ? 84 : addressType === 'nestedSegwit' ? 49 : 44}'/${runtime.coinType}'/${request.accountIndex}'/0/${addressIndex}`
      const derived = await context.deriver.derivePublicAccount({
        chainId: 'bitcoin',
        networkId: request.networkId,
        engine: 'chain-native',
        key: request.key,
        derivationPath: path,
        options: {
          addressType,
          change: 0,
          index: addressIndex,
          coinType: runtime.coinType
        }
      })
      return {
        chainId: 'bitcoin',
        networkId: request.networkId,
        accountId: `${request.key.id}:${request.networkId}`,
        address: derived.address,
        derivationPath: path,
        publicKey: derived.publicKey ? Buffer.from(derived.publicKey).toString('hex') : undefined,
        metadata: { accountIndex: request.accountIndex, addressType }
      }
    },
    async validateAddress(request): Promise<AddressValidation> {
      try {
        const runtime = bitcoinRuntime(request.networkId)
        address.toOutputScript(request.address.trim(), runtime.network)
        return {
          valid: true,
          normalizedAddress: request.address.trim(),
          networkId: request.networkId
        }
      } catch {
        return {
          valid: false,
          reason: 'Invalid Bitcoin mainnet address'
        }
      }
    },
    async refreshBalances(request): Promise<BalanceSnapshot> {
      const account = bitcoinAccount(request.account)
      if (account.networkId !== request.networkId) {
        throw new ChainAdapterError('chain_mismatch', 'Bitcoin account network mismatch')
      }
      const snapshot = await getSnapshot(account, false)
      return {
        chainId: 'bitcoin',
        networkId: request.networkId,
        accountId: account.accountId,
        observedAt: snapshot.updatedAt,
        balances: [
          {
            assetId: 'btc',
            symbol: 'BTC',
            decimals: BTC_DECIMALS,
            amountAtomic: parseNonnegativeDecimalUnits(snapshot.balance, BTC_DECIMALS).toString()
          }
        ]
      }
    },
    async refreshHistory(request) {
      const account = bitcoinAccount(request.account)
      if (account.networkId !== request.networkId) {
        throw new ChainAdapterError('chain_mismatch', 'Bitcoin account network mismatch')
      }
      return snapshotHistory({ ...request, account }, await getSnapshot(account, true))
    },
    async getReceiveAddress(request): Promise<ReceiveAddress> {
      const account = bitcoinAccount(request.account)
      if (account.networkId !== request.networkId) {
        throw new ChainAdapterError('chain_mismatch', 'Bitcoin account network mismatch')
      }
      return {
        chainId: 'bitcoin',
        networkId: request.networkId,
        accountId: account.accountId,
        address: account.address,
        derivationPath: account.derivationPath,
        metadata: { addressType: account.metadata.addressType }
      }
    },
    previewSend: (request) => prepareBitcoinSend(context, request as BitcoinSendRequest),
    previewSweep: (request) =>
      prepareBitcoinSweep(context, request as ChainSweepRequest<BitcoinChainAccount>),
    broadcastPrepared: (transaction) => broadcastBitcoin(context, transaction)
  }
}
