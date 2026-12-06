import { createHash, randomUUID } from 'node:crypto'

import bs58 from 'bs58'
import { BorshInstructionCoder } from '@coral-xyz/anchor'
import {
  ACCOUNT_SIZE,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  decodeCloseAccountInstruction,
  decodeInitializeAccount2Instruction,
  decodeInitializeAccount3Instruction,
  decodeInitializeAccountInstruction,
  decodeSyncNativeInstruction,
  decodeTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  TokenInstruction,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  unpackAccount
} from '@solana/spl-token'
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  PublicKey,
  SendTransactionError,
  SystemInstruction,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  VersionedTransaction,
  type Connection,
  type Signer,
  type TransactionInstruction
} from '@solana/web3.js'
import { WHIRLPOOL_IDL } from '@orca-so/whirlpools-sdk'
import { formatUnits } from 'ethers'

import type {
  SolanaSwapExecutionCheckpoint,
  SwapCapabilities,
  SwapHistoryItem,
  SwapQuote,
  SwapQuoteRequest,
  SwapTransactionResult,
  WalletPublicProfile
} from '../../shared/wallet'
import type { NetworkTransport } from '../network/transport'
import { parseDecimalUnits } from '../wallet/amounts'
import { deriveSolanaKeypair } from '../wallet/derivation'
import type { PublicStateStore } from '../wallet/publicStateStore'
import {
  createSolanaConnection,
  isRetryableSolanaRpcError
} from '../wallet/solanaRpc'
import { selectSolanaPriorityMicroLamports } from '../wallet/solanaTransactions'
import { OrcaWhirlpoolAdapter } from './orcaWhirlpoolAdapter'
import { RaydiumSwapAdapter } from './raydiumAdapter'
import {
  SOLANA_SWAP_ASSETS,
  getSolanaSwapAsset,
  type SolanaSwapAsset
} from './solanaSwapConfig'
import type {
  PreparedSolanaVenueSwap,
  SolanaArxFeePlan,
  SolanaSwapProviderId,
  SolanaSwapVenueAdapter,
  SolanaVenueQuote
} from './solanaSwapTypes'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS,
  proportionalFeeAtomic,
  splitProportionalFeeAtomic
} from '../../shared/arxFees'
import {
  applySlippage,
  formatSwapRate,
  suggestAutoSlippageBasisPoints
} from './uniswapV3Math'

const QUOTE_TTL_MS = 45_000
const QUOTE_CONSTRUCTION_TIMEOUT_MS = 25_000
const QUOTE_RPC_REQUEST_TIMEOUT_MS = 12_000
const PREPARED_TTL_MS = 90_000
const CONFIRMATION_TIMEOUT_MS = 90_000
const MAX_COMPUTE_UNITS = 1_400_000
const MAX_PRIORITY_MICROLAMPORTS = 1_000_000
const ARX_NATIVE_FEE_COMPUTE_UNITS = 10_000
const ARX_TOKEN_FEE_COMPUTE_UNITS = 20_000
const ARX_TOKEN_ACCOUNT_CREATE_COMPUTE_UNITS = 35_000
const RAYDIUM_AMM_V4_PROGRAM_ID =
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8'
const RAYDIUM_CLMM_PROGRAM_ID =
  'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK'
const RAYDIUM_CPMM_PROGRAM_ID =
  'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C'
const RAYDIUM_ROUTER_PROGRAM_ID =
  'routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS'
const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
const ORCA_WHIRLPOOL_PROGRAM_IDS = new Set([
  'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
  'iwhrLHdsgrvmnwU8GF2FSmyabSMjfHwFGJAX2ufJ3ZN'
])
const ORCA_INSTRUCTION_CODER = new BorshInstructionCoder(WHIRLPOOL_IDL)
const RAYDIUM_POOL_PROGRAM_IDS = new Set([
  RAYDIUM_AMM_V4_PROGRAM_ID,
  RAYDIUM_CLMM_PROGRAM_ID,
  RAYDIUM_CPMM_PROGRAM_ID
])
const WRAPPED_SOL_MINT = (() => {
  const mint = SOLANA_SWAP_ASSETS.find((asset) => asset.native)?.mint
  if (!mint) throw new Error('Wrapped SOL is not configured')
  return mint
})()

interface InternalSolanaQuote {
  readonly publicQuote: SwapQuote
  readonly owner: string
  readonly venueQuote: SolanaVenueQuote
  readonly amountOutMinimum: bigint
  readonly priorityFeeLamports: number
  readonly permanentRentLamports: bigint
  readonly arxFee: SolanaArxFeePlan
}

function assertSlippage(request: SwapQuoteRequest): void {
  if (
    !['auto', 'custom'].includes(request.slippage.mode) ||
    !Number.isInteger(request.slippage.basisPoints) ||
    request.slippage.basisPoints < 1 ||
    request.slippage.basisPoints > 5_000
  ) {
    throw new Error('Slippage must be between 0.01% and 50%')
  }
}

function exactRpcInteger(value: number, label: string): bigint {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Solana RPC returned an invalid ${label}`)
  }
  return BigInt(value)
}

async function nativeTreasuryRentTopUp(
  connection: Pick<
    Connection,
    'getAccountInfo' | 'getMinimumBalanceForRentExemption'
  >,
  treasury: PublicKey
): Promise<bigint> {
  const [account, minimum] = await Promise.all([
    connection.getAccountInfo(treasury, 'confirmed'),
    connection
      .getMinimumBalanceForRentExemption(0, 'confirmed')
      .then((value) => exactRpcInteger(value, 'native treasury rent'))
  ])
  if (
    account &&
    (account.executable ||
      !account.owner.equals(SystemProgram.programId) ||
      account.data.length !== 0)
  ) {
    throw new Error('ARX native SOL treasury account is unusable')
  }
  const current = account
    ? exactRpcInteger(account.lamports, 'native treasury balance')
    : 0n
  return current < minimum ? minimum - current : 0n
}

function explorerUrl(signature: string): string {
  return `https://solscan.io/tx/${encodeURIComponent(signature)}`
}

function signatureOf(transaction: Transaction): string {
  if (!transaction.signature) throw new Error('Signed Solana swap has no signature')
  return bs58.encode(transaction.signature)
}

export async function createSolanaArxFeePlan(
  connection: Connection,
  fromAsset: SolanaSwapAsset,
  grossAmountIn: bigint
): Promise<SolanaArxFeePlan> {
  const feeAmount = proportionalFeeAtomic(
    grossAmountIn,
    ARX_SWAP_FEE_BASIS_POINTS
  )
  if (feeAmount <= 0n || feeAmount >= grossAmountIn) {
    throw new Error('Amount is too small for the ARX swap fee')
  }
  const treasury = new PublicKey(ARX_PUBLIC_TREASURY_ADDRESSES.solana)
  if (fromAsset.native) {
    const treasuryRentTopUpLamports = await nativeTreasuryRentTopUp(
      connection,
      treasury
    )
    return {
      basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
      grossAmountIn,
      feeAmount,
      treasuryAddress: treasury.toBase58(),
      ...(treasuryRentTopUpLamports > 0n
        ? { treasuryRentTopUpLamports }
        : {}),
      createTreasuryTokenAccount: false
    }
  }
  const treasuryTokenAccount = getAssociatedTokenAddressSync(
    fromAsset.mint,
    treasury,
    false,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID
  )
  const accountInfo = await connection.getAccountInfo(
    treasuryTokenAccount,
    'confirmed'
  )
  if (accountInfo) {
    let account: ReturnType<typeof unpackAccount>
    try {
      account = unpackAccount(
        treasuryTokenAccount,
        accountInfo,
        TOKEN_PROGRAM_ID
      )
    } catch (error) {
      throw new Error('ARX treasury token account is invalid', { cause: error })
    }
    if (
      !account.mint.equals(fromAsset.mint) ||
      !account.owner.equals(treasury) ||
      !account.isInitialized ||
      account.isFrozen
    ) {
      throw new Error('ARX treasury token account is unusable')
    }
  }
  return {
    basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
    grossAmountIn,
    feeAmount,
    treasuryAddress: treasury.toBase58(),
    treasuryTokenAccount: treasuryTokenAccount.toBase58(),
    createTreasuryTokenAccount: accountInfo === null
  }
}

function arxFeeComputeUnits(plan: SolanaArxFeePlan): number {
  return plan.treasuryTokenAccount
    ? ARX_TOKEN_FEE_COMPUTE_UNITS +
        (plan.createTreasuryTokenAccount
          ? ARX_TOKEN_ACCOUNT_CREATE_COMPUTE_UNITS
          : 0)
    : ARX_NATIVE_FEE_COMPUTE_UNITS
}

export function attachSolanaArxFee(
  prepared: PreparedSolanaVenueSwap,
  plan: SolanaArxFeePlan
): PreparedSolanaVenueSwap {
  const owner = new PublicKey(prepared.owner)
  const treasury = new PublicKey(plan.treasuryAddress)
  const instructions: TransactionInstruction[] = []
  if (prepared.fromAsset.native) {
    instructions.push(
      SystemProgram.transfer({
        fromPubkey: owner,
        toPubkey: treasury,
        lamports:
          plan.feeAmount + (plan.treasuryRentTopUpLamports ?? 0n)
      })
    )
  } else {
    if (!plan.treasuryTokenAccount) {
      throw new Error('Token-denominated ARX fee omits its treasury account')
    }
    const treasuryTokenAccount = new PublicKey(plan.treasuryTokenAccount)
    if (plan.createTreasuryTokenAccount) {
      instructions.push(
        createAssociatedTokenAccountIdempotentInstruction(
          owner,
          treasuryTokenAccount,
          treasury,
          prepared.fromAsset.mint,
          TOKEN_PROGRAM_ID,
          ASSOCIATED_TOKEN_PROGRAM_ID
        )
      )
    }
    instructions.push(
      createTransferCheckedInstruction(
        getAssociatedTokenAddressSync(
          prepared.fromAsset.mint,
          owner,
          false,
          TOKEN_PROGRAM_ID,
          ASSOCIATED_TOKEN_PROGRAM_ID
        ),
        prepared.fromAsset.mint,
        treasuryTokenAccount,
        owner,
        plan.feeAmount,
        prepared.fromAsset.decimals,
        [],
        TOKEN_PROGRAM_ID
      )
    )
  }
  const firstNonCompute = prepared.transaction.instructions.findIndex(
    (instruction) => !instruction.programId.equals(ComputeBudgetProgram.programId)
  )
  prepared.transaction.instructions.splice(
    firstNonCompute < 0
      ? prepared.transaction.instructions.length
      : firstNonCompute,
    0,
    ...instructions
  )
  return { ...prepared, arxFee: plan }
}

function preparedCommitment(value: {
  readonly prepared: PreparedSolanaVenueSwap
  readonly quoteSlot: number
}): string {
  const message = value.prepared.transaction.serializeMessage().toString('base64')
  const canonical = JSON.stringify({
    providerId: value.prepared.providerId,
    deploymentId: value.prepared.deploymentId,
    owner: value.prepared.owner,
    inputMint: value.prepared.fromAsset.mint.toBase58(),
    outputMint: value.prepared.toAsset.mint.toBase58(),
    amountIn: value.prepared.amountIn.toString(),
    amountOutMinimum: value.prepared.amountOutMinimum.toString(),
    arxFee: value.prepared.arxFee
      ? {
          basisPoints: value.prepared.arxFee.basisPoints,
          grossAmountIn: value.prepared.arxFee.grossAmountIn.toString(),
          feeAmount: value.prepared.arxFee.feeAmount.toString(),
          treasuryAddress: value.prepared.arxFee.treasuryAddress,
          treasuryRentTopUpLamports:
            value.prepared.arxFee.treasuryRentTopUpLamports?.toString(),
          treasuryTokenAccount:
            value.prepared.arxFee.treasuryTokenAccount,
          createTreasuryTokenAccount:
            value.prepared.arxFee.createTreasuryTokenAccount
        }
      : undefined,
    poolAddresses: value.prepared.route.poolAddresses,
    programIds: value.prepared.route.programIds,
    aToB: value.prepared.route.aToB,
    aToBByHop: value.prepared.route.aToBByHop,
    intermediateMint: value.prepared.route.intermediateMint,
    tickArrayAddressesByHop: value.prepared.route.tickArrayAddressesByHop,
    oracleAddresses: value.prepared.route.oracleAddresses,
    poolVaultAddresses: value.prepared.route.poolVaultAddresses,
    sqrtPriceLimits: value.prepared.route.sqrtPriceLimits,
    associatedTokenAccountMints:
      value.prepared.route.associatedTokenAccountMints,
    temporaryWrappedSol: value.prepared.route.temporaryWrappedSol,
    quoteSlot: value.quoteSlot,
    computeUnitEstimate: value.prepared.computeUnitEstimate,
    blockhash: value.prepared.blockhash,
    lastValidBlockHeight: value.prepared.lastValidBlockHeight,
    message
  })
  return `0x${createHash('sha256').update(canonical).digest('hex')}`
}

function programIdsForProvider(
  providerId: SolanaSwapProviderId,
  routeProgramIds: readonly string[]
): Set<string> {
  const admittedPoolPrograms =
    providerId === 'raydium'
      ? RAYDIUM_POOL_PROGRAM_IDS
      : ORCA_WHIRLPOOL_PROGRAM_IDS
  for (const programId of routeProgramIds) {
    if (!admittedPoolPrograms.has(programId)) {
      throw new Error(`Solana quote names an unadmitted ${providerId} program`)
    }
  }
  const programs = new Set(routeProgramIds)
  if (providerId === 'raydium') {
    programs.add(RAYDIUM_ROUTER_PROGRAM_ID)
  }
  return programs
}

interface ComputeBudgetValidation {
  readonly kind: 'limit' | 'price'
  readonly value: number | bigint
}

function validateComputeBudgetInstruction(
  instruction: TransactionInstruction
): ComputeBudgetValidation {
  const kind = ComputeBudgetInstruction.decodeInstructionType(instruction)
  if (kind === 'SetComputeUnitLimit') {
    const { units } = ComputeBudgetInstruction.decodeSetComputeUnitLimit(
      instruction
    )
    if (!Number.isSafeInteger(units) || units < 1 || units > MAX_COMPUTE_UNITS) {
      throw new Error('Solana swap requested an invalid compute-unit limit')
    }
    return { kind: 'limit', value: units }
  }
  if (kind === 'SetComputeUnitPrice') {
    const { microLamports } = ComputeBudgetInstruction.decodeSetComputeUnitPrice(
      instruction
    )
    if (
      microLamports < 0n ||
      microLamports > BigInt(MAX_PRIORITY_MICROLAMPORTS)
    ) {
      throw new Error('Solana swap requested an excessive priority fee')
    }
    return { kind: 'price', value: microLamports }
  }
  throw new Error(`Solana swap contains unadmitted compute instruction ${kind}`)
}

function validateSystemInstruction(
  instruction: TransactionInstruction,
  owner: PublicKey,
  auxiliarySignerKeys: ReadonlySet<string>,
  fromAsset: SolanaSwapAsset,
  temporaryWrappedSol: boolean,
  amountIn: bigint,
  temporaryAccountRentLamports: bigint
): string {
  const kind = SystemInstruction.decodeInstructionType(instruction)
  if (!temporaryWrappedSol) {
    throw new Error('This route cannot create a temporary SOL account')
  }
  if (temporaryAccountRentLamports <= 0n) {
    throw new Error('Temporary wrapped-SOL rent was not independently verified')
  }
  const expectedLamports =
    temporaryAccountRentLamports + (fromAsset.native ? amountIn : 0n)
  if (kind === 'Create') {
    const decoded = SystemInstruction.decodeCreateAccount(instruction)
    if (
      !decoded.fromPubkey.equals(owner) ||
      !auxiliarySignerKeys.has(decoded.newAccountPubkey.toBase58()) ||
      !decoded.programId.equals(TOKEN_PROGRAM_ID) ||
      decoded.space !== ACCOUNT_SIZE ||
      BigInt(decoded.lamports) !== expectedLamports
    ) {
      throw new Error('Solana swap contains an unsafe temporary-account creation')
    }
    return decoded.newAccountPubkey.toBase58()
  }
  if (kind === 'CreateWithSeed') {
    const decoded = SystemInstruction.decodeCreateWithSeed(instruction)
    const derived = new PublicKey(
      createHash('sha256')
        .update(
          Buffer.concat([
            decoded.basePubkey.toBuffer(),
            Buffer.from(decoded.seed),
            decoded.programId.toBuffer()
          ])
        )
        .digest()
    )
    if (
      !decoded.fromPubkey.equals(owner) ||
      !decoded.basePubkey.equals(owner) ||
      !derived.equals(decoded.newAccountPubkey) ||
      !decoded.programId.equals(TOKEN_PROGRAM_ID) ||
      decoded.space !== ACCOUNT_SIZE ||
      BigInt(decoded.lamports) !== expectedLamports
    ) {
      throw new Error('Solana swap contains an unsafe seeded account creation')
    }
    return decoded.newAccountPubkey.toBase58()
  }
  throw new Error(`Solana swap contains unadmitted system instruction ${kind}`)
}

type TemporaryTokenOperation = 'initialize' | 'sync' | 'close'

function validateTokenInstruction(
  instruction: TransactionInstruction,
  owner: PublicKey,
  temporaryAccountKeys: ReadonlySet<string>,
  prepared: PreparedSolanaVenueSwap
):
  | { readonly kind: 'temporary'; readonly account: string; readonly operation: TemporaryTokenOperation }
  | { readonly kind: 'arx-fee' } {
  const assertTemporary = (account: PublicKey): string => {
    const address = account.toBase58()
    if (!temporaryAccountKeys.has(address)) {
      throw new Error('Standalone token operation targets a non-temporary account')
    }
    return address
  }
  const discriminator = instruction.data[0] as TokenInstruction
  if (discriminator === TokenInstruction.InitializeAccount) {
    const decoded = decodeInitializeAccountInstruction(
      instruction,
      TOKEN_PROGRAM_ID
    )
    if (
      !decoded.keys.mint.pubkey?.equals(WRAPPED_SOL_MINT) ||
      !decoded.keys.owner.pubkey.equals(owner)
    ) {
      throw new Error('Temporary token account is not owner-bound wrapped SOL')
    }
    return {
      kind: 'temporary',
      account: assertTemporary(decoded.keys.account.pubkey),
      operation: 'initialize'
    }
  }
  if (discriminator === TokenInstruction.InitializeAccount2) {
    const decoded = decodeInitializeAccount2Instruction(
      instruction,
      TOKEN_PROGRAM_ID
    )
    if (
      !decoded.keys.mint.pubkey?.equals(WRAPPED_SOL_MINT) ||
      !decoded.data.owner.equals(owner)
    ) {
      throw new Error('Temporary token account is not owner-bound wrapped SOL')
    }
    return {
      kind: 'temporary',
      account: assertTemporary(decoded.keys.account.pubkey),
      operation: 'initialize'
    }
  }
  if (discriminator === TokenInstruction.InitializeAccount3) {
    const decoded = decodeInitializeAccount3Instruction(
      instruction,
      TOKEN_PROGRAM_ID
    )
    if (
      !decoded.keys.mint.pubkey?.equals(WRAPPED_SOL_MINT) ||
      !decoded.data.owner.equals(owner)
    ) {
      throw new Error('Temporary token account is not owner-bound wrapped SOL')
    }
    return {
      kind: 'temporary',
      account: assertTemporary(decoded.keys.account.pubkey),
      operation: 'initialize'
    }
  }
  if (discriminator === TokenInstruction.SyncNative) {
    const decoded = decodeSyncNativeInstruction(instruction, TOKEN_PROGRAM_ID)
    return {
      kind: 'temporary',
      account: assertTemporary(decoded.keys.account.pubkey),
      operation: 'sync'
    }
  }
  if (discriminator === TokenInstruction.CloseAccount) {
    const decoded = decodeCloseAccountInstruction(
      instruction,
      TOKEN_PROGRAM_ID
    )
    if (
      !decoded.keys.destination.pubkey.equals(owner) ||
      !decoded.keys.authority.pubkey.equals(owner) ||
      !decoded.keys.authority.isSigner ||
      decoded.keys.multiSigners.length !== 0
    ) {
      throw new Error('Temporary wrapped-SOL cleanup does not return rent to owner')
    }
    return {
      kind: 'temporary',
      account: assertTemporary(decoded.keys.account.pubkey),
      operation: 'close'
    }
  }
  if (discriminator === TokenInstruction.TransferChecked) {
    const fee = prepared.arxFee
    if (!fee || prepared.fromAsset.native || !fee.treasuryTokenAccount) {
      throw new Error('Unexpected token-denominated ARX fee instruction')
    }
    const decoded = decodeTransferCheckedInstruction(
      instruction,
      TOKEN_PROGRAM_ID
    )
    const expectedSource = getAssociatedTokenAddressSync(
      prepared.fromAsset.mint,
      owner,
      false,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID
    )
    if (
      !decoded.keys.source.pubkey.equals(expectedSource) ||
      !decoded.keys.mint.pubkey.equals(prepared.fromAsset.mint) ||
      decoded.keys.destination.pubkey.toBase58() !== fee.treasuryTokenAccount ||
      !decoded.keys.owner.pubkey.equals(owner) ||
      !decoded.keys.owner.isSigner ||
      decoded.keys.multiSigners.length !== 0 ||
      decoded.data.amount !== fee.feeAmount ||
      decoded.data.decimals !== prepared.fromAsset.decimals
    ) {
      throw new Error('Solana ARX token fee does not match the reviewed split')
    }
    return { kind: 'arx-fee' }
  }
  throw new Error('Solana swap contains an unexpected standalone token operation')
}

function validateAssociatedTokenInstruction(
  instruction: TransactionInstruction,
  owner: PublicKey,
  allowedMints: ReadonlySet<string>
): string {
  const validData =
    instruction.data.length === 0 ||
    (instruction.data.length === 1 && instruction.data[0] === 1)
  if (!validData || (instruction.keys.length !== 6 && instruction.keys.length !== 7)) {
    throw new Error('Solana swap contains an unexpected associated-token operation')
  }
  const [payer, associated, tokenOwner, mint, systemProgram, tokenProgram, rent] =
    instruction.keys
  const knownMint = SOLANA_SWAP_ASSETS.find((asset) =>
    asset.mint.equals(mint.pubkey)
  )
  const expectedAddress = knownMint
    ? getAssociatedTokenAddressSync(
        knownMint.mint,
        owner,
        false,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    : undefined
  if (
    !knownMint ||
    knownMint.native ||
    !allowedMints.has(knownMint.mint.toBase58()) ||
    !payer.pubkey.equals(owner) ||
    !payer.isSigner ||
    !payer.isWritable ||
    !associated.pubkey.equals(expectedAddress!) ||
    !associated.isWritable ||
    !tokenOwner.pubkey.equals(owner) ||
    !systemProgram.pubkey.equals(SystemProgram.programId) ||
    !tokenProgram.pubkey.equals(TOKEN_PROGRAM_ID) ||
    (rent !== undefined && !rent.pubkey.equals(SYSVAR_RENT_PUBKEY))
  ) {
    throw new Error('Associated-token creation is not bound to this wallet')
  }
  return associated.pubkey.toBase58()
}

function validateArxTreasuryTokenAccountInstruction(
  instruction: TransactionInstruction,
  owner: PublicKey,
  prepared: PreparedSolanaVenueSwap
): string {
  const fee = prepared.arxFee
  if (
    !fee ||
    prepared.fromAsset.native ||
    !fee.createTreasuryTokenAccount ||
    !fee.treasuryTokenAccount ||
    instruction.data.length !== 1 ||
    instruction.data[0] !== 1 ||
    (instruction.keys.length !== 6 && instruction.keys.length !== 7)
  ) {
    throw new Error('Solana swap contains an unexpected treasury account creation')
  }
  const [payer, associated, tokenOwner, mint, systemProgram, tokenProgram, rent] =
    instruction.keys
  if (
    !payer.pubkey.equals(owner) ||
    !payer.isSigner ||
    !payer.isWritable ||
    associated.pubkey.toBase58() !== fee.treasuryTokenAccount ||
    !associated.isWritable ||
    tokenOwner.pubkey.toBase58() !== fee.treasuryAddress ||
    !mint.pubkey.equals(prepared.fromAsset.mint) ||
    !systemProgram.pubkey.equals(SystemProgram.programId) ||
    !tokenProgram.pubkey.equals(TOKEN_PROGRAM_ID) ||
    (rent !== undefined && !rent.pubkey.equals(SYSVAR_RENT_PUBKEY))
  ) {
    throw new Error('ARX treasury token-account creation changed after review')
  }
  return associated.pubkey.toBase58()
}

function validateArxNativeFeeInstruction(
  instruction: TransactionInstruction,
  owner: PublicKey,
  prepared: PreparedSolanaVenueSwap
): void {
  const fee = prepared.arxFee
  if (!fee || !prepared.fromAsset.native) {
    throw new Error('Unexpected native-denominated ARX fee instruction')
  }
  const decoded = SystemInstruction.decodeTransfer(instruction)
  if (
    !decoded.fromPubkey.equals(owner) ||
    decoded.toPubkey.toBase58() !== fee.treasuryAddress ||
    BigInt(decoded.lamports) !==
      fee.feeAmount + (fee.treasuryRentTopUpLamports ?? 0n)
  ) {
    throw new Error('Solana ARX native fee does not match the reviewed split')
  }
}

function assertSolanaArxFeePlan(prepared: PreparedSolanaVenueSwap): void {
  const fee = prepared.arxFee
  if (
    !fee ||
    fee.basisPoints !== ARX_SWAP_FEE_BASIS_POINTS ||
    fee.treasuryAddress !== ARX_PUBLIC_TREASURY_ADDRESSES.solana ||
    fee.grossAmountIn !== prepared.amountIn + fee.feeAmount ||
    fee.feeAmount !==
      proportionalFeeAtomic(
        fee.grossAmountIn,
        ARX_SWAP_FEE_BASIS_POINTS
      )
  ) {
    throw new Error('Prepared Solana swap has an invalid ARX fee plan')
  }
  if (prepared.fromAsset.native) {
    if (fee.treasuryTokenAccount || fee.createTreasuryTokenAccount) {
      throw new Error('Native SOL fee cannot use a token treasury account')
    }
    if ((fee.treasuryRentTopUpLamports ?? 0n) < 0n) {
      throw new Error('Native SOL fee has an invalid treasury rent top-up')
    }
    return
  }
  if ((fee.treasuryRentTopUpLamports ?? 0n) !== 0n) {
    throw new Error('Token-denominated ARX fee cannot fund native treasury rent')
  }
  const expected = getAssociatedTokenAddressSync(
    prepared.fromAsset.mint,
    new PublicKey(fee.treasuryAddress),
    false,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID
  ).toBase58()
  if (fee.treasuryTokenAccount !== expected) {
    throw new Error('Prepared Solana token fee targets the wrong treasury account')
  }
}

function anchorDiscriminator(name: string): Buffer {
  return createHash('sha256').update(`global:${name}`).digest().subarray(0, 8)
}

function exactU64(data: Buffer, offset: number, label: string): bigint {
  if (data.length < offset + 8) {
    throw new Error(`Solana venue instruction omits ${label}`)
  }
  return data.readBigUInt64LE(offset)
}

function requiredKey(
  instruction: TransactionInstruction,
  index: number,
  label: string
): PublicKey {
  const key = instruction.keys[index]
  if (!key) throw new Error(`Solana venue instruction omits ${label}`)
  return key.pubkey
}

function canonicalTokenAccount(
  asset: SolanaSwapAsset,
  owner: PublicKey,
  temporaryAccountKeys: ReadonlySet<string>
): PublicKey {
  if (asset.native) {
    if (temporaryAccountKeys.size !== 1) {
      throw new Error('Native SOL route has no unique wrapped-SOL account')
    }
    return new PublicKey([...temporaryAccountKeys][0])
  }
  return getAssociatedTokenAddressSync(
    asset.mint,
    owner,
    false,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID
  )
}

function assertPosition(
  instruction: TransactionInstruction,
  index: number,
  expected: PublicKey,
  label: string
): void {
  if (!requiredKey(instruction, index, label).equals(expected)) {
    throw new Error(`Solana venue instruction changed its ${label}`)
  }
}

function assertExactMeta(
  instruction: TransactionInstruction,
  index: number,
  expected: PublicKey,
  label: string,
  writable: boolean,
  signer: boolean
): void {
  const meta = instruction.keys[index]
  if (
    !meta ||
    !meta.pubkey.equals(expected) ||
    meta.isWritable !== writable ||
    meta.isSigner !== signer
  ) {
    throw new Error(`Orca two-hop changed its ${label}`)
  }
}

interface DecodedOrcaTwoHop {
  readonly amount?: { toString(radix?: number): string }
  readonly other_amount_threshold?: { toString(radix?: number): string }
  readonly amount_specified_is_input?: boolean
  readonly a_to_b_one?: boolean
  readonly a_to_b_two?: boolean
  readonly sqrt_price_limit_one?: { toString(radix?: number): string }
  readonly sqrt_price_limit_two?: { toString(radix?: number): string }
  readonly remaining_accounts_info?: {
    readonly slices?: readonly {
      readonly accounts_type?: Readonly<Record<string, unknown>>
      readonly length?: number
    }[]
  } | null
}

function validateOrcaTwoHopInstruction(
  instruction: TransactionInstruction,
  prepared: PreparedSolanaVenueSwap,
  owner: PublicKey,
  sourceToken: PublicKey,
  destinationToken: PublicKey
): void {
  const directions = prepared.route.aToBByHop
  const intermediateMint = prepared.route.intermediateMint
  const tickArrays = prepared.route.tickArrayAddressesByHop
  const oracles = prepared.route.oracleAddresses
  const vaults = prepared.route.poolVaultAddresses
  const sqrtPriceLimits = prepared.route.sqrtPriceLimits
  if (
    prepared.route.poolAddresses.length !== 2 ||
    prepared.route.programIds.length !== 2 ||
    prepared.route.aToB !== undefined ||
    directions?.length !== 2 ||
    !intermediateMint ||
    tickArrays?.length !== 2 ||
    tickArrays.some((hop) => hop.length < 3 || hop.length > 6) ||
    oracles?.length !== 2 ||
    vaults?.length !== 4 ||
    sqrtPriceLimits?.length !== 2
  ) {
    throw new Error('Orca two-hop route metadata is incomplete')
  }
  const decoded = ORCA_INSTRUCTION_CODER.decode(instruction.data)
  if (!decoded || decoded.name !== 'two_hop_swap_v2') {
    throw new Error('Orca two-hop instruction is not two_hop_swap_v2')
  }
  const data = decoded.data as DecodedOrcaTwoHop
  if (
    BigInt(String(data.amount)) !== prepared.amountIn ||
    BigInt(String(data.other_amount_threshold)) !==
      prepared.amountOutMinimum ||
    data.amount_specified_is_input !== true ||
    data.a_to_b_one !== directions[0] ||
    data.a_to_b_two !== directions[1] ||
    BigInt(String(data.sqrt_price_limit_one)) !==
      BigInt(sqrtPriceLimits[0]) ||
    BigInt(String(data.sqrt_price_limit_two)) !==
      BigInt(sqrtPriceLimits[1])
  ) {
    throw new Error('Orca two-hop instruction changed its exact quote bounds')
  }

  const firstSupplemental = tickArrays[0].slice(3)
  const secondSupplemental = tickArrays[1].slice(3)
  const expectedSlices = [
    ...(firstSupplemental.length
      ? [
          {
            variant: 'SupplementalTickArraysOne',
            length: firstSupplemental.length
          }
        ]
      : []),
    ...(secondSupplemental.length
      ? [
          {
            variant: 'SupplementalTickArraysTwo',
            length: secondSupplemental.length
          }
        ]
      : [])
  ]
  const actualSlices = data.remaining_accounts_info?.slices ?? []
  if (
    actualSlices.length !== expectedSlices.length ||
    actualSlices.some((slice, index) => {
      const variants = Object.keys(slice.accounts_type ?? {})
      return (
        variants.length !== 1 ||
        variants[0] !== expectedSlices[index]?.variant ||
        slice.length !== expectedSlices[index]?.length
      )
    })
  ) {
    throw new Error('Orca two-hop contains unadmitted remaining accounts')
  }

  const pools = prepared.route.poolAddresses.map(
    (address) => new PublicKey(address)
  )
  const mints = [
    prepared.fromAsset.mint,
    new PublicKey(intermediateMint),
    prepared.toAsset.mint
  ]
  assertExactMeta(instruction, 0, pools[0], 'first pool', true, false)
  assertExactMeta(instruction, 1, pools[1], 'second pool', true, false)
  mints.forEach((mint, index) =>
    assertExactMeta(
      instruction,
      2 + index,
      mint,
      `${['input', 'intermediate', 'output'][index]} mint`,
      false,
      false
    )
  )
  for (let index = 5; index <= 7; index += 1) {
    assertExactMeta(
      instruction,
      index,
      TOKEN_PROGRAM_ID,
      'classic token program',
      false,
      false
    )
  }
  assertExactMeta(
    instruction,
    8,
    sourceToken,
    'owner input token account',
    true,
    false
  )
  vaults.forEach((vault, index) =>
    assertExactMeta(
      instruction,
      9 + index,
      new PublicKey(vault),
      `pool vault ${index + 1}`,
      true,
      false
    )
  )
  assertExactMeta(
    instruction,
    13,
    destinationToken,
    'owner output token account',
    true,
    false
  )
  assertExactMeta(instruction, 14, owner, 'owner authority', false, true)
  tickArrays[0].slice(0, 3).forEach((address, index) =>
    assertExactMeta(
      instruction,
      15 + index,
      new PublicKey(address),
      `first-hop tick array ${index + 1}`,
      true,
      false
    )
  )
  tickArrays[1].slice(0, 3).forEach((address, index) =>
    assertExactMeta(
      instruction,
      18 + index,
      new PublicKey(address),
      `second-hop tick array ${index + 1}`,
      true,
      false
    )
  )
  oracles.forEach((oracle, index) =>
    assertExactMeta(
      instruction,
      21 + index,
      new PublicKey(oracle),
      `hop ${index + 1} oracle`,
      true,
      false
    )
  )
  assertExactMeta(
    instruction,
    23,
    new PublicKey(MEMO_PROGRAM_ID),
    'memo program',
    false,
    false
  )
  const supplemental = [...firstSupplemental, ...secondSupplemental]
  if (instruction.keys.length !== 24 + supplemental.length) {
    throw new Error('Orca two-hop has an unexpected account count')
  }
  supplemental.forEach((address, index) =>
    assertExactMeta(
      instruction,
      24 + index,
      new PublicKey(address),
      `supplemental tick array ${index + 1}`,
      true,
      false
    )
  )
}

function validateVenueInstruction(
  instruction: TransactionInstruction,
  prepared: PreparedSolanaVenueSwap,
  owner: PublicKey,
  temporaryAccountKeys: ReadonlySet<string>
): void {
  const programId = instruction.programId.toBase58()
  const data = Buffer.from(instruction.data)
  const sourceToken = canonicalTokenAccount(
    prepared.fromAsset,
    owner,
    temporaryAccountKeys
  )
  const destinationToken = canonicalTokenAccount(
    prepared.toAsset,
    owner,
    temporaryAccountKeys
  )
  let amountOffset: number
  let minimumOffset: number
  let inputFlagOffset: number | undefined

  if (prepared.providerId === 'raydium') {
    if (programId === RAYDIUM_ROUTER_PROGRAM_ID) {
      if (data[0] !== 0) throw new Error('Raydium router instruction is not exact-input swap')
      amountOffset = 1
      minimumOffset = 9
      assertPosition(instruction, 0, TOKEN_PROGRAM_ID, 'token program')
      assertPosition(instruction, 1, TOKEN_2022_PROGRAM_ID, 'Token-2022 program')
      assertPosition(
        instruction,
        2,
        ASSOCIATED_TOKEN_PROGRAM_ID,
        'associated-token program'
      )
      assertPosition(instruction, 3, SystemProgram.programId, 'system program')
      assertPosition(instruction, 4, owner, 'owner authority')
      assertPosition(instruction, 5, sourceToken, 'source token account')
      assertPosition(
        instruction,
        6,
        destinationToken,
        'destination token account'
      )
    } else if (programId === RAYDIUM_AMM_V4_PROGRAM_ID) {
      if (data[0] !== 16) throw new Error('Raydium AMM instruction is not exact-input swap')
      amountOffset = 1
      minimumOffset = 9
      if (instruction.keys.length !== 8) {
        throw new Error('Raydium AMM instruction has an unexpected account layout')
      }
      assertPosition(instruction, 0, TOKEN_PROGRAM_ID, 'token program')
      assertPosition(
        instruction,
        1,
        new PublicKey(prepared.route.poolAddresses[0]),
        'quoted pool'
      )
      assertPosition(instruction, 5, sourceToken, 'source token account')
      assertPosition(
        instruction,
        6,
        destinationToken,
        'destination token account'
      )
      assertPosition(instruction, 7, owner, 'owner authority')
    } else if (programId === RAYDIUM_CLMM_PROGRAM_ID) {
      if (!data.subarray(0, 8).equals(anchorDiscriminator('swap_v2'))) {
        throw new Error('Raydium CLMM instruction is not swap_v2')
      }
      amountOffset = 8
      minimumOffset = 16
      inputFlagOffset = 40
      assertPosition(instruction, 0, owner, 'owner authority')
      assertPosition(
        instruction,
        2,
        new PublicKey(prepared.route.poolAddresses[0]),
        'quoted pool'
      )
      assertPosition(instruction, 3, sourceToken, 'source token account')
      assertPosition(
        instruction,
        4,
        destinationToken,
        'destination token account'
      )
      assertPosition(instruction, 11, prepared.fromAsset.mint, 'input mint')
      assertPosition(instruction, 12, prepared.toAsset.mint, 'output mint')
    } else if (programId === RAYDIUM_CPMM_PROGRAM_ID) {
      if (!data.subarray(0, 8).equals(anchorDiscriminator('swap_base_input'))) {
        throw new Error('Raydium CPMM instruction is not exact-input swap')
      }
      amountOffset = 8
      minimumOffset = 16
      if (instruction.keys.length !== 13) {
        throw new Error('Raydium CPMM instruction has an unexpected account layout')
      }
      assertPosition(instruction, 0, owner, 'owner authority')
      assertPosition(
        instruction,
        3,
        new PublicKey(prepared.route.poolAddresses[0]),
        'quoted pool'
      )
      assertPosition(instruction, 4, sourceToken, 'source token account')
      assertPosition(
        instruction,
        5,
        destinationToken,
        'destination token account'
      )
      assertPosition(instruction, 8, TOKEN_PROGRAM_ID, 'input token program')
      assertPosition(instruction, 9, TOKEN_PROGRAM_ID, 'output token program')
      assertPosition(instruction, 10, prepared.fromAsset.mint, 'input mint')
      assertPosition(instruction, 11, prepared.toAsset.mint, 'output mint')
    } else {
      throw new Error('Raydium instruction uses an unadmitted program')
    }
    if (prepared.route.aToB !== undefined) {
      throw new Error('Raydium quote contains unexpected Orca direction data')
    }
  } else {
    if (prepared.route.poolAddresses.length === 2) {
      validateOrcaTwoHopInstruction(
        instruction,
        prepared,
        owner,
        sourceToken,
        destinationToken
      )
      return
    }
    const legacy = anchorDiscriminator('swap')
    const v2 = anchorDiscriminator('swap_v2')
    const discriminator = data.subarray(0, 8)
    if (!discriminator.equals(legacy) && !discriminator.equals(v2)) {
      throw new Error('Orca instruction is not an admitted exact-input swap')
    }
    amountOffset = 8
    minimumOffset = 16
    inputFlagOffset = 40
    if (prepared.route.aToB === undefined || data[41] !== Number(prepared.route.aToB)) {
      throw new Error('Orca instruction changed the quoted swap direction')
    }
    const accountA = prepared.route.aToB ? sourceToken : destinationToken
    const accountB = prepared.route.aToB ? destinationToken : sourceToken
    if (discriminator.equals(legacy)) {
      if (instruction.keys.length !== 11) {
        throw new Error('Orca swap instruction has an unexpected account layout')
      }
      assertPosition(instruction, 0, TOKEN_PROGRAM_ID, 'token program')
      assertPosition(instruction, 1, owner, 'owner authority')
      assertPosition(
        instruction,
        2,
        new PublicKey(prepared.route.poolAddresses[0]),
        'quoted pool'
      )
      assertPosition(instruction, 3, accountA, 'owner token account A')
      assertPosition(instruction, 5, accountB, 'owner token account B')
    } else {
      if (instruction.keys.length < 15) {
        throw new Error('Orca swap_v2 instruction has an unexpected account layout')
      }
      assertPosition(instruction, 0, TOKEN_PROGRAM_ID, 'token program A')
      assertPosition(instruction, 1, TOKEN_PROGRAM_ID, 'token program B')
      assertPosition(instruction, 2, new PublicKey(MEMO_PROGRAM_ID), 'memo program')
      assertPosition(instruction, 3, owner, 'owner authority')
      assertPosition(
        instruction,
        4,
        new PublicKey(prepared.route.poolAddresses[0]),
        'quoted pool'
      )
      const mintA = prepared.route.aToB
        ? prepared.fromAsset.mint
        : prepared.toAsset.mint
      const mintB = prepared.route.aToB
        ? prepared.toAsset.mint
        : prepared.fromAsset.mint
      assertPosition(instruction, 5, mintA, 'token mint A')
      assertPosition(instruction, 6, mintB, 'token mint B')
      assertPosition(instruction, 7, accountA, 'owner token account A')
      assertPosition(instruction, 9, accountB, 'owner token account B')
    }
  }

  if (
    exactU64(data, amountOffset, 'input amount') !== prepared.amountIn ||
    exactU64(data, minimumOffset, 'minimum output') !==
      prepared.amountOutMinimum ||
    (inputFlagOffset !== undefined && data[inputFlagOffset] !== 1)
  ) {
    throw new Error('Venue instruction does not enforce the quoted exact-input bounds')
  }
  if (!instruction.keys.some((key) => key.pubkey.equals(owner) && key.isSigner)) {
    throw new Error('Venue instruction does not bind the ARX owner signer')
  }
  const accountKeys = new Set(instruction.keys.map((key) => key.pubkey.toBase58()))
  if (prepared.route.poolAddresses.some((pool) => !accountKeys.has(pool))) {
    throw new Error('Venue instruction does not bind every quoted pool')
  }
  const ownerTokenMints = [
    ...(!prepared.fromAsset.native
      ? [prepared.fromAsset.mint.toBase58()]
      : []),
    ...(!prepared.toAsset.native ? [prepared.toAsset.mint.toBase58()] : []),
    ...prepared.route.associatedTokenAccountMints
  ]
  for (const mint of new Set(ownerTokenMints)) {
    const expected = getAssociatedTokenAddressSync(
      new PublicKey(mint),
      owner,
      false,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID
    ).toBase58()
    if (!accountKeys.has(expected)) {
      throw new Error('Venue instruction does not bind a canonical owner token account')
    }
  }
}

export interface PreparedSolanaValidationContext {
  readonly temporaryAccountRentLamports: bigint
  readonly priorityFeeLamports: number
}

export function validatePreparedTransaction(
  prepared: PreparedSolanaVenueSwap,
  context: PreparedSolanaValidationContext
): void {
  const transaction = prepared.transaction
  const owner = new PublicKey(prepared.owner)
  if (
    !transaction.feePayer?.equals(owner) ||
    transaction.recentBlockhash !== prepared.blockhash
  ) {
    throw new Error('Prepared Solana swap has the wrong payer or blockhash')
  }
  assertSolanaArxFeePlan(prepared)
  const auxiliarySignerKeys = new Set(
    prepared.auxiliarySigners.map((signer) => signer.publicKey.toBase58())
  )
  const requiredSigners = transaction
    .compileMessage()
    .accountKeys.slice(0, transaction.compileMessage().header.numRequiredSignatures)
    .map((key) => key.toBase58())
  const expectedSigners = new Set([owner.toBase58(), ...auxiliarySignerKeys])
  if (
    requiredSigners.length !== expectedSigners.size ||
    requiredSigners.some((signer) => !expectedSigners.has(signer))
  ) {
    throw new Error('Prepared Solana swap requests an unexpected signer')
  }

  const providerPrograms = programIdsForProvider(
    prepared.providerId,
    prepared.route.programIds
  )
  if (
    (prepared.providerId === 'raydium' &&
      (prepared.route.kind !== 'raydium-route' ||
        prepared.route.aToB !== undefined ||
        prepared.route.poolAddresses.length < 1 ||
        prepared.route.poolAddresses.length > 2 ||
        prepared.route.programIds.length !==
          prepared.route.poolAddresses.length)) ||
    (prepared.providerId === 'orca' &&
      (prepared.route.kind !== 'orca-whirlpool' ||
        !(
          (prepared.route.poolAddresses.length === 1 &&
            prepared.route.programIds.length === 1 &&
            prepared.route.aToB !== undefined &&
            prepared.route.aToBByHop === undefined &&
            prepared.route.intermediateMint === undefined) ||
          (prepared.route.poolAddresses.length === 2 &&
            prepared.route.programIds.length === 2 &&
            prepared.route.aToB === undefined &&
            prepared.route.aToBByHop?.length === 2 &&
            prepared.route.intermediateMint !== undefined &&
            prepared.route.tickArrayAddressesByHop?.length === 2 &&
            prepared.route.oracleAddresses?.length === 2 &&
            prepared.route.poolVaultAddresses?.length === 4 &&
            prepared.route.sqrtPriceLimits?.length === 2)
        )))
  ) {
    throw new Error('Solana quote has an invalid provider route shape')
  }
  if (
    (prepared.fromAsset.native || prepared.toAsset.native) &&
    !prepared.route.temporaryWrappedSol
  ) {
    throw new Error('Native SOL route omits its wrapped-SOL account plan')
  }
  const associatedTokenAccountMints = new Set(
    prepared.route.associatedTokenAccountMints
  )
  if (
    associatedTokenAccountMints.size !==
      prepared.route.associatedTokenAccountMints.length ||
    associatedTokenAccountMints.size > 2 ||
    [...associatedTokenAccountMints].some((mint) => {
      const asset = SOLANA_SWAP_ASSETS.find(
        (candidate) => candidate.mint.toBase58() === mint
      )
      return !asset || asset.native
    })
  ) {
    throw new Error('Solana quote contains an invalid associated-token plan')
  }
  const allSystemInstructions = transaction.instructions.filter((instruction) =>
    instruction.programId.equals(SystemProgram.programId)
  )
  const systemInstructions: TransactionInstruction[] = []
  let nativeFeeInstructionCount = 0
  for (const instruction of allSystemInstructions) {
    if (SystemInstruction.decodeInstructionType(instruction) === 'Transfer') {
      validateArxNativeFeeInstruction(instruction, owner, prepared)
      nativeFeeInstructionCount += 1
    } else {
      systemInstructions.push(instruction)
    }
  }
  if (
    nativeFeeInstructionCount !== (prepared.fromAsset.native ? 1 : 0)
  ) {
    throw new Error('Solana swap has an invalid native ARX fee instruction count')
  }
  const expectedTemporaryAccounts = prepared.route.temporaryWrappedSol ? 1 : 0
  if (systemInstructions.length !== expectedTemporaryAccounts) {
    throw new Error('Solana swap has an unexpected temporary-account plan')
  }
  const temporaryAccountKeys = new Set(
    systemInstructions.map((instruction) =>
      validateSystemInstruction(
        instruction,
        owner,
        auxiliarySignerKeys,
        prepared.fromAsset,
        prepared.route.temporaryWrappedSol,
        prepared.amountIn,
        context.temporaryAccountRentLamports
      )
    )
  )
  const temporaryOperations = new Map<string, Set<TemporaryTokenOperation>>()
  let providerInstructionCount = 0
  let tokenFeeInstructionCount = 0
  let treasuryTokenAccountCreationCount = 0
  const createdAssociatedTokenAccounts = new Set<string>()
  let computeUnitLimit: number | undefined
  let computeUnitPrice: bigint | undefined
  for (const instruction of transaction.instructions) {
    const programId = instruction.programId.toBase58()
    if (instruction.programId.equals(ComputeBudgetProgram.programId)) {
      const decoded = validateComputeBudgetInstruction(instruction)
      if (decoded.kind === 'limit') {
        if (computeUnitLimit !== undefined) {
          throw new Error('Solana swap contains duplicate compute-unit limits')
        }
        computeUnitLimit = decoded.value as number
      } else {
        if (computeUnitPrice !== undefined) {
          throw new Error('Solana swap contains duplicate compute-unit prices')
        }
        computeUnitPrice = decoded.value as bigint
      }
    } else if (instruction.programId.equals(SystemProgram.programId)) {
      // Validated in the first pass so token initialization can bind its account.
    } else if (instruction.programId.equals(TOKEN_PROGRAM_ID)) {
      const operation = validateTokenInstruction(
        instruction,
        owner,
        temporaryAccountKeys,
        prepared
      )
      if (operation.kind === 'arx-fee') {
        tokenFeeInstructionCount += 1
        continue
      }
      const operations = temporaryOperations.get(operation.account) ?? new Set()
      if (operations.has(operation.operation)) {
        throw new Error('Solana swap repeats a temporary-token operation')
      }
      operations.add(operation.operation)
      temporaryOperations.set(operation.account, operations)
    } else if (instruction.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      const treasuryCreation =
        prepared.arxFee?.createTreasuryTokenAccount &&
        instruction.keys[2]?.pubkey.toBase58() ===
          prepared.arxFee.treasuryAddress
      const account = treasuryCreation
        ? validateArxTreasuryTokenAccountInstruction(
            instruction,
            owner,
            prepared
          )
        : validateAssociatedTokenInstruction(
            instruction,
            owner,
            associatedTokenAccountMints
          )
      if (treasuryCreation) treasuryTokenAccountCreationCount += 1
      if (createdAssociatedTokenAccounts.has(account)) {
        throw new Error('Solana swap repeats an associated-token creation')
      }
      createdAssociatedTokenAccounts.add(account)
    } else if (providerPrograms.has(programId)) {
      providerInstructionCount += 1
      validateVenueInstruction(
        instruction,
        prepared,
        owner,
        temporaryAccountKeys
      )
      if (
        [...temporaryAccountKeys].some(
          (account) =>
            !instruction.keys.some(
              (key) => key.pubkey.toBase58() === account
            )
        )
      ) {
        throw new Error('Venue instruction does not bind its temporary SOL account')
      }
    } else {
      throw new Error(`Solana swap invokes unadmitted program ${programId}`)
    }
  }
  if (providerInstructionCount !== 1) {
    throw new Error('Prepared Solana transaction must contain one venue swap instruction')
  }
  if (
    tokenFeeInstructionCount !== (prepared.fromAsset.native ? 0 : 1) ||
    treasuryTokenAccountCreationCount !==
      (prepared.arxFee!.createTreasuryTokenAccount ? 1 : 0)
  ) {
    throw new Error('Solana swap has an invalid token ARX fee instruction plan')
  }
  if (computeUnitLimit !== prepared.computeUnitEstimate) {
    throw new Error('Prepared Solana swap changed its quoted compute-unit limit')
  }
  if (
    !Number.isSafeInteger(context.priorityFeeLamports) ||
    context.priorityFeeLamports < 0
  ) {
    throw new Error('Prepared Solana swap has an invalid priority-fee budget')
  }
  const actualPriorityFee =
    computeUnitPrice === undefined
      ? 0n
      : (BigInt(computeUnitLimit) * computeUnitPrice + 999_999n) / 1_000_000n
  const expectedPriorityFee = BigInt(context.priorityFeeLamports)
  if (
    actualPriorityFee > expectedPriorityFee + 1n ||
    actualPriorityFee + 1n < expectedPriorityFee
  ) {
    throw new Error('Prepared Solana swap changed its quoted priority-fee budget')
  }
  for (const account of temporaryAccountKeys) {
    const operations = temporaryOperations.get(account)
    if (!operations?.has('initialize') || !operations.has('close')) {
      throw new Error('Temporary wrapped-SOL account is not safely initialized and closed')
    }
  }
}

export function calculateSettledNativeSolOutputLamports(
  preBalances: readonly number[],
  postBalances: readonly number[],
  ownerIndex: number,
  feeValue: number,
  retainedAccountIndices: readonly number[] = []
): bigint {
  if (
    preBalances.length !== postBalances.length ||
    ownerIndex < 0 ||
    ownerIndex >= preBalances.length
  ) {
    throw new Error('Confirmed swap returned invalid SOL balance metadata')
  }
  const before = exactRpcInteger(
    preBalances[ownerIndex],
    'pre-swap SOL balance'
  )
  const after = exactRpcInteger(
    postBalances[ownerIndex],
    'post-swap SOL balance'
  )
  const fee = exactRpcInteger(feeValue, 'swap fee')
  let retainedLamports = 0n
  for (const index of new Set(retainedAccountIndices)) {
    if (index === ownerIndex || index < 0 || index >= preBalances.length) {
      throw new Error('Confirmed swap returned invalid retained-account metadata')
    }
    const retainedBefore = exactRpcInteger(
      preBalances[index],
      'pre-swap retained-account balance'
    )
    const retainedAfter = exactRpcInteger(
      postBalances[index],
      'post-swap retained-account balance'
    )
    const delta = retainedAfter - retainedBefore
    // An idempotent ATA create may become unnecessary if another transaction
    // creates the account between quote and execution. Only rent actually paid
    // by this transaction belongs back in the owner's native-output delta.
    if (delta > 0n) retainedLamports += delta
  }
  return after - before + fee + retainedLamports
}

async function outputAmountFromTransaction(
  connection: Connection,
  signature: string,
  owner: string,
  output: SolanaSwapAsset,
  retainedLamportAccounts: readonly string[] = []
): Promise<{ amount: bigint; slot: number }> {
  const transaction = await connection.getTransaction(signature, {
    commitment: 'confirmed',
    maxSupportedTransactionVersion: 0
  })
  if (!transaction?.meta) {
    throw new Error('Confirmed Solana swap details are not yet available')
  }
  if (!output.native) {
    const sum = (
      balances: typeof transaction.meta.postTokenBalances
    ): bigint =>
      (balances ?? [])
        .filter(
          (balance) =>
            balance.owner === owner && balance.mint === output.mint.toBase58()
        )
        .reduce(
          (total, balance) => total + BigInt(balance.uiTokenAmount.amount),
          0n
        )
    const amount =
      sum(transaction.meta.postTokenBalances) -
      sum(transaction.meta.preTokenBalances)
    if (amount <= 0n) throw new Error('Confirmed swap has no output-token delta')
    return { amount, slot: transaction.slot }
  }

  const message = transaction.transaction.message
  const accountKeys =
    'accountKeys' in message
      ? message.accountKeys
      : message
          .getAccountKeys({
            accountKeysFromLookups: transaction.meta.loadedAddresses
          })
          .keySegments()
          .flat()
  const ownerIndex = accountKeys.findIndex((key) => key.toBase58() === owner)
  if (ownerIndex < 0) throw new Error('Confirmed swap omitted the owner account')
  const retainedAccountIndices = retainedLamportAccounts.map((address) => {
    const index = accountKeys.findIndex((key) => key.toBase58() === address)
    if (index < 0) {
      throw new Error('Confirmed swap omitted a retained-rent account')
    }
    return index
  })
  const amount = calculateSettledNativeSolOutputLamports(
    transaction.meta.preBalances,
    transaction.meta.postBalances,
    ownerIndex,
    transaction.meta.fee,
    retainedAccountIndices
  )
  if (amount <= 0n) throw new Error('Confirmed swap has no native SOL output')
  return { amount, slot: transaction.slot }
}

function isNonAmbiguousSolanaPreflightRejection(error: unknown): boolean {
  if (isRetryableSolanaRpcError(error)) return false
  if (error instanceof SendTransactionError) return true
  if (typeof error === 'object' && error !== null) {
    const code = Reflect.get(error, 'code')
    if (code === -32002) return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return /(?:transaction simulation failed|simulation failed|preflight|blockhash not found|block height exceeded|custom program error|instructionerror|insufficientfundsforfee|attempt to debit an account|accountnotfound|invalidaccountforfee)/iu.test(
    message
  )
}

function cleanSolanaFailureMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.replaceAll(/\s+/gu, ' ').trim().slice(0, 240)
  }
  return fallback
}

function confirmationTimeout<T>(promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Solana confirmation is still pending')),
      CONFIRMATION_TIMEOUT_MS
    )
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

export class SolanaSwapService {
  readonly #transport: NetworkTransport
  readonly #store: PublicStateStore
  readonly #adapters: ReadonlyMap<SolanaSwapProviderId, SolanaSwapVenueAdapter>
  readonly #quotes = new Map<string, InternalSolanaQuote>()
  readonly #quoteControllers = new Map<SolanaSwapProviderId, AbortController>()
  #executionTail: Promise<void> = Promise.resolve()

  constructor(
    transport: NetworkTransport,
    store: PublicStateStore,
    adapters: readonly SolanaSwapVenueAdapter[] = [
      new RaydiumSwapAdapter(transport),
      new OrcaWhirlpoolAdapter()
    ]
  ) {
    this.#transport = transport
    this.#store = store
    this.#adapters = new Map(adapters.map((adapter) => [adapter.id, adapter]))
  }

  getCapabilities(): SwapCapabilities {
    return {
      localSettingsConnected: true,
      quoteRoutingConnected: true,
      supportedNetworkIds: ['solana'],
      supportedProviderIds: [...this.#adapters.keys()],
      providersByNetwork: {
        solana: [...this.#adapters.keys()]
      }
    }
  }

  async quote(
    profile: WalletPublicProfile,
    request: SwapQuoteRequest
  ): Promise<SwapQuote> {
    this.#pruneQuotes()
    assertSlippage(request)
    const fromAsset = getSolanaSwapAsset(request.fromAssetOptionId)
    const toAsset = getSolanaSwapAsset(request.toAssetOptionId)
    if (!fromAsset || !toAsset) {
      throw new Error('Select two Solana assets for this provider')
    }
    const providerId = (request.providerId ?? 'raydium') as SolanaSwapProviderId
    const adapter = this.#adapters.get(providerId)
    if (!adapter) throw new Error('The selected Solana provider is unavailable')
    if (!adapter.supports(fromAsset, toAsset)) {
      throw new Error('The selected Solana provider does not support this pair')
    }
    const amountIn = parseDecimalUnits(request.amount, fromAsset.decimals)
    const inputSplit = splitProportionalFeeAtomic(
      amountIn,
      ARX_SWAP_FEE_BASIS_POINTS
    )
    const owner = new PublicKey(profile.solanaAddress).toBase58()
    this.#quoteControllers.get(providerId)?.abort(
      new Error(`${providerId} quote was superseded by a newer request`)
    )
    const quoteController = new AbortController()
    this.#quoteControllers.set(providerId, quoteController)
    const quoteTimer = setTimeout(
      () =>
        quoteController.abort(
          new Error(`${providerId} quote construction timed out; retry the quote`)
        ),
      QUOTE_CONSTRUCTION_TIMEOUT_MS
    )
    quoteTimer.unref?.()
    try {
      const connection = createSolanaConnection(this.#transport, 'solana', {
        signal: quoteController.signal,
        requestTimeoutMs: QUOTE_RPC_REQUEST_TIMEOUT_MS
      })
      const [arxFee, rawVenueQuote] = await Promise.all([
        createSolanaArxFeePlan(connection, fromAsset, amountIn),
        adapter.quoteExactInput(
          connection,
          owner,
          fromAsset,
          toAsset,
          inputSplit.netAmount
        )
      ])
      const computeUnitEstimate =
        rawVenueQuote.computeUnitEstimate + arxFeeComputeUnits(arxFee)
      if (computeUnitEstimate > MAX_COMPUTE_UNITS) {
        throw new Error('Solana route leaves no compute budget for the ARX fee')
      }
      const venueQuote: SolanaVenueQuote = {
        ...rawVenueQuote,
        computeUnitEstimate
      }
      const autoSuggestedSlippageBasisPoints = suggestAutoSlippageBasisPoints({
        fromSymbol: fromAsset.symbol,
        toSymbol: toAsset.symbol,
        hopCount: venueQuote.route.publicRoute.length
      })
      const effectiveSlippageBasisPoints =
        request.slippage.mode === 'auto'
          ? autoSuggestedSlippageBasisPoints
          : request.slippage.basisPoints
      const amountOutMinimum = applySlippage(
        venueQuote.amountOut,
        effectiveSlippageBasisPoints
      )
      if (amountOutMinimum <= 0n) {
        throw new Error('The amount is too small after slippage protection')
      }
      const fee = await this.#estimateFee(
        connection,
        owner,
        venueQuote,
        arxFee
      )
      const id = randomUUID()
      const expiresAt = new Date(Date.now() + QUOTE_TTL_MS).toISOString()
      const publicQuote: SwapQuote = {
        id,
        providerId: venueQuote.providerId,
        networkId: 'solana',
        executionKind: 'same-chain',
        chainId: 101,
        fromAssetOptionId: fromAsset.optionId,
        toAssetOptionId: toAsset.optionId,
        amountIn: formatUnits(amountIn, fromAsset.decimals),
        amountOut: formatUnits(venueQuote.amountOut, toAsset.decimals),
        amountOutMinimum: formatUnits(amountOutMinimum, toAsset.decimals),
        rate: formatSwapRate(
          amountIn,
          fromAsset.decimals,
          venueQuote.amountOut,
          toAsset.decimals
        ),
        route: [...venueQuote.route.publicRoute],
        effectiveSlippageBasisPoints,
        autoSuggestedSlippageBasisPoints,
        providerFeeBasisPoints: venueQuote.protocolFeeBasisPoints,
        arxFee: {
          basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
          amount: formatUnits(arxFee.feeAmount, fromAsset.decimals),
          assetSymbol: fromAsset.symbol,
          chargedOn: 'input',
          treasuryAddress: arxFee.treasuryAddress
        },
        priceImpactBasisPoints: venueQuote.priceImpactBasisPoints,
        ...(venueQuote.providerId === 'orca'
          ? { protocolVersion: 'v3' as const }
          : {}),
        executionProtection: {
          mode: 'public-mempool',
          label: 'Solana public RPC · no MEV relay',
          failClosed: false
        },
        freshnessProtection: {
          mode: 'minimum-output-and-cancellation',
          label: 'Minimum output + expiring Solana blockhash',
          onchainDeadline: true
        },
        gas: {
          approvalRequired: false,
          resetRequired: false,
          currentAllowance: formatUnits(amountIn, fromAsset.decimals),
          swapGasLimit: venueQuote.computeUnitEstimate.toString(),
          swapFeeNative: formatUnits(fee.networkFeeLamports, 9),
          networkFeeNative: formatUnits(fee.networkFeeLamports, 9),
          ...(fee.permanentRentLamports > 0n
            ? {
                routeAccountRentNative: formatUnits(
                  fee.permanentRentLamports,
                  9
                )
              }
            : {}),
          totalGasLimit: venueQuote.computeUnitEstimate.toString(),
          totalFeeNative: formatUnits(
            fee.networkFeeLamports + fee.permanentRentLamports,
            9
          ),
          feeEstimateComplete: true,
          nativeSymbol: 'SOL'
        },
        estimatedDurationSeconds: { minimum: 1, maximum: 8 },
        blockNumber: venueQuote.quoteSlot,
        expiresAt
      }
      this.#quotes.set(id, {
        publicQuote,
        owner,
        venueQuote,
        amountOutMinimum,
        priorityFeeLamports: fee.priorityFeeLamports,
        permanentRentLamports: fee.permanentRentLamports,
        arxFee
      })
      return structuredClone(publicQuote)
    } finally {
      clearTimeout(quoteTimer)
      if (this.#quoteControllers.get(providerId) === quoteController) {
        this.#quoteControllers.delete(providerId)
      }
    }
  }

  async execute(
    profile: WalletPublicProfile,
    seed: Buffer,
    quoteId: string
  ): Promise<SwapTransactionResult> {
    return this.#runExclusive(async () => {
      let keypair: ReturnType<typeof deriveSolanaKeypair> | undefined
      try {
        const connection = createSolanaConnection(this.#transport, 'solana')
        await this.#recoverExecutionsUnlocked(profile, connection)
        const unresolved = (await this.#store.getSwapExecutions()).find(
          (checkpoint) =>
            checkpoint.version === 3 &&
            checkpoint.owner === profile.solanaAddress
        )
        if (unresolved) {
          throw new Error(
            'A previous Solana swap is unresolved; ARX will not submit another swap'
          )
        }
        const internal = this.#consumeQuote(quoteId, profile)
        const adapter = this.#adapters.get(internal.venueQuote.providerId)
        if (!adapter) throw new Error('Solana swap adapter is unavailable')
        keypair = deriveSolanaKeypair(seed, profile.accountIndex)
        if (keypair.publicKey.toBase58() !== profile.solanaAddress) {
          throw new Error('Solana signing key does not match the active wallet')
        }
        const temporaryAccountRentLamports = await this.#assertExecutionBalance(
          connection,
          keypair.publicKey,
          internal.venueQuote,
          internal.priorityFeeLamports,
          internal.permanentRentLamports,
          internal.arxFee
        )
        const prepared = attachSolanaArxFee(await adapter.prepare({
          connection,
          owner: internal.owner,
          quote: internal.venueQuote,
          amountOutMinimum: internal.amountOutMinimum,
          slippageBasisPoints:
            internal.publicQuote.effectiveSlippageBasisPoints,
          priorityFeeLamports: internal.priorityFeeLamports
        }), internal.arxFee)
        validatePreparedTransaction(prepared, {
          temporaryAccountRentLamports,
          priorityFeeLamports: internal.priorityFeeLamports
        })
        try {
          prepared.transaction.sign(
            ...prepared.auxiliarySigners,
            keypair
          )
        } finally {
          for (const signer of prepared.auxiliarySigners) {
            const maybeKeypair = signer as Signer & { secretKey?: Uint8Array }
            maybeKeypair.secretKey?.fill(0)
          }
        }
        if (!prepared.transaction.verifySignatures()) {
          throw new Error('Solana swap signatures failed verification')
        }
        const raw = prepared.transaction.serialize({
          requireAllSignatures: true,
          verifySignatures: true
        })
        const simulation = await connection.simulateTransaction(
          VersionedTransaction.deserialize(raw),
          {
            commitment: 'confirmed',
            sigVerify: true,
            replaceRecentBlockhash: false
          }
        )
        if (simulation.value.err) {
          throw new Error(
            `Solana rejected the final swap simulation: ${JSON.stringify(
              simulation.value.err
            )}`
          )
        }
        const txHash = signatureOf(prepared.transaction)
        const now = new Date().toISOString()
        const checkpoint: SolanaSwapExecutionCheckpoint = {
          version: 3,
          id: quoteId,
          providerId: prepared.providerId,
          networkId: 'solana',
          owner: prepared.owner,
          fromAssetOptionId: prepared.fromAsset.optionId,
          toAssetOptionId: prepared.toAsset.optionId,
          amountIn: internal.publicQuote.amountIn,
          amountOutQuoted: formatUnits(
            prepared.amountOutQuoted,
            prepared.toAsset.decimals
          ),
          amountOutMinimum: formatUnits(
            prepared.amountOutMinimum,
            prepared.toAsset.decimals
          ),
          createdAt: now,
          updatedAt: now,
          prepared: {
            commitment: preparedCommitment({
              prepared,
              quoteSlot: internal.venueQuote.quoteSlot
            }),
            deploymentId: prepared.deploymentId,
            inputMint: prepared.fromAsset.mint.toBase58(),
            outputMint: prepared.toAsset.mint.toBase58(),
            poolAddresses: [...prepared.route.poolAddresses],
            programIds: [...prepared.route.programIds],
            ...(prepared.route.aToB === undefined
              ? {}
              : { aToB: prepared.route.aToB }),
            ...(prepared.route.aToBByHop === undefined
              ? {}
              : { aToBByHop: [...prepared.route.aToBByHop] }),
            ...(prepared.route.intermediateMint === undefined
              ? {}
              : { intermediateMint: prepared.route.intermediateMint }),
            ...(prepared.route.tickArrayAddressesByHop === undefined
              ? {}
              : {
                  tickArrayAddressesByHop:
                    prepared.route.tickArrayAddressesByHop.map((hop) => [
                      ...hop
                    ])
                }),
            ...(prepared.route.oracleAddresses === undefined
              ? {}
              : { oracleAddresses: [...prepared.route.oracleAddresses] }),
            ...(prepared.route.poolVaultAddresses === undefined
              ? {}
              : {
                  poolVaultAddresses: [
                    ...prepared.route.poolVaultAddresses
                  ]
                }),
            ...(prepared.route.sqrtPriceLimits === undefined
              ? {}
              : { sqrtPriceLimits: [...prepared.route.sqrtPriceLimits] }),
            associatedTokenAccountMints: [
              ...prepared.route.associatedTokenAccountMints
            ],
            swapAmountIn: prepared.amountIn.toString(),
            arxFeeAmount: internal.arxFee.feeAmount.toString(),
            arxFeeBasisPoints: internal.arxFee.basisPoints,
            arxFeeTreasuryAddress: internal.arxFee.treasuryAddress,
            ...(internal.arxFee.treasuryRentTopUpLamports
              ? {
                  arxFeeTreasuryRentTopUpLamports:
                    internal.arxFee.treasuryRentTopUpLamports.toString()
                }
              : {}),
            ...(internal.arxFee.treasuryTokenAccount
              ? {
                  arxFeeTreasuryTokenAccount:
                    internal.arxFee.treasuryTokenAccount
                }
              : {}),
            arxFeeCreatesTreasuryTokenAccount:
              internal.arxFee.createTreasuryTokenAccount,
            temporaryWrappedSol: prepared.route.temporaryWrappedSol,
            quoteSlot: internal.venueQuote.quoteSlot,
            computeUnitEstimate: prepared.computeUnitEstimate,
            blockhash: prepared.blockhash,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            expiresAt: new Date(Date.now() + PREPARED_TTL_MS).toISOString()
          },
          transactions: {
            swap: {
              txHash,
              rawTransaction: raw.toString('base64'),
              status: 'signed'
            }
          }
        }
        await this.#store.upsertSwapExecution(checkpoint)
        await this.#store.appendSwapHistory(
          this.#historyItem(checkpoint, 'pending')
        )
        let submitted: string
        try {
          submitted = await connection.sendRawTransaction(raw, {
            preflightCommitment: 'confirmed',
            skipPreflight: false,
            maxRetries: 3
          })
          if (submitted !== txHash) {
            throw new Error('Solana RPC returned the wrong swap signature')
          }
        } catch (error) {
          const status = await connection
            .getSignatureStatus(txHash, {
              searchTransactionHistory: true
            })
            .catch(() => ({ value: null }))
          if (status.value?.err) {
            await this.#finalizeFailed(
              checkpoint,
              `Solana execution failed: ${JSON.stringify(status.value.err)}`
            )
            throw error
          }
          if (!status.value) {
            if (isNonAmbiguousSolanaPreflightRejection(error)) {
              await this.#finalizeFailed(
                checkpoint,
                cleanSolanaFailureMessage(
                  error,
                  'Solana preflight simulation rejected the swap'
                )
              )
            }
            throw error
          }
          submitted = txHash
        }
        try {
          const confirmation = await confirmationTimeout(
            connection.confirmTransaction(
              {
                signature: txHash,
                blockhash: prepared.blockhash,
                lastValidBlockHeight: prepared.lastValidBlockHeight
              },
              'confirmed'
            )
          )
          if (confirmation.value.err) {
            await this.#finalizeFailed(
              checkpoint,
              `Solana execution failed: ${JSON.stringify(confirmation.value.err)}`
            )
            throw new Error('The Solana swap transaction failed on chain')
          }
          return await this.#finalizeConfirmed(connection, checkpoint)
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === 'The Solana swap transaction failed on chain'
          ) {
            throw error
          }
          return {
            txHash: submitted,
            status: 'submitted',
            explorerUrl: explorerUrl(submitted)
          }
        }
      } finally {
        keypair?.secretKey.fill(0)
        seed.fill(0)
      }
    })
  }

  async getHistory(profile?: WalletPublicProfile): Promise<SwapHistoryItem[]> {
    if (profile) {
      await this.#runExclusive(() =>
        this.#recoverExecutionsUnlocked(
          profile,
          createSolanaConnection(this.#transport, 'solana')
        )
      )
    }
    return this.#store.getSwapHistory()
  }

  dispose(): void {
    for (const controller of this.#quoteControllers.values()) {
      controller.abort(new Error('Solana swap service was disposed'))
    }
    this.#quoteControllers.clear()
    this.#quotes.clear()
  }

  async #estimateFee(
    connection: Connection,
    ownerValue: string,
    venueQuote: SolanaVenueQuote,
    arxFee: SolanaArxFeePlan
  ): Promise<{
    networkFeeLamports: bigint
    priorityFeeLamports: number
    permanentRentLamports: bigint
  }> {
    const owner = new PublicKey(ownerValue)
    const prioritySamples = connection
      .getRecentPrioritizationFees({
        lockedWritableAccounts: venueQuote.route.poolAddresses.map(
          (address) => new PublicKey(address)
        )
      })
      .catch(() => [])
    const latestBlockhashRequest = connection.getLatestBlockhash('confirmed')
    const ownerRentRequest = this.#permanentTokenAccountRent(
      connection,
      owner,
      venueQuote.route.associatedTokenAccountMints
    )
    const treasuryTokenRentRequest = arxFee.createTreasuryTokenAccount
      ? connection
          .getMinimumBalanceForRentExemption(ACCOUNT_SIZE)
          .then((value) => exactRpcInteger(value, 'treasury token-account rent'))
      : Promise.resolve(0n)
    const [samples, latestBlockhash, ownerRentLamports, tokenAccountRentLamports] =
      await Promise.all([
        prioritySamples,
        latestBlockhashRequest,
        ownerRentRequest,
        treasuryTokenRentRequest
      ])
    const priorityMicroLamports = selectSolanaPriorityMicroLamports(
      samples.map((sample) => sample.prioritizationFee)
    )
    const priorityFeeLamports = Math.ceil(
      (priorityMicroLamports * venueQuote.computeUnitEstimate) / 1_000_000
    )
    if (!Number.isSafeInteger(priorityFeeLamports)) {
      throw new Error('Solana priority fee exceeds safe integer bounds')
    }
    const transaction = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({
        units: venueQuote.computeUnitEstimate
      }),
      ...(priorityMicroLamports > 0
        ? [
            ComputeBudgetProgram.setComputeUnitPrice({
              microLamports: priorityMicroLamports
            })
          ]
        : []),
      SystemProgram.transfer({
        fromPubkey: owner,
        toPubkey: owner,
        lamports: 0
      })
    )
    transaction.feePayer = owner
    transaction.recentBlockhash = latestBlockhash.blockhash
    const fee = await connection.getFeeForMessage(
      transaction.compileMessage(),
      'confirmed'
    )
    if (fee.value === null) throw new Error('Solana did not quote a swap fee')
    const permanentRentLamports =
      ownerRentLamports +
      tokenAccountRentLamports +
      (arxFee.treasuryRentTopUpLamports ?? 0n)
    return {
      networkFeeLamports: exactRpcInteger(fee.value, 'swap fee'),
      priorityFeeLamports,
      permanentRentLamports
    }
  }

  async #assertExecutionBalance(
    connection: Connection,
    owner: PublicKey,
    venueQuote: SolanaVenueQuote,
    priorityFeeLamports: number,
    permanentRentLamports: bigint,
    arxFee: SolanaArxFeePlan
  ): Promise<bigint> {
    const { fromAsset } = venueQuote
    const amountIn = arxFee.grossAmountIn
    const solBalance = exactRpcInteger(
      await connection.getBalance(owner, 'confirmed'),
      'SOL balance'
    )
    const temporaryRent =
      venueQuote.route.temporaryWrappedSol
        ? exactRpcInteger(
            await connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE),
            'temporary wrapped-SOL rent'
          )
        : 0n
    const [currentOwnerRentLamports, currentTreasuryRentTopUpLamports] =
      await Promise.all([
        this.#permanentTokenAccountRent(
          connection,
          owner,
          venueQuote.route.associatedTokenAccountMints
        ),
        fromAsset.native
          ? nativeTreasuryRentTopUp(
              connection,
              new PublicKey(arxFee.treasuryAddress)
            )
          : Promise.resolve(0n)
      ])
    if (
      fromAsset.native &&
      currentTreasuryRentTopUpLamports !==
        (arxFee.treasuryRentTopUpLamports ?? 0n)
    ) {
      throw new Error(
        'The ARX Solana fee-receiver rent changed; request a fresh quote'
      )
    }
    const currentPermanentRentLamports =
      currentOwnerRentLamports + currentTreasuryRentTopUpLamports
    if (currentPermanentRentLamports > permanentRentLamports) {
      throw new Error(
        'The Solana token-account rent changed; request a fresh quote'
      )
    }
    const requiredSol =
      BigInt(priorityFeeLamports + 10_000) +
      permanentRentLamports +
      temporaryRent +
      (fromAsset.native ? amountIn : 0n)
    if (solBalance < requiredSol) {
      throw new Error(
        'Insufficient SOL for the swap amount, fee, and temporary account rent'
      )
    }
    if (!fromAsset.native) {
      const source = getAssociatedTokenAddressSync(
        fromAsset.mint,
        owner,
        false,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
      const account = await connection.getParsedAccountInfo(source, 'confirmed')
      const parsed = account.value?.data
      if (!account.value || !parsed || !('parsed' in parsed)) {
        throw new Error('The Solana source token account does not exist')
      }
      const info = parsed.parsed.info as {
        mint?: string
        owner?: string
        state?: string
        tokenAmount?: { amount?: string }
      }
      if (
        !account.value.owner.equals(TOKEN_PROGRAM_ID) ||
        info.mint !== fromAsset.mint.toBase58() ||
        info.owner !== owner.toBase58() ||
        String(info.state).toLowerCase() !== 'initialized'
      ) {
        throw new Error('The Solana source token account is invalid or frozen')
      }
      const balance = BigInt(info.tokenAmount?.amount ?? '0')
      if (balance < amountIn) throw new Error('Insufficient source token balance')
    }
    return temporaryRent
  }

  async #permanentTokenAccountRent(
    connection: Connection,
    owner: PublicKey,
    mintValues: readonly string[]
  ): Promise<bigint> {
    const mints = [...new Set(mintValues)].map((value) => new PublicKey(value))
    let missing = 0
    for (const mint of mints) {
      const asset = SOLANA_SWAP_ASSETS.find((candidate) =>
        candidate.mint.equals(mint)
      )
      if (!asset || asset.native) {
        throw new Error('Solana route requested an unadmitted permanent token account')
      }
      const address = getAssociatedTokenAddressSync(
        mint,
        owner,
        false,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
      const accountInfo = await connection.getAccountInfo(address, 'confirmed')
      if (!accountInfo) {
        missing += 1
        continue
      }
      let account: ReturnType<typeof unpackAccount>
      try {
        account = unpackAccount(address, accountInfo, TOKEN_PROGRAM_ID)
      } catch (error) {
        throw new Error('A required Solana token account is invalid', {
          cause: error
        })
      }
      if (
        !account.mint.equals(mint) ||
        !account.owner.equals(owner) ||
        !account.isInitialized ||
        account.isFrozen
      ) {
        throw new Error('A required Solana token account is unusable')
      }
    }
    if (missing === 0) return 0n
    const rent = exactRpcInteger(
      await connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE),
      'token-account rent'
    )
    return rent * BigInt(missing)
  }

  #consumeQuote(
    quoteId: string,
    profile: WalletPublicProfile
  ): InternalSolanaQuote {
    this.#pruneQuotes()
    const internal = this.#quotes.get(quoteId)
    this.#quotes.delete(quoteId)
    if (
      !internal ||
      internal.owner !== profile.solanaAddress ||
      Date.parse(internal.publicQuote.expiresAt) <= Date.now()
    ) {
      throw new Error('The quote expired; request a fresh quote')
    }
    return internal
  }

  #historyItem(
    checkpoint: SolanaSwapExecutionCheckpoint,
    status: SwapHistoryItem['status'],
    options: { amountOut?: string; statusMessage?: string } = {}
  ): SwapHistoryItem {
    const transaction = checkpoint.transactions.swap
    if (!transaction) throw new Error('Solana swap checkpoint has no transaction')
    return {
      id: checkpoint.id,
      providerId: checkpoint.providerId,
      networkId: 'solana',
      fromAssetOptionId: checkpoint.fromAssetOptionId,
      toAssetOptionId: checkpoint.toAssetOptionId,
      amountIn: checkpoint.amountIn,
      ...(options.amountOut ? { amountOut: options.amountOut } : {}),
      txHash: transaction.txHash,
      status,
      timestamp: checkpoint.createdAt,
      explorerUrl: explorerUrl(transaction.txHash),
      ...(options.statusMessage
        ? { statusMessage: options.statusMessage }
        : {})
    }
  }

  async #finalizeConfirmed(
    connection: Connection,
    checkpoint: SolanaSwapExecutionCheckpoint
  ): Promise<SwapTransactionResult> {
    const transaction = checkpoint.transactions.swap
    if (!transaction) throw new Error('Solana swap checkpoint has no transaction')
    const outputAsset = getSolanaSwapAsset(checkpoint.toAssetOptionId)
    if (!outputAsset) throw new Error('Solana checkpoint output asset is invalid')
    const ownerKey = new PublicKey(checkpoint.owner)
    const retainedLamportAccounts = [
      ...new Set([
        ...(checkpoint.prepared.arxFeeCreatesTreasuryTokenAccount &&
        checkpoint.prepared.arxFeeTreasuryTokenAccount
          ? [checkpoint.prepared.arxFeeTreasuryTokenAccount]
          : []),
        ...checkpoint.prepared.associatedTokenAccountMints.map((mint) =>
          getAssociatedTokenAddressSync(
            new PublicKey(mint),
            ownerKey,
            false,
            TOKEN_PROGRAM_ID,
            ASSOCIATED_TOKEN_PROGRAM_ID
          ).toBase58()
        )
      ])
    ]
    const output = await outputAmountFromTransaction(
      connection,
      transaction.txHash,
      checkpoint.owner,
      outputAsset,
      retainedLamportAccounts
    )
    const updated = await this.#store.updateSwapExecutionTransaction(
      checkpoint.id,
      'swap',
      {
        ...transaction,
        status: 'confirmed',
        blockNumber: output.slot
      }
    )
    if (updated.version !== 3) {
      throw new Error('Confirmed Solana checkpoint changed version')
    }
    await this.#store.completeSwapExecution(
      checkpoint.id,
      this.#historyItem(updated, 'confirmed', {
        amountOut: formatUnits(output.amount, outputAsset.decimals)
      })
    )
    return {
      txHash: transaction.txHash,
      status: 'confirmed',
      explorerUrl: explorerUrl(transaction.txHash),
      blockNumber: output.slot
    }
  }

  async #finalizeFailed(
    checkpoint: SolanaSwapExecutionCheckpoint,
    message: string
  ): Promise<void> {
    const transaction = checkpoint.transactions.swap
    if (!transaction) throw new Error('Solana swap checkpoint has no transaction')
    const updated = await this.#store.updateSwapExecutionTransaction(
      checkpoint.id,
      'swap',
      { ...transaction, status: 'failed' }
    )
    if (updated.version !== 3) {
      throw new Error('Failed Solana checkpoint changed version')
    }
    await this.#store.completeSwapExecution(
      checkpoint.id,
      this.#historyItem(updated, 'failed', { statusMessage: message })
    )
  }

  async #recoverExecutionsUnlocked(
    profile: WalletPublicProfile,
    connection: Connection
  ): Promise<void> {
    const checkpoints = (await this.#store.getSwapExecutions()).filter(
      (checkpoint): checkpoint is SolanaSwapExecutionCheckpoint =>
        checkpoint.version === 3 && checkpoint.owner === profile.solanaAddress
    )
    for (const checkpoint of checkpoints) {
      const persisted = checkpoint.transactions.swap
      if (!persisted) throw new Error('Persisted Solana swap has no transaction')
      const raw = Buffer.from(persisted.rawTransaction, 'base64')
      const transaction = Transaction.from(raw)
      if (
        !transaction.verifySignatures() ||
        signatureOf(transaction) !== persisted.txHash ||
        transaction.recentBlockhash !== checkpoint.prepared.blockhash
      ) {
        throw new Error('Persisted Solana swap bytes are invalid')
      }
      const fromAsset = getSolanaSwapAsset(checkpoint.fromAssetOptionId)
      const toAsset = getSolanaSwapAsset(checkpoint.toAssetOptionId)
      if (!fromAsset || !toAsset) {
        throw new Error('Persisted Solana swap assets are invalid')
      }
      const reconstructed: PreparedSolanaVenueSwap = {
        providerId: checkpoint.providerId,
        deploymentId: checkpoint.prepared.deploymentId,
        owner: checkpoint.owner,
        fromAsset,
        toAsset,
        amountIn: checkpoint.prepared.swapAmountIn
          ? BigInt(checkpoint.prepared.swapAmountIn)
          : parseDecimalUnits(checkpoint.amountIn, fromAsset.decimals),
        amountOutQuoted: parseDecimalUnits(
          checkpoint.amountOutQuoted,
          toAsset.decimals
        ),
        amountOutMinimum: parseDecimalUnits(
          checkpoint.amountOutMinimum,
          toAsset.decimals
        ),
        ...(checkpoint.prepared.arxFeeAmount &&
        checkpoint.prepared.arxFeeBasisPoints !== undefined &&
        checkpoint.prepared.arxFeeTreasuryAddress
          ? {
              arxFee: {
                basisPoints: checkpoint.prepared.arxFeeBasisPoints,
                grossAmountIn: parseDecimalUnits(
                  checkpoint.amountIn,
                  fromAsset.decimals
                ),
                feeAmount: BigInt(checkpoint.prepared.arxFeeAmount),
                treasuryAddress:
                  checkpoint.prepared.arxFeeTreasuryAddress,
                ...(checkpoint.prepared.arxFeeTreasuryRentTopUpLamports
                  ? {
                      treasuryRentTopUpLamports: BigInt(
                        checkpoint.prepared.arxFeeTreasuryRentTopUpLamports
                      )
                    }
                  : {}),
                ...(checkpoint.prepared.arxFeeTreasuryTokenAccount
                  ? {
                      treasuryTokenAccount:
                        checkpoint.prepared.arxFeeTreasuryTokenAccount
                    }
                  : {}),
                createTreasuryTokenAccount:
                  checkpoint.prepared
                    .arxFeeCreatesTreasuryTokenAccount ?? false
              }
            }
          : {}),
        route: {
          kind:
            checkpoint.providerId === 'orca'
              ? 'orca-whirlpool'
              : 'raydium-route',
          poolAddresses: checkpoint.prepared.poolAddresses,
          programIds: checkpoint.prepared.programIds,
          ...(checkpoint.prepared.aToB === undefined
            ? {}
            : { aToB: checkpoint.prepared.aToB }),
          ...(checkpoint.prepared.aToBByHop === undefined
            ? {}
            : { aToBByHop: checkpoint.prepared.aToBByHop }),
          ...(checkpoint.prepared.intermediateMint === undefined
            ? {}
            : { intermediateMint: checkpoint.prepared.intermediateMint }),
          ...(checkpoint.prepared.tickArrayAddressesByHop === undefined
            ? {}
            : {
                tickArrayAddressesByHop:
                  checkpoint.prepared.tickArrayAddressesByHop
              }),
          ...(checkpoint.prepared.oracleAddresses === undefined
            ? {}
            : { oracleAddresses: checkpoint.prepared.oracleAddresses }),
          ...(checkpoint.prepared.poolVaultAddresses === undefined
            ? {}
            : {
                poolVaultAddresses: checkpoint.prepared.poolVaultAddresses
              }),
          ...(checkpoint.prepared.sqrtPriceLimits === undefined
            ? {}
            : { sqrtPriceLimits: checkpoint.prepared.sqrtPriceLimits }),
          associatedTokenAccountMints:
            checkpoint.prepared.associatedTokenAccountMints,
          temporaryWrappedSol: checkpoint.prepared.temporaryWrappedSol,
          publicRoute: []
        },
        transaction,
        auxiliarySigners: [],
        computeUnitEstimate: checkpoint.prepared.computeUnitEstimate,
        blockhash: checkpoint.prepared.blockhash,
        lastValidBlockHeight: checkpoint.prepared.lastValidBlockHeight
      }
      if (
        preparedCommitment({
          prepared: reconstructed,
          quoteSlot: checkpoint.prepared.quoteSlot
        }).toLowerCase() !== checkpoint.prepared.commitment.toLowerCase()
      ) {
        throw new Error('Persisted Solana prepared-swap commitment is invalid')
      }
      const status = await connection.getSignatureStatus(persisted.txHash, {
        searchTransactionHistory: true
      })
      if (status.value?.err) {
        await this.#finalizeFailed(
          checkpoint,
          `Solana execution failed: ${JSON.stringify(status.value.err)}`
        )
        continue
      }
      if (
        status.value &&
        (status.value.confirmationStatus === 'confirmed' ||
          status.value.confirmationStatus === 'finalized')
      ) {
        await this.#finalizeConfirmed(connection, checkpoint)
        continue
      }
      const blockHeight = await connection.getBlockHeight('confirmed')
      if (blockHeight > checkpoint.prepared.lastValidBlockHeight) {
        await this.#finalizeFailed(
          checkpoint,
          'The signed Solana swap expired before confirmation'
        )
        continue
      }
      try {
        const signature = await connection.sendRawTransaction(raw, {
          preflightCommitment: 'confirmed',
          skipPreflight: false,
          maxRetries: 3
        })
        if (signature !== persisted.txHash) {
          throw new Error('Solana RPC returned the wrong recovered signature')
        }
      } catch (error) {
        const recovered = await connection
          .getSignatureStatus(persisted.txHash, {
            searchTransactionHistory: true
          })
          .catch(() => ({ value: null }))
        if (recovered.value?.err) {
          await this.#finalizeFailed(
            checkpoint,
            `Solana execution failed: ${JSON.stringify(recovered.value.err)}`
          )
          continue
        }
        if (!recovered.value) {
          if (isNonAmbiguousSolanaPreflightRejection(error)) {
            await this.#finalizeFailed(
              checkpoint,
              cleanSolanaFailureMessage(
                error,
                'Solana preflight simulation rejected the swap'
              )
            )
            continue
          }
          throw error
        }
      }
      await this.#store.appendSwapHistory(
        this.#historyItem(checkpoint, 'pending')
      )
    }
  }

  #pruneQuotes(): void {
    const now = Date.now()
    for (const [quoteId, quote] of this.#quotes) {
      if (Date.parse(quote.publicQuote.expiresAt) <= now) {
        this.#quotes.delete(quoteId)
      }
    }
  }

  async #runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#executionTail
    let release: () => void = () => undefined
    this.#executionTail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }
}
