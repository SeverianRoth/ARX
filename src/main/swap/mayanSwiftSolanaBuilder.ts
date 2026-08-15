import {
  addresses as mayanAddresses,
  createSwiftFromSolanaInstructions,
  decentralizeClientSwapInstructions,
  getAddressLookupTableAccounts,
  getAmountOfFractionalAmount,
  getQuoteSuitableReferrerAddress,
  getSdkVersion,
  validateJupSwap,
  type Quote,
  type ReferrerAddresses,
  type SolanaClientSwap
} from '@mayanfinance/swap-sdk'
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  unpackMint
} from '@solana/spl-token'
import {
  PublicKey,
  type AddressLookupTableAccount,
  type Connection,
  type Keypair,
  type TransactionInstruction
} from '@solana/web3.js'
import { z } from 'zod'

import { ARX_MAYAN_REFERRER_ADDRESSES } from '../../shared/arxFees'

import type { NetworkTransport } from '../network/transport'
import { MAYAN_PRICE_API } from './mayanSwiftConfig'

const REQUEST_TIMEOUT_MS = 15_000
const MAX_SWAP_ACCOUNTS = 96
const MAX_SWAP_INSTRUCTION_BYTES = 16_384
const MAX_SWAP_LOOKUP_TABLES = 8

function arxReferrerAddress(quote: Quote): string {
  const address = getQuoteSuitableReferrerAddress(
    quote,
    ARX_MAYAN_REFERRER_ADDRESSES as ReferrerAddresses
  )
  if (!address) {
    throw new Error('Mayan Swift route cannot bind the configured ARX referrer')
  }
  return address
}

const instructionInfoSchema = z
  .object({
    programId: z.string().min(32).max(64),
    accounts: z
      .array(
        z.object({
          pubkey: z.string().min(32).max(64),
          isSigner: z.boolean(),
          isWritable: z.boolean()
        })
      )
      .max(MAX_SWAP_ACCOUNTS),
    data: z.string().max(MAX_SWAP_INSTRUCTION_BYTES)
  })
  .strict()

const solanaClientSwapSchema = z
  .object({
    computeBudgetInstructions: z.array(instructionInfoSchema).max(4).optional(),
    setupInstructions: z.array(instructionInfoSchema).max(8).optional(),
    swapInstruction: instructionInfoSchema,
    cleanupInstruction: instructionInfoSchema.nullable().optional(),
    addressLookupTableAddresses: z
      .array(z.string().min(32).max(64))
      .max(MAX_SWAP_LOOKUP_TABLES),
    maxAccountsFilled: z.boolean().optional().default(false)
  })
  .passthrough()

const errorSchema = z
  .object({
    message: z.string().max(240).optional(),
    msg: z.string().max(240).optional()
  })
  .passthrough()

export interface BuiltMayanSwiftSolanaInstructions {
  readonly instructions: readonly TransactionInstruction[]
  readonly signers: readonly Keypair[]
  readonly lookupTables: readonly AddressLookupTableAccount[]
  readonly swapMessageV0Params: null
  readonly reviewedSourceSwapInstruction?: TransactionInstruction
  readonly reviewedSourceSwapLookupTableAddresses: readonly string[]
}

async function reviewedMiddleMintStandard(input: {
  readonly contract: string
  readonly decimals: number
  readonly connection: Connection
}): Promise<'spl' | 'spl2022'> {
  const address = new PublicKey(input.contract)
  const account = await input.connection.getAccountInfo(address, 'confirmed')
  if (!account) {
    throw new Error('Mayan Swift middle-token mint is unavailable')
  }
  const tokenProgram = account.owner.equals(TOKEN_PROGRAM_ID)
    ? TOKEN_PROGRAM_ID
    : account.owner.equals(TOKEN_2022_PROGRAM_ID)
      ? TOKEN_2022_PROGRAM_ID
      : undefined
  if (!tokenProgram) {
    throw new Error('Mayan Swift returned an unsupported Solana middle-token contract')
  }
  const mint = unpackMint(address, account, tokenProgram)
  if (!mint.isInitialized || mint.decimals !== input.decimals) {
    throw new Error('Mayan Swift middle-token mint does not match the quote')
  }
  return tokenProgram.equals(TOKEN_2022_PROGRAM_ID) ? 'spl2022' : 'spl'
}

function indirectSwiftSwapUrl(input: {
  readonly quote: Quote
  readonly sourceAddress: string
  readonly stateAddress: string
}): string {
  const quote = input.quote
  if (
    quote.type !== 'SWIFT' ||
    quote.fromChain !== 'solana' ||
    !quote.swiftInputContract ||
    quote.minMiddleAmount === undefined
  ) {
    throw new Error('Mayan returned an invalid indirect Solana Swift route')
  }
  const endpoint = MAYAN_PRICE_API.replace(/\/quote$/u, '/get-swap/solana')
  const params: Record<string, string | number | boolean | undefined> = {
    minMiddleAmount: quote.minMiddleAmount,
    middleToken: quote.swiftInputContract,
    userWallet: input.sourceAddress,
    slippageBps: quote.slippageBps,
    fromToken: quote.fromToken.contract,
    amountIn64: quote.effectiveAmountIn64,
    depositMode: 'SWIFT',
    fillMaxAccounts: false,
    chainName: quote.fromChain,
    userLedger: input.stateAddress,
    maxSwapAccounts: quote.maxSwapAccounts,
    maxSwapDataLength: quote.maxSwapDataLength,
    sdkVersion: getSdkVersion()
  }
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value))
  }
  return `${endpoint}?${search.toString()}`
}

async function fetchReviewedSourceSwap(input: {
  readonly quote: Quote
  readonly sourceAddress: string
  readonly stateAddress: string
  readonly stateTokenAccount: PublicKey
  readonly connection: Connection
  readonly transport: NetworkTransport
  readonly signal?: AbortSignal
}): Promise<{
  readonly instructions: readonly TransactionInstruction[]
  readonly swapInstruction: TransactionInstruction
  readonly lookupTables: readonly AddressLookupTableAccount[]
  readonly lookupTableAddresses: readonly string[]
}> {
  const response = await input.transport.fetch(
    indirectSwiftSwapUrl({
      quote: input.quote,
      sourceAddress: input.sourceAddress,
      stateAddress: input.stateAddress
    }),
    {
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      signal: input.signal
        ? AbortSignal.any([
            input.signal,
            AbortSignal.timeout(REQUEST_TIMEOUT_MS)
          ])
        : AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    }
  )
  const body: unknown = await response.json()
  if (!response.ok) {
    const failure = errorSchema.safeParse(body)
    throw new Error(
      failure.success
        ? failure.data.message ?? failure.data.msg ?? 'Mayan source swap is unavailable'
        : 'Mayan source swap is unavailable'
    )
  }
  const parsed = solanaClientSwapSchema.parse(body)
  const source = new PublicKey(input.sourceAddress)
  const sourceSwap = decentralizeClientSwapInstructions(
    parsed as unknown as SolanaClientSwap,
    input.connection,
    source
  )
  // Reuse the maintained SDK's exact Jupiter/Titan/DFlow discriminator,
  // destination-account, setup, cleanup, and priority-fee validation.
  validateJupSwap(
    sourceSwap,
    input.stateTokenAccount,
    source
  )
  const lookupTableAddresses = [
    ...new Set(sourceSwap.addressLookupTableAddresses)
  ]
  if (lookupTableAddresses.length > MAX_SWAP_LOOKUP_TABLES) {
    throw new Error('Mayan source swap requested too many lookup tables')
  }
  const lookupTables = await getAddressLookupTableAccounts(
    lookupTableAddresses,
    input.connection
  )
  const returnedLookupTables = new Set(
    lookupTables.map((lookupTable) => lookupTable.key.toBase58())
  )
  if (
    lookupTables.length !== lookupTableAddresses.length ||
    lookupTableAddresses.some((address) => !returnedLookupTables.has(address))
  ) {
    throw new Error('Mayan source swap lookup table is unavailable')
  }
  return {
    instructions: [
      ...sourceSwap.computeBudgetInstructions,
      ...sourceSwap.setupInstructions,
      sourceSwap.swapInstruction,
      ...(sourceSwap.cleanupInstruction ? [sourceSwap.cleanupInstruction] : [])
    ],
    swapInstruction: sourceSwap.swapInstruction,
    lookupTables,
    lookupTableAddresses
  }
}

/**
 * Wraps @mayanfinance/swap-sdk 15.2.0's maintained Swift builder.
 *
 * Direct routes are delegated unchanged. For an indirect Solana input, the
 * upstream builder performs one non-injectable cross-fetch call to
 * `/get-swap/solana`. ARX makes that exact request through NetworkTransport,
 * validates it with the SDK, and combines it with the SDK-built Swift v2 init
 * instruction. This is the smallest local adapter needed to preserve ARX's
 * mandatory proxy boundary; protocol serialization remains upstream-owned.
 */
export async function createMayanSwiftSolanaInstructions(input: {
  readonly quote: Quote
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly connection: Connection
  readonly transport: NetworkTransport
  readonly signal?: AbortSignal
}): Promise<BuiltMayanSwiftSolanaInstructions> {
  const quote = input.quote
  if (quote.type !== 'SWIFT' || quote.fromChain !== 'solana') {
    throw new Error('The pinned Swift Solana builder received the wrong route')
  }
  const direct = quote.fromToken.contract === quote.swiftInputContract
  if (direct) {
    const result = await createSwiftFromSolanaInstructions(
      quote,
      input.sourceAddress,
      input.destinationAddress,
      arxReferrerAddress(quote),
      input.connection,
      {
        separateSwapTx: false,
        skipProxyMayanInstructions: true,
        customPayload: null,
        swiftRefundAddress: input.sourceAddress
      }
    )
    if (result.swapMessageV0Params !== null) {
      throw new Error('Mayan returned an unexpected separate source swap')
    }
    return {
      instructions: result.instructions,
      signers: result.signers,
      lookupTables: result.lookupTables,
      swapMessageV0Params: null,
      reviewedSourceSwapLookupTableAddresses: []
    }
  }
  if (
    !quote.swiftInputContract ||
    quote.swiftInputDecimals === undefined ||
    quote.minMiddleAmount === undefined
  ) {
    throw new Error('Mayan indirect Swift route omitted its middle token')
  }
  const middleMinimumAtomic = getAmountOfFractionalAmount(
    quote.minMiddleAmount,
    quote.swiftInputDecimals
  )
  if (middleMinimumAtomic <= 0n) {
    throw new Error('Mayan indirect Swift route has no enforceable middle minimum')
  }
  const middleStandard = await reviewedMiddleMintStandard({
    contract: quote.swiftInputContract,
    decimals: quote.swiftInputDecimals,
    connection: input.connection
  })
  // This clone selects the SDK's fully local direct branch solely to obtain
  // the canonical Swift v2 init instruction. The order hash already commits
  // to swiftInputContract; the substituted amount is the same middle minimum
  // used by the SDK's indirect branch.
  const bridgeQuote = {
    ...quote,
    fromToken: {
      ...quote.fromToken,
      contract: quote.swiftInputContract,
      mint: quote.swiftInputContract,
      decimals: quote.swiftInputDecimals,
      standard: middleStandard
    },
    effectiveAmountIn64: middleMinimumAtomic.toString()
  } as Quote
  const bridge = await createSwiftFromSolanaInstructions(
    bridgeQuote,
    input.sourceAddress,
    input.destinationAddress,
    arxReferrerAddress(quote),
    input.connection,
    {
      separateSwapTx: false,
      skipProxyMayanInstructions: true,
      customPayload: null,
      swiftRefundAddress: input.sourceAddress
    }
  )
  const swiftProgram = new PublicKey(mayanAddresses.SWIFT_V2_PROGRAM_ID)
  const swiftInstructions = bridge.instructions.filter((instruction) =>
    instruction.programId.equals(swiftProgram)
  )
  if (
    swiftInstructions.length !== 1 ||
    bridge.signers.length !== 0 ||
    bridge.swapMessageV0Params !== null
  ) {
    throw new Error('Mayan SDK returned an invalid Swift v2 bridge instruction')
  }
  const swiftInstruction = swiftInstructions[0]
  const state = swiftInstruction.keys[2]?.pubkey
  const stateTokenAccount = swiftInstruction.keys[3]?.pubkey
  if (!state || !stateTokenAccount) {
    throw new Error('Mayan Swift v2 instruction omitted its state accounts')
  }
  const sourceSwap = await fetchReviewedSourceSwap({
    quote,
    sourceAddress: input.sourceAddress,
    stateAddress: state.toBase58(),
    stateTokenAccount,
    connection: input.connection,
    transport: input.transport,
    signal: input.signal
  })
  const lookupTables = new Map<string, AddressLookupTableAccount>()
  for (const lookupTable of [...bridge.lookupTables, ...sourceSwap.lookupTables]) {
    lookupTables.set(lookupTable.key.toBase58(), lookupTable)
  }
  return {
    instructions: [...sourceSwap.instructions, swiftInstruction],
    signers: [],
    lookupTables: [...lookupTables.values()],
    swapMessageV0Params: null,
    reviewedSourceSwapInstruction: sourceSwap.swapInstruction,
    reviewedSourceSwapLookupTableAddresses: sourceSwap.lookupTableAddresses
  }
}
