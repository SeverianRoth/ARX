import { createHash } from 'node:crypto'

import bs58 from 'bs58'
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  Message,
  type ParsedAccountData,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
  type VersionedMessage
} from '@solana/web3.js'
import nacl from 'tweetnacl'

import type {
  SolanaWalletNetworkId,
  WalletAssetId
} from '../../shared/wallet'
import type {
  AddressValidation,
  BalanceSnapshot,
  BroadcastResult,
  ChainAdapter,
  ChainAdapterContext,
  ChainHistoryItem,
  ChainPublicAccount,
  ChainSendRequest,
  ChainSweepRequest,
  HistorySnapshot,
  JsonObject,
  ReceiveAddress,
  SigningKeyReference
} from '../chains/foundation/adapter'
import { SOLANA_CHAIN_DESCRIPTOR } from '../chains/solana/descriptor'
import { ChainAdapterError } from '../chains/foundation/errors'
import {
  createPreparedTransaction,
  type PreparedTransaction,
  type SignedTransaction,
  type VerifiedPreparedTransaction
} from '../chains/foundation/preparedTransaction'
import {
  parseDecimalUnits,
  parseNonnegativeDecimalUnits
} from './amounts'
import { getSolanaTokenConfig } from './networkConfig'
import { createSolanaConnection } from './solanaRpc'
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_ACCOUNT_SIZE,
  TOKEN_PROGRAM_ID
} from './solanaTokenInstructions'
import {
  legacyNetworkTransport,
  type ExistingWalletChainAccount,
  type PreviewPresentation
} from './chainAdapterSupport'
import { getSolanaSnapshot } from './portfolio'

const SOLANA_PREVIEW_TTL_MS = 60_000
const SOLANA_DECIMALS = 9
const SOLANA_MAX_COMPUTE_UNITS = 1_400_000
const SOLANA_MAX_PRIORITY_MICROLAMPORTS = 1_000_000
const U64_MAX = 0xffff_ffff_ffff_ffffn
export const SOLANA_WALLETCONNECT_SIGNING_FORMAT =
  'solana.walletconnect-transaction-v1'
export const SOLANA_WALLETCONNECT_SIGNED_FORMAT =
  'solana.walletconnect-signed-transaction-v1'

export interface SolanaWalletConnectTransactionDraft {
  readonly serializedTransaction: Uint8Array
  readonly expectedSigner: string
  readonly broadcast: boolean
}

interface SolanaAccountMetadata extends JsonObject {
  accountIndex: number
}

interface SolanaChainAccount extends ExistingWalletChainAccount {
  chainId: 'solana'
  metadata: SolanaAccountMetadata
}

interface SolanaSendRequest extends ChainSendRequest<SolanaChainAccount> {
  signingKey: SigningKeyReference
}

export interface CustomSolanaAdapterToken {
  readonly assetId: string
  readonly mint: string
  readonly symbol: string
  readonly decimals: number
}

export interface CreateSolanaChainAdapterOptions {
  readonly customToken?: CustomSolanaAdapterToken
}

interface OperationalSolanaToken {
  readonly mint: string
  readonly symbol: string
  readonly decimals: number
}

function solanaToken(
  networkId: SolanaWalletNetworkId,
  assetId: string,
  options: CreateSolanaChainAdapterOptions = {}
): OperationalSolanaToken | undefined {
  if (options.customToken?.assetId === assetId) {
    return options.customToken
  }
  const configured = getSolanaTokenConfig(networkId, assetId as WalletAssetId)
  return configured
    ? { ...configured, symbol: assetId.toUpperCase() }
    : undefined
}

function solanaAccount(account: ChainPublicAccount): SolanaChainAccount {
  try {
    new PublicKey(account.address)
  } catch {
    throw new ChainAdapterError('invalid_request', 'Solana account is invalid')
  }
  if (account.chainId !== 'solana') {
    throw new ChainAdapterError('chain_mismatch', 'Expected a Solana account')
  }
  return account as SolanaChainAccount
}

interface SolanaBuildResult {
  transaction: Transaction
  from: string
  to: string
  amount: bigint
  decimals: number
  feeLamports: bigint
  rentLamports: bigint
  feePayerBalance: bigint
  lastValidBlockHeight: number
  computeUnitLimit: number
  priorityMicroLamports: number
}

function parsePublicKey(value: string, label: string): PublicKey {
  try {
    return new PublicKey(value.trim())
  } catch {
    throw new ChainAdapterError(
      'invalid_address',
      `Invalid Solana ${label}`
    )
  }
}

function exactRpcInteger(value: number, label: string): bigint {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ChainAdapterError(
      'verification_failed',
      `Solana RPC returned an unsafe ${label}`
    )
  }
  return BigInt(value)
}

function safeRpcHeight(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ChainAdapterError(
      'verification_failed',
      `Solana RPC returned an invalid ${label}`
    )
  }
  return value
}

function parsedSolTransfer(
  instruction: unknown
): { source: string; destination: string; lamports: bigint } | null {
  if (typeof instruction !== 'object' || instruction === null) return null
  const parsed = (instruction as { parsed?: unknown }).parsed
  if (typeof parsed !== 'object' || parsed === null) return null
  const parsedRecord = parsed as { type?: unknown; info?: unknown }
  if (parsedRecord.type !== 'transfer') return null
  if (typeof parsedRecord.info !== 'object' || parsedRecord.info === null) {
    return null
  }
  const info = parsedRecord.info as {
    source?: unknown
    destination?: unknown
    lamports?: unknown
  }
  if (
    typeof info.source !== 'string' ||
    typeof info.destination !== 'string' ||
    (!Number.isSafeInteger(info.lamports) &&
      !(
        typeof info.lamports === 'string' &&
        /^(?:0|[1-9][0-9]*)$/u.test(info.lamports)
      ))
  ) {
    return null
  }
  const lamports = BigInt(info.lamports as number | string)
  return lamports >= 0n
    ? { source: info.source, destination: info.destination, lamports }
    : null
}

async function loadSolanaHistory(
  connection: Connection,
  account: SolanaChainAccount,
  request: { assets?: readonly string[]; cursor?: string; limit?: number }
): Promise<{ items: ChainHistoryItem[]; complete: boolean }> {
  if (request.cursor) {
    throw new ChainAdapterError(
      'unsupported',
      'Solana history continuation is not exposed by the Wallet portfolio yet'
    )
  }
  if (request.assets && !request.assets.includes('sol')) {
    return { items: [], complete: false }
  }
  const limit = Math.max(1, Math.min(50, request.limit ?? 20))
  const owner = new PublicKey(account.address)
  const signatures = await connection.getSignaturesForAddress(owner, { limit })
  if (signatures.length === 0) return { items: [], complete: true }
  const transactions = await connection.getParsedTransactions(
    signatures.map((item) => item.signature),
    { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }
  )
  const items = signatures.map((signature, index): ChainHistoryItem => {
    const transaction = transactions[index]
    if (!transaction) {
      return {
        id: signature.signature,
        transactionId: signature.signature,
        status: signature.err ? 'failed' : 'pending',
        direction: 'self',
        assetId: 'sol',
        amountAtomic: '0',
        ...(signature.slot > 0 ? { blockReference: String(signature.slot) } : {}),
        ...(signature.blockTime
          ? { timestamp: new Date(signature.blockTime * 1_000).toISOString() }
          : {})
      }
    }

    const address = account.address
    const transfers = transaction.transaction.message.instructions
      .map(parsedSolTransfer)
      .filter(
        (
          transfer
        ): transfer is { source: string; destination: string; lamports: bigint } =>
          transfer !== null
      )
    const sent = transfers.reduce(
      (total, transfer) =>
        transfer.source === address && transfer.destination !== address
          ? total + transfer.lamports
          : total,
      0n
    )
    const received = transfers.reduce(
      (total, transfer) =>
        transfer.destination === address && transfer.source !== address
          ? total + transfer.lamports
          : total,
      0n
    )
    const netTransfer = received - sent
    let amount = netTransfer < 0n ? -netTransfer : netTransfer
    let direction: ChainHistoryItem['direction'] =
      netTransfer > 0n ? 'received' : netTransfer < 0n ? 'sent' : 'self'

    const accountIndex = transaction.transaction.message.accountKeys.findIndex(
      (key) => key.pubkey.equals(owner)
    )
    if (amount === 0n && accountIndex >= 0 && transaction.meta) {
      const before = transaction.meta.preBalances[accountIndex]
      const after = transaction.meta.postBalances[accountIndex]
      if (Number.isSafeInteger(before) && Number.isSafeInteger(after)) {
        let delta = BigInt(after) - BigInt(before)
        const feePayer = transaction.transaction.message.accountKeys[0]?.pubkey
        if (delta < 0n && feePayer?.equals(owner)) {
          const fee = exactRpcInteger(transaction.meta.fee, 'transaction fee')
          delta += fee
        }
        direction = delta > 0n ? 'received' : delta < 0n ? 'sent' : 'self'
        amount = delta < 0n ? -delta : delta
      }
    }
    const counterparty =
      direction === 'sent'
        ? transfers.find(
            (transfer) =>
              transfer.source === address && transfer.destination !== address
          )?.destination
        : direction === 'received'
          ? transfers.find(
              (transfer) =>
                transfer.destination === address && transfer.source !== address
            )?.source
          : undefined
    return {
      id: signature.signature,
      transactionId: signature.signature,
      status: transaction.meta?.err || signature.err ? 'failed' : 'confirmed',
      direction,
      assetId: 'sol',
      amountAtomic: amount.toString(),
      ...(counterparty ? { counterparty } : {}),
      blockReference: String(transaction.slot),
      ...(transaction.blockTime
        ? { timestamp: new Date(transaction.blockTime * 1_000).toISOString() }
        : {})
    }
  })
  return { items, complete: signatures.length < limit }
}

export function decodeSolanaSecret(value: string): Buffer {
  let decoded: Uint8Array
  try {
    decoded = bs58.decode(value.trim())
  } catch {
    throw new Error('Enter a base58 Solana secret key')
  }
  try {
    if (decoded.length !== 32 && decoded.length !== 64) {
      throw new Error('Solana secret key must decode to 32 or 64 bytes')
    }
    return Buffer.from(decoded)
  } finally {
    decoded.fill(0)
  }
}

export function keypairFromSolanaSecret(secret: Uint8Array): Keypair {
  return secret.length === 32
    ? Keypair.fromSeed(secret)
    : Keypair.fromSecretKey(secret)
}

export function selectSolanaPriorityMicroLamports(
  samples: readonly number[]
): number {
  const valid = samples
    .filter(
      (value) =>
        Number.isSafeInteger(value) &&
        value >= 0 &&
        value <= SOLANA_MAX_PRIORITY_MICROLAMPORTS
    )
    .sort((left, right) => left - right)
  if (valid.length === 0) return 0
  return valid[Math.floor(valid.length / 2)]
}

async function assertTokenAccountUsable(
  connection: Connection,
  tokenAccount: PublicKey,
  expectedMint: PublicKey,
  expectedOwner: PublicKey,
  label: string,
  allowMissing: boolean
): Promise<boolean> {
  const response = await connection.getParsedAccountInfo(
    tokenAccount,
    'confirmed'
  )
  if (!response.value) {
    if (allowMissing) return false
    throw new ChainAdapterError(
      'insufficient_balance',
      `${label} token account does not exist`
    )
  }
  const data = response.value.data as ParsedAccountData
  const info = data?.parsed?.info as
    | { mint?: string; owner?: string; state?: string }
    | undefined
  if (
    !response.value.owner.equals(TOKEN_PROGRAM_ID) ||
    !info ||
    info.mint !== expectedMint.toBase58() ||
    info.owner !== expectedOwner.toBase58()
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      `${label} token account has the wrong mint or owner program`
    )
  }
  if (String(info.state).toLowerCase() === 'frozen') {
    throw new ChainAdapterError(
      'broadcast_rejected',
      `${label} token account is frozen`
    )
  }
  if (String(info.state).toLowerCase() !== 'initialized') {
    throw new ChainAdapterError(
      'broadcast_rejected',
      `${label} token account is not initialized`
    )
  }
  return true
}

async function buildSolanaTransaction(
  connection: Connection,
  networkId: SolanaWalletNetworkId,
  payer: PublicKey,
  recipient: PublicKey,
  assetId: string,
  amountInput: bigint | 'all',
  options: CreateSolanaChainAdapterOptions = {}
): Promise<SolanaBuildResult> {
  const transaction = new Transaction()
  let amount: bigint
  let decimals: number
  let rentLamports = 0n
  const token = solanaToken(networkId, assetId, options)
  const feePayerBalance = exactRpcInteger(
    await connection.getBalance(payer, 'confirmed'),
    'lamport balance'
  )

  let destinationAtaCreated = false
  const priorityFeeAccounts: PublicKey[] = [payer, recipient]
  if (assetId === 'sol') {
    decimals = SOLANA_DECIMALS
    amount =
      amountInput === 'all' ? feePayerBalance : amountInput
    if (amount > U64_MAX) {
      throw new ChainAdapterError(
        'invalid_amount',
        'Solana amount exceeds the unsigned 64-bit transaction limit'
      )
    }
    transaction.add(
      SystemProgram.transfer({
        fromPubkey: payer,
        toPubkey: recipient,
        lamports: amount
      })
    )
  } else {
    if (!token) throw new Error(`${assetId.toUpperCase()} is not configured on Solana`)
    decimals = token.decimals
    const mint = new PublicKey(token.mint)
    const sourceAccount = getAssociatedTokenAddressSync(mint, payer)
    const destinationAccount = getAssociatedTokenAddressSync(
      mint,
      recipient,
      true
    )
    priorityFeeAccounts.push(sourceAccount, destinationAccount, mint)
    await assertTokenAccountUsable(
      connection,
      sourceAccount,
      mint,
      payer,
      'Source',
      false
    )
    const sourceBalance = await connection.getTokenAccountBalance(
      sourceAccount,
      'confirmed'
    )
    const rawBalance = BigInt(sourceBalance.value.amount)
    amount =
      amountInput === 'all'
        ? rawBalance
        : amountInput
    if (amount <= 0n) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'The source has no token balance'
      )
    }
    if (amount > rawBalance) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'Insufficient token balance'
      )
    }

    const destinationExists = await assertTokenAccountUsable(
      connection,
      destinationAccount,
      mint,
      recipient,
      'Destination',
      true
    )
    if (!destinationExists) {
      destinationAtaCreated = true
      rentLamports = exactRpcInteger(
        await connection.getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_SIZE),
        'token-account rent'
      )
      transaction.add(
        createAssociatedTokenAccountIdempotentInstruction(
          payer,
          destinationAccount,
          recipient,
          mint
        )
      )
    }
    transaction.add(
      createTransferCheckedInstruction(
        sourceAccount,
        mint,
        destinationAccount,
        payer,
        amount,
        token.decimals
      )
    )
  }

  const computeUnitLimit = Math.min(
    SOLANA_MAX_COMPUTE_UNITS,
    assetId === 'sol' ? 5_000 : destinationAtaCreated ? 80_000 : 50_000
  )
  let priorityMicroLamports = 0
  try {
    const samples = await connection.getRecentPrioritizationFees({
      lockedWritableAccounts: priorityFeeAccounts
    })
    priorityMicroLamports = selectSolanaPriorityMicroLamports(
      samples.map((sample) => sample.prioritizationFee)
    )
  } catch {
    // A priority fee is optional. The proxied RPC base fee remains required.
  }
  transaction.instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }),
    ...(priorityMicroLamports > 0
      ? [
          ComputeBudgetProgram.setComputeUnitPrice({
            microLamports: priorityMicroLamports
          })
        ]
      : []),
    ...transaction.instructions
  ]

  const latestBlockhash =
    await connection.getLatestBlockhash('confirmed')
  const { blockhash } = latestBlockhash
  const lastValidBlockHeight = safeRpcHeight(
    latestBlockhash.lastValidBlockHeight,
    'last valid block height'
  )
  transaction.feePayer = payer
  transaction.recentBlockhash = blockhash
  const feeResult = await connection.getFeeForMessage(
    transaction.compileMessage(),
    'confirmed'
  )
  if (feeResult.value === null) {
    throw new ChainAdapterError(
      'fee_unavailable',
      'Solana did not provide a transaction fee'
    )
  }
  let feeLamports = exactRpcInteger(feeResult.value, 'transaction fee')

  if (assetId === 'sol' && amountInput === 'all') {
    const budgetInstructions = transaction.instructions.filter((instruction) =>
      instruction.programId.equals(ComputeBudgetProgram.programId)
    )
    amount = feePayerBalance - feeLamports
    if (amount <= 0n) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'Source balance is below the network fee'
      )
    }
    transaction.instructions = [
      ...budgetInstructions,
      SystemProgram.transfer({
        fromPubkey: payer,
        toPubkey: recipient,
        lamports: amount
      })
    ]
    const recalculated = await connection.getFeeForMessage(
      transaction.compileMessage(),
      'confirmed'
    )
    if (recalculated.value === null) {
      throw new ChainAdapterError(
        'fee_unavailable',
        'Solana did not provide a transaction fee'
      )
    }
    feeLamports = exactRpcInteger(recalculated.value, 'transaction fee')
    amount = feePayerBalance - feeLamports
    if (amount <= 0n) {
      throw new ChainAdapterError(
        'insufficient_balance',
        'Source balance is below the network fee'
      )
    }
    transaction.instructions = [
      ...budgetInstructions,
      SystemProgram.transfer({
        fromPubkey: payer,
        toPubkey: recipient,
        lamports: amount
      })
    ]
  }

  const requiredLamports =
    feeLamports + rentLamports + (assetId === 'sol' ? amount : 0n)
  if (feePayerBalance < requiredLamports) {
    throw new ChainAdapterError(
      'insufficient_balance',
      'Insufficient SOL for the amount, transaction fee, and account rent'
    )
  }

  return {
    transaction,
    from: payer.toBase58(),
    to: recipient.toBase58(),
    amount,
    decimals,
    feeLamports,
    rentLamports,
    feePayerBalance,
    lastValidBlockHeight,
    computeUnitLimit,
    priorityMicroLamports
  }
}

function createPreparedSolana(
  context: ChainAdapterContext,
  networkId: SolanaWalletNetworkId,
  build: SolanaBuildResult,
  operation: 'send' | 'sweep',
  assetId: string,
  signingKey: SigningKeyReference
): PreparedTransaction {
  const createdAtMs = context.now()
  const presentation: PreviewPresentation = {
    assetDecimals: build.decimals,
    feeDecimals: SOLANA_DECIMALS,
    feeSymbol: 'SOL'
  }
  return createPreparedTransaction({
    chainId: 'solana',
    networkId,
    operation,
    createdAtMs,
    expiresAtMs: createdAtMs + SOLANA_PREVIEW_TTL_MS,
    intent: {
      from: build.from,
      to: build.to,
      assetId,
      amountAtomic: build.amount.toString(),
      fee: {
        assetId: 'sol',
        amountAtomic: (build.feeLamports + build.rentLamports).toString(),
        maximum: false
      },
      warnings: [
        build.rentLamports > 0n
          ? 'The displayed SOL cost includes creation of the recipient token account; that rent remains owned by the recipient.'
          : 'The displayed SOL cost is the current network fee.',
        build.priorityMicroLamports > 0
          ? `Priority fee: ${build.priorityMicroLamports} micro-lamports per compute unit.`
          : 'No optional priority fee was quoted by the RPC.',
        `Compute-unit limit: ${build.computeUnitLimit}.`,
        'Solana blockhashes expire quickly; confirm this preview within one minute.'
      ]
    },
    signing: {
      engine: 'chain-native',
      format: 'solana.legacy-message',
      signedFormat: 'solana.signed-transaction',
      key: signingKey,
      payload: build.transaction.serializeMessage()
    },
    chainData: {
      lastValidBlockHeight: build.lastValidBlockHeight,
      computeUnitLimit: build.computeUnitLimit,
      priorityMicroLamports: build.priorityMicroLamports,
      presentation: {
        assetDecimals: presentation.assetDecimals,
        feeDecimals: presentation.feeDecimals,
        feeSymbol: presentation.feeSymbol
      }
    }
  })
}

async function prepareSolanaSend(
  context: ChainAdapterContext,
  request: SolanaSendRequest,
  options: CreateSolanaChainAdapterOptions = {}
): Promise<PreparedTransaction> {
  if (request.networkId !== 'solana') {
    throw new ChainAdapterError('chain_mismatch', 'Expected the Solana network')
  }
  const networkId = request.networkId as SolanaWalletNetworkId
  const account = solanaAccount(request.account)
  if (account.networkId !== networkId) {
    throw new ChainAdapterError('chain_mismatch', 'Solana account network mismatch')
  }
  const connection = createSolanaConnection(
    legacyNetworkTransport(context.transport, 'rpc'),
    networkId
  )
  const recipient = parsePublicKey(request.to, 'recipient address')
  const amount = BigInt(request.amountAtomic)
  if (amount <= 0n) {
    throw new ChainAdapterError('invalid_amount', 'Solana amount must be positive')
  }
  const build = await buildSolanaTransaction(
    connection,
    networkId,
    new PublicKey(account.address),
    recipient,
    request.assetId,
    amount,
    options
  )
  return createPreparedSolana(
    context,
    networkId,
    build,
    'send',
    request.assetId,
    request.signingKey
  )
}

async function prepareSolanaSweep(
  context: ChainAdapterContext,
  request: ChainSweepRequest<SolanaChainAccount>,
  options: CreateSolanaChainAdapterOptions = {}
): Promise<PreparedTransaction> {
  if (request.networkId !== 'solana') {
    throw new ChainAdapterError('chain_mismatch', 'Expected the Solana network')
  }
  const networkId = request.networkId as SolanaWalletNetworkId
  const destination = solanaAccount(request.destinationAccount)
  if (destination.networkId !== networkId) {
    throw new ChainAdapterError('chain_mismatch', 'Solana account network mismatch')
  }
  const source = await context.deriver.derivePublicAccount({
    chainId: 'solana',
    networkId,
    engine: 'chain-native',
    key: request.sourceKey,
    derivationPath: 'imported/solana'
  })
  if (source.address === destination.address) {
    throw new ChainAdapterError(
      'invalid_request',
      'Source secret already belongs to this ARX wallet'
    )
  }
  const connection = createSolanaConnection(
    legacyNetworkTransport(context.transport, 'rpc'),
    networkId
  )
  const build = await buildSolanaTransaction(
    connection,
    networkId,
    new PublicKey(source.address),
    new PublicKey(destination.address),
    request.assetId,
    'all',
    options
  )
  return createPreparedSolana(
    context,
    networkId,
    build,
    'sweep',
    request.assetId,
    request.sourceKey
  )
}

function versionedStaticAccountKeys(
  message: VersionedMessage
): readonly PublicKey[] {
  return message.version === 'legacy'
    ? message.accountKeys
    : message.staticAccountKeys
}

function versionedCompiledInstructions(
  message: VersionedMessage
): readonly { programIdIndex: number; data: string | Uint8Array }[] {
  return message.version === 'legacy'
    ? message.instructions
    : message.compiledInstructions
}

function isZeroSignature(signature: Uint8Array): boolean {
  return signature.every((byte) => byte === 0)
}

function assertWalletConnectSolanaEnvelope(
  transaction: VersionedTransaction,
  serialized: Uint8Array,
  expectedSigner: string
): { signerIndex: number; staticKeys: readonly PublicKey[] } {
  if (
    serialized.byteLength === 0 ||
    serialized.byteLength > 1_232 ||
    !Buffer.from(transaction.serialize()).equals(Buffer.from(serialized))
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'WalletConnect Solana transaction is not a canonical wire transaction'
    )
  }
  const staticKeys = versionedStaticAccountKeys(transaction.message)
  const requiredSigners = transaction.message.header.numRequiredSignatures
  if (
    requiredSigners < 1 ||
    requiredSigners > staticKeys.length ||
    transaction.signatures.length !== requiredSigners
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'WalletConnect Solana signer metadata is malformed'
    )
  }
  const signerIndex = staticKeys
    .slice(0, requiredSigners)
    .findIndex((key) => key.toBase58() === expectedSigner)
  if (signerIndex < 0) {
    throw new ChainAdapterError(
      'verification_failed',
      'The bound Solana account is not a required transaction signer'
    )
  }
  if (!isZeroSignature(transaction.signatures[signerIndex])) {
    throw new ChainAdapterError(
      'verification_failed',
      'The dApp supplied a pre-existing signature for the ARX Solana account'
    )
  }
  return { signerIndex, staticKeys }
}

export async function prepareSolanaWalletConnectTransaction(
  context: ChainAdapterContext,
  draft: SolanaWalletConnectTransactionDraft,
  signingKey: SigningKeyReference
): Promise<PreparedTransaction> {
  const expectedSigner = parsePublicKey(
    draft.expectedSigner,
    'WalletConnect signer'
  ).toBase58()
  let transaction: VersionedTransaction
  try {
    transaction = VersionedTransaction.deserialize(
      Uint8Array.from(draft.serializedTransaction)
    )
  } catch (cause) {
    throw new ChainAdapterError(
      'invalid_request',
      'WalletConnect supplied an invalid Solana transaction',
      { cause }
    )
  }
  const { staticKeys } = assertWalletConnectSolanaEnvelope(
    transaction,
    draft.serializedTransaction,
    expectedSigner
  )
  const instructions = versionedCompiledInstructions(transaction.message)
  if (instructions.length === 0 || instructions.length > 128) {
    throw new ChainAdapterError(
      'invalid_request',
      'WalletConnect Solana transaction has an invalid instruction count'
    )
  }
  const programIds = [...new Set(
    instructions.map((instruction) => {
      const program = staticKeys[instruction.programIdIndex]
      if (!program) {
        throw new ChainAdapterError(
          'verification_failed',
          'WalletConnect Solana instruction has an invalid program index'
        )
      }
      return program.toBase58()
    })
  )]
  const connection = createSolanaConnection(
    legacyNetworkTransport(context.transport, 'rpc'),
    'solana'
  )
  const [feeResult, balance] = await Promise.all([
    connection.getFeeForMessage(transaction.message, 'confirmed'),
    connection.getBalance(new PublicKey(expectedSigner), 'confirmed')
  ])
  if (feeResult.value === null) {
    throw new ChainAdapterError(
      'fee_unavailable',
      'Solana did not provide a fee for the WalletConnect transaction'
    )
  }
  const feeLamports = exactRpcInteger(
    feeResult.value,
    'WalletConnect transaction fee'
  )
  const signerBalance = exactRpcInteger(balance, 'signer balance')
  const watchedAddresses: string[] = [expectedSigner]
  const seenWatched = new Set<string>([expectedSigner])
  for (let index = 0; index < staticKeys.length && watchedAddresses.length < 64; index += 1) {
    if (!transaction.message.isAccountWritable(index)) continue
    const address = staticKeys[index]?.toBase58()
    if (!address || seenWatched.has(address)) continue
    seenWatched.add(address)
    watchedAddresses.push(address)
  }
  const preAccounts =
    watchedAddresses.length > 1
      ? await connection
          .getMultipleAccountsInfo(
            watchedAddresses.map((address) => new PublicKey(address)),
            'confirmed'
          )
          .catch(() => null)
      : null
  const simulation = await connection.simulateTransaction(transaction, {
    commitment: 'confirmed',
    sigVerify: false,
    replaceRecentBlockhash: false,
    accounts: {
      encoding: 'base64',
      addresses: watchedAddresses
    },
    innerInstructions: true
  })
  if (simulation.value.err) {
    throw new ChainAdapterError(
      'verification_failed',
      'WalletConnect Solana transaction simulation failed',
      {
        diagnostic: JSON.stringify(simulation.value.err).slice(0, 512)
      }
    )
  }
  const simulatedSigner = simulation.value.accounts?.[0]
  if (!simulatedSigner) {
    throw new ChainAdapterError(
      'verification_failed',
      'Solana simulation omitted the bound signer account'
    )
  }
  const postBalance = exactRpcInteger(
    simulatedSigner.lamports,
    'simulated signer balance'
  )
  const totalDebit = signerBalance > postBalance
    ? signerBalance - postBalance
    : 0n
  if (totalDebit > signerBalance || signerBalance < feeLamports) {
    throw new ChainAdapterError(
      'insufficient_balance',
      'The Solana account cannot cover the WalletConnect transaction fee'
    )
  }
  const valueDebit = totalDebit > feeLamports
    ? totalDebit - feeLamports
    : 0n

  // Inspect simulated SPL Token / Token-2022 state deltas and sensitive
  // authority instructions (including CPI inner instructions) so malicious
  // token drains or authority takeovers cannot hide behind a "0 SOL" preview.
  const tokenProgramIds = new Set([
    TOKEN_PROGRAM_ID.toBase58(),
    TOKEN_2022_PROGRAM_ID.toBase58()
  ])
  const systemProgramId = SystemProgram.programId.toBase58()
  const parseSplTokenState = (
    ownerProgram: string,
    rawData: Uint8Array | null
  ): { mint: string; owner: string; amount: bigint; delegatePresent: boolean } | null => {
    if (!rawData || !tokenProgramIds.has(ownerProgram) || rawData.byteLength < 109) {
      return null
    }
    const buf = Buffer.from(rawData)
    return {
      mint: new PublicKey(buf.subarray(0, 32)).toBase58(),
      owner: new PublicKey(buf.subarray(32, 64)).toBase58(),
      amount: buf.readBigUInt64LE(64),
      delegatePresent: buf.readUInt32LE(72) !== 0
    }
  }
  const decodeSimAccountBytes = (
    account: NonNullable<typeof simulation.value.accounts>[number] | null | undefined
  ): Uint8Array | null => {
    if (!account) return null
    const data = account.data
    if (Array.isArray(data) && typeof data[0] === 'string') {
      return Buffer.from(data[0], 'base64')
    }
    return null
  }
  const securityWarnings: string[] = []
  if (preAccounts && simulation.value.accounts) {
    for (let i = 1; i < watchedAddresses.length; i += 1) {
      const pre = preAccounts[i]
      if (!pre) continue
      const preSpl = parseSplTokenState(pre.owner.toBase58(), pre.data)
      if (!preSpl || preSpl.owner !== expectedSigner) continue
      const post = simulation.value.accounts[i]
      if (!post || post.lamports === 0) {
        securityWarnings.push(
          `Warning: closes token account ${watchedAddresses[i]} (mint ${preSpl.mint}, prior balance ${preSpl.amount.toString()} atomic units).`
        )
        continue
      }
      const postSpl = parseSplTokenState(post.owner, decodeSimAccountBytes(post))
      if (!postSpl) {
        securityWarnings.push(
          `Warning: modifies ownership/layout of token account ${watchedAddresses[i]} (mint ${preSpl.mint}).`
        )
        continue
      }
      if (postSpl.owner !== expectedSigner) {
        securityWarnings.push(
          `HIGH RISK: transfers ownership of token account ${watchedAddresses[i]} (mint ${preSpl.mint}) to ${postSpl.owner}.`
        )
      }
      if (postSpl.amount < preSpl.amount) {
        securityWarnings.push(
          `Token debit simulated: -${(preSpl.amount - postSpl.amount).toString()} atomic units of mint ${preSpl.mint}.`
        )
      }
      if (!preSpl.delegatePresent && postSpl.delegatePresent) {
        securityWarnings.push(
          `HIGH RISK: grants a token delegate approval on mint ${preSpl.mint}.`
        )
      }
    }
  }
  const inspectInstruction = (programId: string, data: Uint8Array): void => {
    if (tokenProgramIds.has(programId) && data.byteLength > 0) {
      const tag = data[0]
      if (tag === 6) {
        securityWarnings.push(
          'HIGH RISK: contains an SPL SetAuthority instruction that can permanently transfer account control.'
        )
      } else if (tag === 4 || tag === 13) {
        securityWarnings.push(
          'HIGH RISK: contains an SPL Approve instruction granting third-party token spending rights.'
        )
      } else if (tag === 9) {
        securityWarnings.push(
          'Warning: contains an SPL CloseAccount instruction.'
        )
      }
    } else if (programId === systemProgramId && data.byteLength >= 4) {
      const sysTag = Buffer.from(data).readUInt32LE(0)
      if (sysTag === 1 || sysTag === 8) {
        securityWarnings.push(
          'HIGH RISK: contains a SystemProgram Assign instruction that changes account ownership.'
        )
      }
    }
  }
  for (const instruction of instructions) {
    const program = staticKeys[instruction.programIdIndex]?.toBase58()
    if (!program) continue
    try {
      const bytes =
        typeof instruction.data === 'string'
          ? bs58.decode(instruction.data)
          : instruction.data
      inspectInstruction(program, bytes)
    } catch {
      // Ignore unparseable instruction payload.
    }
  }
  for (const group of simulation.value.innerInstructions ?? []) {
    for (const inner of group.instructions ?? []) {
      const candidate = inner as {
        programIdIndex?: number
        programId?: PublicKey | string
        data?: unknown
      }
      const program =
        typeof candidate.programIdIndex === 'number'
          ? staticKeys[candidate.programIdIndex]?.toBase58()
          : typeof candidate.programId === 'string'
            ? candidate.programId
            : candidate.programId?.toBase58()
      if (!program || typeof candidate.data !== 'string') continue
      try {
        inspectInstruction(program, bs58.decode(candidate.data))
      } catch {
        // Ignore unparseable inner instruction data.
      }
    }
  }
  if (
    transaction.message.version === 0 &&
    transaction.message.addressTableLookups.length > 0
  ) {
    securityWarnings.push(
      `Warning: uses ${transaction.message.addressTableLookups.length} Address Lookup Table(s); off-table token accounts may not be fully simulated.`
    )
  }
  const uniqueSecurityWarnings = [...new Set(securityWarnings)]

  const messageBytes = transaction.message.serialize()
  const payloadHash = createHash('sha256')
    .update(draft.serializedTransaction)
    .digest('hex')
  const now = context.now()
  return createPreparedTransaction({
    chainId: 'solana',
    networkId: 'solana',
    operation: 'send',
    createdAtMs: now,
    expiresAtMs: now + SOLANA_PREVIEW_TTL_MS,
    intent: {
      from: expectedSigner,
      to: programIds.length === 1 ? programIds[0] : 'Multiple Solana programs',
      assetId: 'sol',
      amountAtomic: valueDebit.toString(),
      fee: {
        assetId: 'sol',
        amountAtomic: feeLamports.toString(),
        maximum: true
      },
      warnings: [
        ...uniqueSecurityWarnings,
        `Programs: ${programIds.join(', ')}.`,
        `Instructions: ${instructions.length}; message SHA-256: ${createHash('sha256').update(messageBytes).digest('hex')}.`,
        `Wire transaction SHA-256: ${payloadHash}.`,
        'ARX simulated the exact transaction, but unknown program effects must be verified from the listed program IDs.',
        ...(draft.broadcast
          ? ['Approval signs and submits the transaction through ARX.']
          : ['Approval signs only; the dApp receives the signed transaction bytes.'])
      ]
    },
    signing: {
      engine: 'chain-native',
      format: SOLANA_WALLETCONNECT_SIGNING_FORMAT,
      signedFormat: SOLANA_WALLETCONNECT_SIGNED_FORMAT,
      key: signingKey,
      payload: Uint8Array.from(draft.serializedTransaction)
    },
    chainData: {
      recentBlockhash: transaction.message.recentBlockhash,
      programIds,
      instructionCount: instructions.length,
      messageHash: createHash('sha256').update(messageBytes).digest('hex'),
      transactionHash: payloadHash,
      broadcast: draft.broadcast,
      presentation: {
        assetDecimals: SOLANA_DECIMALS,
        feeDecimals: SOLANA_DECIMALS,
        feeSymbol: 'SOL'
      }
    }
  })
}

export function signSolanaPreparedTransaction(
  prepared: PreparedTransaction,
  secret: Uint8Array
): SignedTransaction {
  if (prepared.chainId !== 'solana') {
    throw new ChainAdapterError('chain_mismatch', 'Expected a Solana message')
  }
  if (prepared.signing.format === SOLANA_WALLETCONNECT_SIGNING_FORMAT) {
    let transaction: VersionedTransaction
    try {
      transaction = VersionedTransaction.deserialize(prepared.signing.payload)
    } catch (cause) {
      throw new ChainAdapterError(
        'verification_failed',
        'The reviewed WalletConnect Solana transaction is malformed',
        { cause }
      )
    }
    const { signerIndex, staticKeys } = assertWalletConnectSolanaEnvelope(
      transaction,
      prepared.signing.payload,
      prepared.intent.from
    )
    const signer = keypairFromSolanaSecret(secret)
    try {
      if (
        signer.publicKey.toBase58() !== prepared.intent.from ||
        staticKeys[signerIndex]?.toBase58() !== prepared.intent.from
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'Solana signing key does not match the reviewed WalletConnect signer'
        )
      }
      const originalSignatures = transaction.signatures.map((signature) =>
        Uint8Array.from(signature)
      )
      transaction.sign([signer])
      const message = transaction.message.serialize()
      const signature = transaction.signatures[signerIndex]
      if (
        !signature ||
        isZeroSignature(signature) ||
        !nacl.sign.detached.verify(
          message,
          signature,
          signer.publicKey.toBytes()
        )
      ) {
        throw new ChainAdapterError(
          'signing_failed',
          'Solana WalletConnect transaction did not produce a valid signature'
        )
      }
      for (let index = 0; index < transaction.signatures.length; index += 1) {
        if (index === signerIndex) continue
        if (
          !Buffer.from(transaction.signatures[index]).equals(
            Buffer.from(originalSignatures[index])
          )
        ) {
          throw new ChainAdapterError(
            'verification_failed',
            'Solana signing modified another transaction signer'
          )
        }
      }
      const firstSignature = transaction.signatures[0]
      return {
        chainId: prepared.chainId,
        networkId: prepared.networkId,
        preparedCommitment: prepared.commitment,
        signingPayloadHash: prepared.signing.payloadHash,
        format: prepared.signing.signedFormat,
        encoded: transaction.serialize(),
        ...(
          firstSignature && !isZeroSignature(firstSignature)
            ? { transactionId: bs58.encode(firstSignature) }
            : {}
        )
      }
    } finally {
      signer.secretKey.fill(0)
    }
  }
  if (prepared.signing.format !== 'solana.legacy-message') {
    throw new ChainAdapterError(
      'verification_failed',
      'Unsupported Solana signing payload format'
    )
  }
  const message = Message.from(prepared.signing.payload)
  const transaction = Transaction.populate(message)
  if (
    !Buffer.from(transaction.serializeMessage()).equals(
      Buffer.from(prepared.signing.payload)
    )
  ) {
    throw new ChainAdapterError(
      'verification_failed',
      'Solana message did not round-trip exactly'
    )
  }
  const signer = keypairFromSolanaSecret(secret)
  try {
    if (signer.publicKey.toBase58() !== prepared.intent.from) {
      throw new ChainAdapterError(
        'verification_failed',
        'Solana signing key does not match the prepared fee payer'
      )
    }
    transaction.sign(signer)
    if (!transaction.signature) {
      throw new ChainAdapterError(
        'signing_failed',
        'Solana transaction did not produce a signature'
      )
    }
    const transactionId = bs58.encode(transaction.signature)
    return {
      chainId: prepared.chainId,
      networkId: prepared.networkId,
      preparedCommitment: prepared.commitment,
      signingPayloadHash: prepared.signing.payloadHash,
      format: prepared.signing.signedFormat,
      encoded: transaction.serialize({
        requireAllSignatures: true,
        verifySignatures: true
      }),
      transactionId
    }
  } finally {
    signer.secretKey.fill(0)
  }
}

function preparedLastValidBlockHeight(prepared: PreparedTransaction): number {
  const value = prepared.chainData.lastValidBlockHeight
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new ChainAdapterError(
      'verification_failed',
      'Prepared Solana blockhash lifetime is invalid'
    )
  }
  return Number(value)
}

async function broadcastSolana(
  context: ChainAdapterContext,
  verified: VerifiedPreparedTransaction
): Promise<BroadcastResult> {
  const connection = createSolanaConnection(
    legacyNetworkTransport(context.transport, 'broadcast'),
    verified.prepared.networkId as SolanaWalletNetworkId
  )
  let expectedSignature: string
  if (
    verified.prepared.signing.format ===
    SOLANA_WALLETCONNECT_SIGNING_FORMAT
  ) {
    let original: VersionedTransaction
    let signed: VersionedTransaction
    try {
      original = VersionedTransaction.deserialize(
        verified.prepared.signing.payload
      )
      signed = VersionedTransaction.deserialize(verified.signed.encoded)
    } catch (cause) {
      throw new ChainAdapterError(
        'verification_failed',
        'Signed WalletConnect Solana transaction is malformed',
        { cause }
      )
    }
    const { signerIndex, staticKeys } = assertWalletConnectSolanaEnvelope(
      original,
      verified.prepared.signing.payload,
      verified.prepared.intent.from
    )
    if (
      !Buffer.from(signed.message.serialize()).equals(
        Buffer.from(original.message.serialize())
      ) ||
      signed.signatures.length !== original.signatures.length
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Signed Solana transaction does not match its reviewed message'
      )
    }
    for (let index = 0; index < signed.signatures.length; index += 1) {
      const signature = signed.signatures[index]
      const signerKey = staticKeys[index]
      if (!signature || !signerKey || isZeroSignature(signature)) {
        throw new ChainAdapterError(
          'verification_failed',
          'WalletConnect Solana transaction is missing a required signature'
        )
      }
      if (
        index !== signerIndex &&
        !Buffer.from(signature).equals(Buffer.from(original.signatures[index]))
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'WalletConnect Solana signing changed another signer'
        )
      }
      if (
        !nacl.sign.detached.verify(
          signed.message.serialize(),
          signature,
          signerKey.toBytes()
        )
      ) {
        throw new ChainAdapterError(
          'verification_failed',
          'WalletConnect Solana transaction contains an invalid signature'
        )
      }
    }
    expectedSignature = bs58.encode(signed.signatures[0])
    if (expectedSignature !== verified.signed.transactionId) {
      throw new ChainAdapterError(
        'verification_failed',
        'Signed Solana transaction signature does not match its bytes'
      )
    }
    const validity = await connection.isBlockhashValid(
      signed.message.recentBlockhash,
      { commitment: 'confirmed' }
    )
    if (!validity.value) {
      throw new ChainAdapterError(
        'stale_state',
        'The WalletConnect Solana transaction blockhash has expired'
      )
    }
  } else {
    const transaction = Transaction.from(verified.signed.encoded)
    if (
      !Buffer.from(transaction.serializeMessage()).equals(
        Buffer.from(verified.prepared.signing.payload)
      ) ||
      !transaction.signature ||
      !transaction.verifySignatures()
    ) {
      throw new ChainAdapterError(
        'verification_failed',
        'Signed Solana transaction does not match its previewed message'
      )
    }
    expectedSignature = bs58.encode(transaction.signature)
    if (expectedSignature !== verified.signed.transactionId) {
      throw new ChainAdapterError(
        'verification_failed',
        'Signed Solana transaction signature does not match its bytes'
      )
    }
    const lastValidBlockHeight = preparedLastValidBlockHeight(verified.prepared)
    const blockHeight = safeRpcHeight(
      await connection.getBlockHeight('confirmed'),
      'block height'
    )
    if (blockHeight > lastValidBlockHeight) {
      throw new ChainAdapterError(
        'stale_state',
        'The prepared Solana blockhash has expired'
      )
    }
  }
  try {
    const signature = await connection.sendRawTransaction(
      verified.signed.encoded,
      {
        preflightCommitment: 'confirmed',
        skipPreflight: false,
        maxRetries: 3
      }
    )
    if (signature !== expectedSignature) {
      throw new ChainAdapterError(
        'verification_failed',
        'Solana RPC returned an unexpected transaction signature'
      )
    }
  } catch (broadcastError) {
    try {
      const status = await connection.getSignatureStatus(expectedSignature, {
        searchTransactionHistory: true
      })
      if (!status.value || status.value.err !== null) throw broadcastError
    } catch {
      throw new ChainAdapterError(
        'broadcast_rejected',
        'Solana RPC rejected the prepared transaction',
        {
          chainId: 'solana',
          networkId: verified.prepared.networkId,
          cause: broadcastError
        }
      )
    }
  }
  return {
    transactionId: expectedSignature,
    acceptedAt: new Date(context.now()).toISOString(),
    endpointClass: 'broadcast'
  }
}

export function createSolanaChainAdapter(
  context: ChainAdapterContext,
  options: CreateSolanaChainAdapterOptions = {}
): ChainAdapter {
  const transport = legacyNetworkTransport(context.transport, 'rpc')
  return {
    descriptor: { ...SOLANA_CHAIN_DESCRIPTOR },
    async derivePublicAccount(request) {
      if (request.networkId !== 'solana') {
        throw new ChainAdapterError('unsupported', 'Unsupported Solana network')
      }
      const path = `m/44'/501'/${request.accountIndex}'/0'`
      const derived = await context.deriver.derivePublicAccount({
        chainId: 'solana',
        networkId: request.networkId,
        engine: 'chain-native',
        key: request.key,
        derivationPath: path
      })
      return {
        chainId: 'solana',
        networkId: request.networkId,
        accountId: `${request.key.id}:${request.networkId}`,
        address: derived.address,
        derivationPath: path,
        publicKey: derived.publicKey
          ? Buffer.from(derived.publicKey).toString('hex')
          : undefined,
        metadata: { accountIndex: request.accountIndex }
      }
    },
    async validateAddress(request): Promise<AddressValidation> {
      try {
        const normalizedAddress = new PublicKey(request.address).toBase58()
        return { valid: true, normalizedAddress, networkId: request.networkId }
      } catch {
        return { valid: false, reason: 'Invalid Solana address' }
      }
    },
    async refreshBalances(request): Promise<BalanceSnapshot> {
      const account = solanaAccount(request.account)
      if (request.networkId !== 'solana') {
        throw new ChainAdapterError('unsupported', 'Unsupported Solana network')
      }
      const networkId = request.networkId as SolanaWalletNetworkId
      if (account.networkId !== networkId) {
        throw new ChainAdapterError('chain_mismatch', 'Solana account network mismatch')
      }
      const sharedConnection = createSolanaConnection(transport, networkId)
      const balances = await Promise.all(
        (request.assets ?? []).map(async (assetId) => {
          const token = solanaToken(networkId, assetId, options)
          const decimals = assetId === 'sol' ? SOLANA_DECIMALS : token?.decimals
          if (decimals === undefined) {
            throw new ChainAdapterError(
              'unsupported',
              `${assetId.toUpperCase()} is not configured on Solana`
            )
          }
          let amountAtomic: string
          if (assetId === 'sol') {
            const snapshot = await getSolanaSnapshot(
              transport,
              account.address,
              'sol',
              networkId
            )
            amountAtomic = parseNonnegativeDecimalUnits(
              snapshot.balance,
              SOLANA_DECIMALS
            ).toString()
          } else {
            if (!token) {
              throw new ChainAdapterError(
                'unsupported',
                `${assetId.toUpperCase()} is not configured on Solana`
              )
            }
            const owner = new PublicKey(account.address)
            const mint = new PublicKey(token.mint)
            const expectedAta = getAssociatedTokenAddressSync(mint, owner).toBase58()
            const accounts = await sharedConnection.getParsedTokenAccountsByOwner(
              owner,
              { mint }
            )
            // Only count spendable classic SPL associated token account balance
            // so balance display matches what ARX's SPL send path can spend.
            const spendableAccounts = accounts.value.filter(
              (tokenAccount) =>
                tokenAccount.pubkey.toBase58() === expectedAta &&
                tokenAccount.account.owner.equals(TOKEN_PROGRAM_ID)
            )
            amountAtomic = spendableAccounts
              .reduce((total, tokenAccount) => {
                const data = tokenAccount.account.data as ParsedAccountData
                const amount = data.parsed?.info?.tokenAmount?.amount
                if (typeof amount !== 'string' || !/^(?:0|[1-9][0-9]*)$/u.test(amount)) {
                  throw new ChainAdapterError(
                    'verification_failed',
                    'Solana RPC returned an invalid token balance'
                  )
                }
                return total + BigInt(amount)
              }, 0n)
              .toString()
          }
          return {
            assetId,
            symbol: token?.symbol ?? 'SOL',
            decimals,
            amountAtomic
          }
        })
      )
      return {
        chainId: 'solana',
        networkId,
        accountId: account.accountId,
        observedAt: new Date(context.now()).toISOString(),
        balances
      }
    },
    async refreshHistory(request): Promise<HistorySnapshot> {
      const account = solanaAccount(request.account)
      if (request.networkId !== 'solana') {
        throw new ChainAdapterError('unsupported', 'Unsupported Solana network')
      }
      const networkId = request.networkId as SolanaWalletNetworkId
      if (account.networkId !== networkId) {
        throw new ChainAdapterError('chain_mismatch', 'Solana account network mismatch')
      }
      const history = await loadSolanaHistory(
        createSolanaConnection(transport, networkId),
        account,
        request
      )
      return {
        chainId: 'solana',
        networkId,
        accountId: account.accountId,
        observedAt: new Date(context.now()).toISOString(),
        items: history.items,
        complete: history.complete
      }
    },
    async getReceiveAddress(request): Promise<ReceiveAddress> {
      const account = solanaAccount(request.account)
      if (request.networkId !== 'solana') {
        throw new ChainAdapterError('unsupported', 'Unsupported Solana network')
      }
      if (account.networkId !== request.networkId) {
        throw new ChainAdapterError('chain_mismatch', 'Solana account network mismatch')
      }
      return {
        chainId: 'solana',
        networkId: request.networkId,
        accountId: account.accountId,
        address: account.address,
        derivationPath: account.derivationPath
      }
    },
    previewSend: (request) =>
      prepareSolanaSend(context, request as SolanaSendRequest, options),
    previewSweep: (request) =>
      prepareSolanaSweep(
        context,
        request as ChainSweepRequest<SolanaChainAccount>,
        options
      ),
    broadcastPrepared: (transaction) => broadcastSolana(context, transaction)
  }
}
