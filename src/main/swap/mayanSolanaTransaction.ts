import {
  createHash,
  createPublicKey,
  verify as verifySignature
} from 'node:crypto'

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID
} from '@solana/spl-token'
import {
  addresses as mayanAddresses,
  getLookupTableAddress
} from '@mayanfinance/swap-sdk'
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  TransactionInstruction,
  type AddressLookupTableAccount,
  type Connection,
  type Keypair,
  type SimulatedTransactionAccountInfo,
  type VersionedMessage,
  VersionedTransaction
} from '@solana/web3.js'
import bs58 from 'bs58'

import type {
  CrossChainSwapProtocolId,
  CrossChainSwapProviderId,
  UnifiedCrossChainSwapOperation
} from '../../shared/wallet'
import type { MayanAutomaticAsset } from './mayanAutomaticConfig'

const MAX_INSTRUCTIONS = 24
const MAX_INSTRUCTION_KEYS = 64
const MAX_INSTRUCTION_DATA = 4_096
const MAX_COMPUTE_UNITS = 1_400_000
const MAX_PRIORITY_MICROLAMPORTS = 1_000_000n
const MAX_AUXILIARY_SIGNERS = 8
const MAX_NON_INPUT_SYSTEM_RENT = 50_000_000n
const TOKEN_ACCOUNT_SIZE = 165
const ZERO_SIGNATURE = Buffer.alloc(64)

const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'

const APPROVED_MAYAN_CPI_PROXY_INNER_PROGRAMS = new Set([
  SystemProgram.programId.toBase58(),
  TOKEN_PROGRAM_ID.toBase58(),
  TOKEN_2022_PROGRAM_ID.toBase58(),
  ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()
])

// Exact aggregator deployments admitted by the maintained Mayan SDK 15.2.0
// `decentralizeClientSwapInstructions` + `validateJupSwap` boundary.
const REVIEWED_SOURCE_SWAP_PROGRAMS = new Set([
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
  'T1TANpTeScyeqVzzgNViGDNrkQ6qHz9KrSBS4aNXvGT',
  'DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH'
])

const MAYAN_SOURCE_PROGRAMS = new Set([
  SystemProgram.programId.toBase58(),
  ComputeBudgetProgram.programId.toBase58(),
  TOKEN_PROGRAM_ID.toBase58(),
  TOKEN_2022_PROGRAM_ID.toBase58(),
  ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
  MEMO_PROGRAM_ID,
  mayanAddresses.MAYAN_PROGRAM_ID,
  mayanAddresses.AUCTION_PROGRAM_ID,
  mayanAddresses.MCTP_PROGRAM_ID,
  mayanAddresses.FAST_MCTP_PROGRAM_ID,
  mayanAddresses.SWIFT_PROGRAM_ID,
  mayanAddresses.SWIFT_V2_PROGRAM_ID,
  mayanAddresses.FEE_MANAGER_PROGRAM_ID,
  mayanAddresses.WORMHOLE_PROGRAM_ID,
  mayanAddresses.WORMHOLE_SHIM_POST_MESSAGE_PROGRAM_ID,
  mayanAddresses.CCTP_CORE_PROGRAM_ID,
  mayanAddresses.CCTPV2_CORE_PROGRAM_ID,
  mayanAddresses.CCTP_TOKEN_PROGRAM_ID,
  mayanAddresses.CCTPV2_TOKEN_PROGRAM_ID,
  mayanAddresses.SPL_UTILS_PROGRAM_ID
])

function exactRpcInteger(value: number | null, label: string): bigint {
  if (value === null || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Solana RPC returned an invalid ${label}`)
  }
  return BigInt(value)
}

function instructionCanonical(instruction: TransactionInstruction): unknown {
  return {
    programId: instruction.programId.toBase58(),
    keys: instruction.keys.map((key) => ({
      address: key.pubkey.toBase58(),
      signer: key.isSigner,
      writable: key.isWritable
    })),
    data: Buffer.from(instruction.data).toString('base64')
  }
}

function messageCanonical(message: VersionedMessage): unknown {
  return {
    // Solana blockhashes are deliberately refreshed immediately before
    // signing. Bind every durable message field, but keep that short-lived
    // liveness value outside the quote commitment. The signed operation still
    // persists and verifies the exact blockhash and transaction bytes.
    header: {
      required: message.header.numRequiredSignatures,
      readonlySigned: message.header.numReadonlySignedAccounts,
      readonlyUnsigned: message.header.numReadonlyUnsignedAccounts
    },
    staticAccounts: message.staticAccountKeys.map((key) => key.toBase58()),
    instructions: message.compiledInstructions.map((instruction) => ({
      programIdIndex: instruction.programIdIndex,
      accountKeyIndexes: [...instruction.accountKeyIndexes],
      data: Buffer.from(instruction.data).toString('base64')
    })),
    lookups: message.addressTableLookups.map((lookup) => ({
      accountKey: lookup.accountKey.toBase58(),
      writableIndexes: [...lookup.writableIndexes],
      readonlyIndexes: [...lookup.readonlyIndexes]
    }))
  }
}

export interface CrossChainSolanaCommitmentInput {
  readonly providerId: CrossChainSwapProviderId
  readonly protocol: CrossChainSwapProtocolId
  readonly sourceNetworkId: 'solana'
  readonly destinationNetworkId: UnifiedCrossChainSwapOperation['destinationNetworkId']
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly fromAssetOptionId: UnifiedCrossChainSwapOperation['fromAssetOptionId']
  readonly toAssetOptionId: UnifiedCrossChainSwapOperation['toAssetOptionId']
  readonly amountInAtomic: string
  readonly amountOutMinimumAtomic: string
  readonly quoteDeadline: string
  readonly providerQuoteId: string
  readonly message: VersionedMessage
}

export type MayanSolanaCommitmentInput = CrossChainSolanaCommitmentInput

export function calculateCrossChainSolanaPreparedCommitment(
  input: CrossChainSolanaCommitmentInput
): string {
  const canonical = JSON.stringify({
    providerId: input.providerId,
    protocol: input.protocol,
    sourceNetworkId: input.sourceNetworkId,
    destinationNetworkId: input.destinationNetworkId,
    sourceAddress: input.sourceAddress,
    destinationAddress: input.destinationAddress.toLowerCase(),
    fromAssetOptionId: input.fromAssetOptionId,
    toAssetOptionId: input.toAssetOptionId,
    amountInAtomic: input.amountInAtomic,
    amountOutMinimumAtomic: input.amountOutMinimumAtomic,
    quoteDeadline: input.quoteDeadline,
    providerQuoteId: input.providerQuoteId,
    message: messageCanonical(input.message)
  })
  return `0x${createHash('sha256').update(canonical).digest('hex')}`
}

/** Backward-compatible name retained for existing Mayan call sites. */
export const calculateMayanSolanaPreparedCommitment =
  calculateCrossChainSolanaPreparedCommitment

/**
 * Mayan SDK 15.2.0 still wraps direct source-account setup and debit
 * instructions in its CPI proxy even when `skipProxyMayanInstructions` is
 * true. Remove only transparent wrappers around Solana's exact infrastructure
 * programs. The ordinary bundle validator then checks the complete inner
 * instruction semantics, signer roles, accounts, amount, and rent before ARX
 * can compile or sign anything. Protocol and arbitrary-program proxy calls
 * remain rejected.
 */
export function unwrapApprovedMayanCpiProxyInstructions(
  instructions: readonly TransactionInstruction[]
): TransactionInstruction[] {
  return instructions.map((instruction) => {
    if (
      instruction.programId.toBase58() !== mayanAddresses.CPI_PROXY_PROGRAM_ID
    ) {
      return instruction
    }
    const [innerProgram, ...innerKeys] = instruction.keys
    if (
      !innerProgram ||
      innerProgram.isSigner ||
      innerProgram.isWritable ||
      !APPROVED_MAYAN_CPI_PROXY_INNER_PROGRAMS.has(
        innerProgram.pubkey.toBase58()
      )
    ) {
      throw new Error('Mayan route contains an unapproved CPI proxy wrapper')
    }
    return new TransactionInstruction({
      programId: innerProgram.pubkey,
      keys: innerKeys,
      data: Buffer.from(instruction.data)
    })
  })
}

function requiredProtocolProgram(protocol: CrossChainSwapProtocolId): string {
  if (protocol === 'mayan-swift-v2') return mayanAddresses.SWIFT_V2_PROGRAM_ID
  if (protocol === 'mayan-mctp') return mayanAddresses.MCTP_PROGRAM_ID
  if (protocol === 'mayan-fast-mctp') return mayanAddresses.FAST_MCTP_PROGRAM_ID
  if (protocol === 'mayan-wormhole') return mayanAddresses.MAYAN_PROGRAM_ID
  throw new Error('Unsupported Mayan Solana protocol')
}

function u64(data: Buffer, offset: number): bigint {
  if (data.length < offset + 8) throw new Error('Truncated Solana token instruction')
  return data.readBigUInt64LE(offset)
}

function tokenInstructionSpendsWallet(
  instruction: TransactionInstruction,
  source: PublicKey,
  sourceTokenAccount: PublicKey,
  auxiliarySignerKeys: ReadonlySet<string>,
  amountIn: bigint
): boolean {
  if (!instruction.keys.some((key) => key.isSigner && key.pubkey.equals(source))) {
    return false
  }
  const data = Buffer.from(instruction.data)
  const opcode = data[0]
  const key = (index: number) => instruction.keys[index]?.pubkey
  if (opcode === 3) {
    if (
      !key(0)?.equals(sourceTokenAccount) ||
      !key(2)?.equals(source) ||
      u64(data, 1) !== amountIn
    ) {
      throw new Error('Mayan SPL transfer does not match the quoted input')
    }
    return true
  }
  if (opcode === 12) {
    if (
      !key(0)?.equals(sourceTokenAccount) ||
      !key(3)?.equals(source) ||
      u64(data, 1) !== amountIn
    ) {
      throw new Error('Mayan checked SPL transfer does not match the quoted input')
    }
    return true
  }
  if (opcode === 4 || opcode === 13) {
    const delegateIndex = opcode === 4 ? 1 : 2
    const ownerIndex = opcode === 4 ? 2 : 3
    if (
      !key(0)?.equals(sourceTokenAccount) ||
      !key(ownerIndex)?.equals(source) ||
      !key(delegateIndex) ||
      !auxiliarySignerKeys.has(key(delegateIndex)!.toBase58()) ||
      u64(data, 1) !== amountIn
    ) {
      throw new Error('Mayan SPL delegation does not match the quoted input')
    }
    return true
  }
  throw new Error('Mayan requested an unreviewed wallet-authorized SPL instruction')
}

function validateComputeInstruction(instruction: TransactionInstruction): void {
  const kind = ComputeBudgetInstruction.decodeInstructionType(instruction)
  if (kind === 'SetComputeUnitLimit') {
    const units = ComputeBudgetInstruction.decodeSetComputeUnitLimit(instruction).units
    if (!Number.isSafeInteger(units) || units < 1 || units > MAX_COMPUTE_UNITS) {
      throw new Error('Mayan requested an invalid Solana compute-unit limit')
    }
    return
  }
  if (kind === 'SetComputeUnitPrice') {
    const price = ComputeBudgetInstruction.decodeSetComputeUnitPrice(
      instruction
    ).microLamports
    if (price < 0n || price > MAX_PRIORITY_MICROLAMPORTS) {
      throw new Error('Mayan requested an excessive Solana priority fee')
    }
    return
  }
  throw new Error(`Mayan requested unreviewed compute instruction ${kind}`)
}

export interface ValidatedMayanSolanaBundle {
  readonly routeAccountRentLamports: bigint
  readonly sourceTokenAccount?: PublicKey
  readonly lookupTables: readonly AddressLookupTableAccount[]
}

export async function validateMayanSolanaInstructionBundle(input: {
  readonly connection: Connection
  readonly protocol: CrossChainSwapProtocolId
  readonly sourceAsset: MayanAutomaticAsset
  readonly sourceAddress: string
  readonly amountInAtomic: bigint
  readonly instructions: readonly TransactionInstruction[]
  readonly signers: readonly Keypair[]
  readonly lookupTables: readonly AddressLookupTableAccount[]
  readonly hasSeparateSwapMessage: boolean
  readonly reviewedSourceSwapInstruction?: TransactionInstruction
  readonly reviewedSourceSwapLookupTableAddresses?: readonly string[]
}): Promise<ValidatedMayanSolanaBundle> {
  if (input.hasSeparateSwapMessage) {
    throw new Error('Mayan requested an opaque Solana source-side swap')
  }
  if (
    input.instructions.length === 0 ||
    input.instructions.length > MAX_INSTRUCTIONS ||
    input.signers.length > MAX_AUXILIARY_SIGNERS
  ) {
    throw new Error('Mayan returned an invalid Solana instruction bundle')
  }
  const expectedLookupTable = getLookupTableAddress('solana')
  const reviewedLookupTables = new Set(
    input.reviewedSourceSwapLookupTableAddresses ?? []
  )
  const admittedLookupTables = new Set([
    expectedLookupTable,
    ...reviewedLookupTables
  ])
  const actualLookupTables = new Set(
    input.lookupTables.map((lookupTable) => lookupTable.key.toBase58())
  )
  if (
    input.lookupTables.length > 1 + reviewedLookupTables.size ||
    input.lookupTables.some(
      (lookupTable) => !admittedLookupTables.has(lookupTable.key.toBase58())
    ) ||
    [...reviewedLookupTables].some(
      (address) => !actualLookupTables.has(address)
    )
  ) {
    throw new Error('Mayan returned an unexpected Solana lookup table')
  }
  const source = new PublicKey(input.sourceAddress)
  const mint = new PublicKey(input.sourceAsset.canonicalToken)
  const tokenProgram =
    input.sourceAsset.standard === 'spl'
      ? TOKEN_PROGRAM_ID
      : TOKEN_PROGRAM_ID
  const sourceTokenAccount = input.sourceAsset.native
    ? undefined
    : getAssociatedTokenAddressSync(
        mint,
        source,
        false,
        tokenProgram,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
  const auxiliarySignerKeys = new Set(
    input.signers.map((signer) => signer.publicKey.toBase58())
  )
  if (
    auxiliarySignerKeys.size !== input.signers.length ||
    auxiliarySignerKeys.has(source.toBase58())
  ) {
    throw new Error('Mayan returned duplicate or wallet-owned auxiliary signers')
  }
  const instructionPrograms = new Set<string>()
  const usedAuxiliarySigners = new Set<string>()
  const syncNativeAccounts = new Set<string>()
  const ataInstructions: TransactionInstruction[] = []
  let exactInputActions = 0
  let reviewedSourceSwapInstructions = 0
  for (const instruction of input.instructions) {
    const program = instruction.programId.toBase58()
    instructionPrograms.add(program)
    const reviewedSourceSwap =
      instruction === input.reviewedSourceSwapInstruction &&
      REVIEWED_SOURCE_SWAP_PROGRAMS.has(program)
    if (
      (!MAYAN_SOURCE_PROGRAMS.has(program) && !reviewedSourceSwap) ||
      program === mayanAddresses.CPI_PROXY_PROGRAM_ID ||
      instruction.keys.length > MAX_INSTRUCTION_KEYS ||
      instruction.data.length > MAX_INSTRUCTION_DATA
    ) {
      throw new Error(`Mayan requested unreviewed Solana program ${program}`)
    }
    if (reviewedSourceSwap) {
      const sourceInputAccount = sourceTokenAccount
      if (
        !instruction.keys.some(
          (key) => key.isSigner && key.pubkey.equals(source)
        ) ||
        (sourceInputAccount !== undefined &&
          !instruction.keys.some(
            (key) => key.isWritable && key.pubkey.equals(sourceInputAccount)
          ))
      ) {
        throw new Error('Mayan source swap is not bound to the active wallet input')
      }
      reviewedSourceSwapInstructions += 1
    }
    for (const key of instruction.keys) {
      if (!key.isSigner) continue
      const address = key.pubkey.toBase58()
      if (!key.pubkey.equals(source) && !auxiliarySignerKeys.has(address)) {
        throw new Error('Mayan requested an unexpected Solana signer')
      }
      if (auxiliarySignerKeys.has(address)) usedAuxiliarySigners.add(address)
    }
    if (program === ComputeBudgetProgram.programId.toBase58()) {
      validateComputeInstruction(instruction)
    } else if (program === ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()) {
      const data = Buffer.from(instruction.data)
      if (
        !instruction.keys[0]?.pubkey.equals(source) ||
        !instruction.keys[0].isSigner ||
        !instruction.keys[1] ||
        !instruction.keys[2] ||
        !instruction.keys[3] ||
        !instruction.keys[4]?.pubkey.equals(SystemProgram.programId) ||
        !instruction.keys[5] ||
        (data.length !== 0 && !data.equals(Buffer.from([1])))
      ) {
        throw new Error('Mayan requested an invalid associated-token account')
      }
      const ataTokenProgram = instruction.keys[5].pubkey
      if (
        !ataTokenProgram.equals(TOKEN_PROGRAM_ID) &&
        !ataTokenProgram.equals(TOKEN_2022_PROGRAM_ID)
      ) {
        throw new Error('Mayan ATA uses an unreviewed token program')
      }
      const expected = getAssociatedTokenAddressSync(
        instruction.keys[3].pubkey,
        instruction.keys[2].pubkey,
        true,
        ataTokenProgram,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
      if (!expected.equals(instruction.keys[1].pubkey)) {
        throw new Error('Mayan ATA address does not match its mint and owner')
      }
      ataInstructions.push(instruction)
    } else if (
      program === TOKEN_PROGRAM_ID.toBase58() ||
      program === TOKEN_2022_PROGRAM_ID.toBase58()
    ) {
      const data = Buffer.from(instruction.data)
      if (data[0] === 17 && instruction.keys[0]) {
        syncNativeAccounts.add(instruction.keys[0].pubkey.toBase58())
      }
      if (
        sourceTokenAccount &&
        tokenInstructionSpendsWallet(
          instruction,
          source,
          sourceTokenAccount,
          auxiliarySignerKeys,
          input.amountInAtomic
        )
      ) {
        exactInputActions += 1
      }
    }
  }
  if (!instructionPrograms.has(requiredProtocolProgram(input.protocol))) {
    throw new Error('Mayan source bundle omits the selected protocol program')
  }
  let routeAccountRentLamports = 0n
  for (const instruction of input.instructions) {
    if (!instruction.programId.equals(SystemProgram.programId)) continue
    const kind = SystemInstruction.decodeInstructionType(instruction)
    if (kind === 'Transfer') {
      const transfer = SystemInstruction.decodeTransfer(instruction)
      const lamports = BigInt(transfer.lamports)
      if (!transfer.fromPubkey.equals(source)) {
        throw new Error('Mayan System transfer has an unexpected payer')
      }
      if (
        input.sourceAsset.native &&
        lamports === input.amountInAtomic &&
        syncNativeAccounts.has(transfer.toPubkey.toBase58())
      ) {
        exactInputActions += 1
        continue
      }
      if (!auxiliarySignerKeys.has(transfer.toPubkey.toBase58())) {
        throw new Error('Mayan System transfer has an unexpected recipient')
      }
      routeAccountRentLamports += lamports
      continue
    }
    if (kind === 'Create') {
      const creation = SystemInstruction.decodeCreateAccount(instruction)
      if (
        !creation.fromPubkey.equals(source) ||
        !auxiliarySignerKeys.has(creation.newAccountPubkey.toBase58()) ||
        !MAYAN_SOURCE_PROGRAMS.has(creation.programId.toBase58())
      ) {
        throw new Error('Mayan requested an unsafe Solana account creation')
      }
      const expectedRent = exactRpcInteger(
        await input.connection.getMinimumBalanceForRentExemption(creation.space),
        'rent exemption'
      )
      if (BigInt(creation.lamports) !== expectedRent) {
        throw new Error('Mayan account creation is not rent-exact')
      }
      routeAccountRentLamports += expectedRent
      continue
    }
    throw new Error(`Mayan requested unreviewed System instruction ${kind}`)
  }
  const ataAddresses = [...new Set(
    ataInstructions.map((instruction) => instruction.keys[1].pubkey.toBase58())
  )]
  if (ataAddresses.length > 4) {
    throw new Error('Mayan requested too many associated-token accounts')
  }
  if (ataAddresses.length > 0) {
    const infos = await input.connection.getMultipleAccountsInfo(
      ataAddresses.map((address) => new PublicKey(address)),
      'confirmed'
    )
    const missing = infos.filter((info) => !info).length
    if (missing > 0) {
      routeAccountRentLamports +=
        exactRpcInteger(
          await input.connection.getMinimumBalanceForRentExemption(
            TOKEN_ACCOUNT_SIZE
          ),
          'token-account rent'
        ) * BigInt(missing)
    }
  }
  if (
    routeAccountRentLamports > MAX_NON_INPUT_SYSTEM_RENT ||
    (input.reviewedSourceSwapInstruction
      ? reviewedSourceSwapInstructions !== 1 || exactInputActions > 1
      : exactInputActions !== 1) ||
    usedAuxiliarySigners.size !== auxiliarySignerKeys.size
  ) {
    throw new Error('Mayan Solana bundle does not match one exact source debit')
  }
  return {
    routeAccountRentLamports,
    ...(sourceTokenAccount ? { sourceTokenAccount } : {}),
    lookupTables: input.lookupTables
  }
}

function ed25519PublicKey(publicKey: Uint8Array): ReturnType<typeof createPublicKey> {
  const prefix = Buffer.from('302a300506032b6570032100', 'hex')
  return createPublicKey({
    key: Buffer.concat([prefix, Buffer.from(publicKey)]),
    format: 'der',
    type: 'spki'
  })
}

export function assertSignedCrossChainSolanaTransaction(
  transaction: VersionedTransaction,
  expectedSignerAddresses: ReadonlySet<string>
): string {
  const required = transaction.message.header.numRequiredSignatures
  const signerKeys = transaction.message.staticAccountKeys.slice(0, required)
  if (
    required !== expectedSignerAddresses.size ||
    signerKeys.some((key) => !expectedSignerAddresses.has(key.toBase58())) ||
    transaction.signatures.length !== required
  ) {
    throw new Error('Cross-chain Solana transaction has unexpected required signers')
  }
  const message = Buffer.from(transaction.message.serialize())
  for (const [index, publicKey] of signerKeys.entries()) {
    const signature = Buffer.from(transaction.signatures[index])
    if (
      signature.equals(ZERO_SIGNATURE) ||
      !verifySignature(
        null,
        message,
        ed25519PublicKey(publicKey.toBytes()),
        signature
      )
    ) {
      throw new Error('Cross-chain Solana transaction signature is invalid')
    }
  }
  return bs58.encode(transaction.signatures[0])
}

/** Backward-compatible name retained for existing Mayan call sites. */
export const assertSignedMayanSolanaTransaction =
  assertSignedCrossChainSolanaTransaction

function tokenAmount(data: Buffer): bigint {
  if (data.length < TOKEN_ACCOUNT_SIZE) {
    throw new Error('Solana returned a truncated token account')
  }
  return data.readBigUInt64LE(64)
}

function delegatedAmount(data: Buffer): bigint {
  if (data.length < TOKEN_ACCOUNT_SIZE) {
    throw new Error('Solana returned a truncated token account')
  }
  return data.readBigUInt64LE(121)
}

function accountData(account: SimulatedTransactionAccountInfo): Buffer {
  if (!Array.isArray(account.data) || account.data[1] !== 'base64') {
    throw new Error('Solana simulation returned an invalid account encoding')
  }
  return Buffer.from(account.data[0], 'base64')
}

export async function verifyMayanSolanaExecutionSimulation(input: {
  readonly connection: Connection
  readonly transaction: VersionedTransaction
  readonly sourceAsset: MayanAutomaticAsset
  readonly sourceAddress: string
  readonly sourceTokenAccount?: PublicKey
  readonly amountInAtomic: bigint
  readonly networkFeeLamports: bigint
  readonly routeAccountRentLamports: bigint
}): Promise<number | undefined> {
  const source = new PublicKey(input.sourceAddress)
  const addresses = input.sourceTokenAccount
    ? [input.sourceTokenAccount.toBase58(), source.toBase58()]
    : [source.toBase58()]
  const [walletBalance, tokenAccount, simulation] = await Promise.all([
    input.connection.getBalance(source, 'confirmed'),
    input.sourceTokenAccount
      ? input.connection.getAccountInfo(input.sourceTokenAccount, 'confirmed')
      : Promise.resolve(null),
    input.connection.simulateTransaction(input.transaction, {
      commitment: 'confirmed',
      sigVerify: true,
      replaceRecentBlockhash: false,
      accounts: { encoding: 'base64', addresses }
    })
  ])
  if (simulation.value.err) {
    const details = simulation.value.logs?.slice(-3).join(' · ')
    throw new Error(
      `Mayan source simulation failed${details ? `: ${details}` : ''}`
    )
  }
  const returned = simulation.value.accounts
  if (!returned || returned.length !== addresses.length) {
    throw new Error('Solana simulation omitted source account verification')
  }
  if (input.sourceTokenAccount) {
    if (!tokenAccount || !returned[0]) {
      throw new Error('Mayan source token account is unavailable')
    }
    const before = tokenAmount(Buffer.from(tokenAccount.data))
    const afterData = accountData(returned[0])
    const after = tokenAmount(afterData)
    if (
      before < input.amountInAtomic ||
      after !== before - input.amountInAtomic ||
      delegatedAmount(afterData) !== 0n
    ) {
      throw new Error('Mayan simulation does not spend exactly the quoted token input')
    }
  }
  const walletIndex = input.sourceTokenAccount ? 1 : 0
  const walletAfter = returned[walletIndex]
  if (!walletAfter) throw new Error('Solana simulation omitted the source wallet')
  const beforeLamports = exactRpcInteger(walletBalance, 'wallet balance')
  const afterLamports = exactRpcInteger(walletAfter.lamports, 'simulated wallet balance')
  const debit = beforeLamports >= afterLamports
    ? beforeLamports - afterLamports
    : 0n
  const expectedMinimum =
    input.networkFeeLamports +
    (input.sourceAsset.native ? input.amountInAtomic : 0n)
  const expectedMaximum =
    expectedMinimum + input.routeAccountRentLamports + 50_000n
  if (debit < expectedMinimum || debit > expectedMaximum) {
    throw new Error('Mayan simulation debits unexpected SOL from the source wallet')
  }
  const units = simulation.value.unitsConsumed
  return units !== undefined && Number.isSafeInteger(units) && units >= 0
    ? units
    : undefined
}

export function wipeSolanaSigners(signers: readonly Keypair[]): void {
  for (const signer of signers) signer.secretKey.fill(0)
}

export function mayanSolanaInstructionEvidence(
  instructions: readonly TransactionInstruction[]
): readonly unknown[] {
  return instructions.map(instructionCanonical)
}
