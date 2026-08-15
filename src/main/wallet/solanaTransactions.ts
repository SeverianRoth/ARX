import bs58 from 'bs58'
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  Message,
  type ParsedAccountData,
  PublicKey,
  SystemProgram,
  Transaction
} from '@solana/web3.js'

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
  createAssociatedTokenAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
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
    return { items: [], complete: true }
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
  if (decoded.length !== 32 && decoded.length !== 64) {
    throw new Error('Solana secret key must decode to 32 or 64 bytes')
  }
  return Buffer.from(decoded)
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
    const destinationAccount = getAssociatedTokenAddressSync(mint, recipient)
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
      rentLamports = exactRpcInteger(
        await connection.getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_SIZE),
        'token-account rent'
      )
      transaction.add(
        createAssociatedTokenAccountInstruction(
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
    transaction.instructions.length > 1 ? 300_000 : 200_000
  )
  let priorityMicroLamports = 0
  try {
    const samples = await connection.getRecentPrioritizationFees()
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

export function signSolanaPreparedTransaction(
  prepared: PreparedTransaction,
  secret: Uint8Array
): SignedTransaction {
  if (
    prepared.chainId !== 'solana' ||
    prepared.signing.format !== 'solana.legacy-message'
  ) {
    throw new ChainAdapterError('chain_mismatch', 'Expected a Solana message')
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
  const expectedSignature = bs58.encode(transaction.signature)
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
            const accounts = await createSolanaConnection(
              transport,
              networkId
            ).getParsedTokenAccountsByOwner(owner, { mint })
            amountAtomic = accounts.value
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
