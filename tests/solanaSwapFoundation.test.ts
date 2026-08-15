import { createHash } from 'node:crypto'

import { BN, BorshInstructionCoder } from '@coral-xyz/anchor'
import { WHIRLPOOL_IDL } from '@orca-so/whirlpools-sdk'
import {
  ACCOUNT_SIZE,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createInitializeAccount3Instruction,
  createSyncNativeInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID
} from '@solana/spl-token'
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  SystemInstruction,
  Transaction,
  TransactionInstruction
} from '@solana/web3.js'
import { describe, expect, it } from 'vitest'

import { getSolanaSwapAsset } from '../src/main/swap/solanaSwapConfig'
import {
  attachSolanaArxFee,
  calculateSettledNativeSolOutputLamports,
  createSolanaArxFeePlan,
  SolanaSwapService,
  validatePreparedTransaction
} from '../src/main/swap/solanaSwapService'
import type { PreparedSolanaVenueSwap } from '../src/main/swap/solanaSwapTypes'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS,
  proportionalFeeAtomic
} from '../src/shared/arxFees'

const RAYDIUM_AMM_V4 = new PublicKey(
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8'
)
const RAYDIUM_CLMM = new PublicKey(
  'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK'
)
const RAYDIUM_CPMM = new PublicKey(
  'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C'
)
const RAYDIUM_ROUTER = new PublicKey(
  'routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS'
)
const ORCA_WHIRLPOOL = new PublicKey(
  'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc'
)
const MEMO_PROGRAM = new PublicKey(
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
)
const COMPUTE_UNITS = 450_000
const PRIORITY_FEE_LAMPORTS = 450
const TEMPORARY_RENT_LAMPORTS = 2_039_280n
const ORCA_CODER = new BorshInstructionCoder(WHIRLPOOL_IDL)

const sol = getSolanaSwapAsset('sol-solana')!
const usdt = getSolanaSwapAsset('usdt-solana')!
const usdc = getSolanaSwapAsset('usdc-solana')!

function randomKey(): PublicKey {
  return Keypair.generate().publicKey
}

function exactInputData(
  discriminator: number | Buffer,
  amountIn: bigint,
  amountOutMinimum: bigint,
  trailingBytes = 0
): Buffer {
  const prefix = typeof discriminator === 'number' ? 1 : discriminator.length
  const data = Buffer.alloc(prefix + 16 + trailingBytes)
  if (typeof discriminator === 'number') data[0] = discriminator
  else discriminator.copy(data)
  data.writeBigUInt64LE(amountIn, prefix)
  data.writeBigUInt64LE(amountOutMinimum, prefix + 8)
  return data
}

function anchorDiscriminator(name: string): Buffer {
  return createHash('sha256').update(`global:${name}`).digest().subarray(0, 8)
}

function addComputeBudget(transaction: Transaction): void {
  transaction.add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNITS }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000n })
  )
}

function withArxFee(
  prepared: Omit<PreparedSolanaVenueSwap, 'arxFee'>
): PreparedSolanaVenueSwap {
  const owner = new PublicKey(prepared.owner)
  const treasury = new PublicKey(ARX_PUBLIC_TREASURY_ADDRESSES.solana)
  const grossAmountIn =
    (prepared.amountIn * 10_000n) /
    BigInt(10_000 - ARX_SWAP_FEE_BASIS_POINTS)
  const feeAmount = proportionalFeeAtomic(
    grossAmountIn,
    ARX_SWAP_FEE_BASIS_POINTS
  )
  if (grossAmountIn - feeAmount !== prepared.amountIn) {
    throw new Error('Test amount does not produce an exact ARX fee split')
  }
  const arxFee = {
    basisPoints: ARX_SWAP_FEE_BASIS_POINTS,
    grossAmountIn,
    feeAmount,
    treasuryAddress: treasury.toBase58(),
    createTreasuryTokenAccount: false
  }
  const feeInstruction = prepared.fromAsset.native
    ? SystemProgram.transfer({
        fromPubkey: owner,
        toPubkey: treasury,
        lamports: feeAmount
      })
    : (() => {
        const treasuryTokenAccount = getAssociatedTokenAddressSync(
          prepared.fromAsset.mint,
          treasury
        )
        Object.assign(arxFee, {
          treasuryTokenAccount: treasuryTokenAccount.toBase58()
        })
        return createTransferCheckedInstruction(
          getAssociatedTokenAddressSync(prepared.fromAsset.mint, owner),
          prepared.fromAsset.mint,
          treasuryTokenAccount,
          owner,
          feeAmount,
          prepared.fromAsset.decimals
        )
      })()
  const firstNonCompute = prepared.transaction.instructions.findIndex(
    (instruction) => !instruction.programId.equals(ComputeBudgetProgram.programId)
  )
  prepared.transaction.instructions.splice(firstNonCompute, 0, feeInstruction)
  return { ...prepared, arxFee }
}

function preparedRaydium(options?: {
  nativeInput?: boolean
  unsafeCloseDestination?: PublicKey
}): PreparedSolanaVenueSwap {
  const owner = Keypair.generate()
  const fromAsset = options?.nativeInput ? sol : usdt
  const amountIn = options?.nativeInput ? 1_000_000n : 10_000_000n
  const amountOutMinimum = 9_000_000n
  const pool = randomKey()
  const sourceAta = getAssociatedTokenAddressSync(usdt.mint, owner.publicKey)
  const destinationAta = getAssociatedTokenAddressSync(
    usdc.mint,
    owner.publicKey
  )
  const transaction = new Transaction()
  transaction.feePayer = owner.publicKey
  transaction.recentBlockhash = randomKey().toBase58()
  addComputeBudget(transaction)

  const auxiliarySigners: Keypair[] = []
  let sourceToken = sourceAta
  if (options?.nativeInput) {
    const temporary = Keypair.generate()
    auxiliarySigners.push(temporary)
    sourceToken = temporary.publicKey
    transaction.add(
      SystemProgram.createAccount({
        fromPubkey: owner.publicKey,
        newAccountPubkey: temporary.publicKey,
        lamports: Number(TEMPORARY_RENT_LAMPORTS + amountIn),
        space: ACCOUNT_SIZE,
        programId: TOKEN_PROGRAM_ID
      }),
      createInitializeAccount3Instruction(
        temporary.publicKey,
        sol.mint,
        owner.publicKey
      ),
      createSyncNativeInstruction(temporary.publicKey)
    )
  }

  transaction.add(
    createAssociatedTokenAccountIdempotentInstruction(
      owner.publicKey,
      destinationAta,
      owner.publicKey,
      usdc.mint
    ),
    new TransactionInstruction({
      programId: RAYDIUM_AMM_V4,
      keys: [
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: pool, isSigner: false, isWritable: true },
        { pubkey: randomKey(), isSigner: false, isWritable: false },
        { pubkey: randomKey(), isSigner: false, isWritable: true },
        { pubkey: randomKey(), isSigner: false, isWritable: true },
        { pubkey: sourceToken, isSigner: false, isWritable: true },
        { pubkey: destinationAta, isSigner: false, isWritable: true },
        { pubkey: owner.publicKey, isSigner: true, isWritable: false }
      ],
      data: exactInputData(16, amountIn, amountOutMinimum)
    })
  )
  if (options?.nativeInput) {
    transaction.add(
      createCloseAccountInstruction(
        sourceToken,
        options.unsafeCloseDestination ?? owner.publicKey,
        owner.publicKey
      )
    )
  }

  return withArxFee({
    providerId: 'raydium',
    deploymentId: 'raydium-test-vector',
    owner: owner.publicKey.toBase58(),
    fromAsset,
    toAsset: usdc,
    amountIn,
    amountOutQuoted: 9_500_000n,
    amountOutMinimum,
    route: {
      kind: 'raydium-route',
      poolAddresses: [pool.toBase58()],
      programIds: [RAYDIUM_AMM_V4.toBase58()],
      associatedTokenAccountMints: [usdc.mint.toBase58()],
      temporaryWrappedSol: Boolean(options?.nativeInput),
      publicRoute: []
    },
    computeUnitEstimate: COMPUTE_UNITS,
    transaction,
    auxiliarySigners,
    blockhash: transaction.recentBlockhash,
    lastValidBlockHeight: 123
  })
}

function preparedOrca(): PreparedSolanaVenueSwap {
  const owner = Keypair.generate()
  const pool = randomKey()
  const source = getAssociatedTokenAddressSync(usdt.mint, owner.publicKey)
  const destination = getAssociatedTokenAddressSync(usdc.mint, owner.publicKey)
  const amountIn = 10_000_000n
  const amountOutMinimum = 9_000_000n
  const data = exactInputData(
    anchorDiscriminator('swap'),
    amountIn,
    amountOutMinimum,
    18
  )
  data[40] = 1
  data[41] = 1
  const transaction = new Transaction()
  transaction.feePayer = owner.publicKey
  transaction.recentBlockhash = randomKey().toBase58()
  addComputeBudget(transaction)
  transaction.add(
    createAssociatedTokenAccountIdempotentInstruction(
      owner.publicKey,
      destination,
      owner.publicKey,
      usdc.mint
    ),
    new TransactionInstruction({
      programId: ORCA_WHIRLPOOL,
      keys: [
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: owner.publicKey, isSigner: true, isWritable: false },
        { pubkey: pool, isSigner: false, isWritable: true },
        { pubkey: source, isSigner: false, isWritable: true },
        { pubkey: randomKey(), isSigner: false, isWritable: true },
        { pubkey: destination, isSigner: false, isWritable: true },
        { pubkey: randomKey(), isSigner: false, isWritable: true },
        { pubkey: randomKey(), isSigner: false, isWritable: true },
        { pubkey: randomKey(), isSigner: false, isWritable: true },
        { pubkey: randomKey(), isSigner: false, isWritable: true },
        { pubkey: randomKey(), isSigner: false, isWritable: true }
      ],
      data
    })
  )
  return withArxFee({
    providerId: 'orca',
    deploymentId: 'orca-test-vector',
    owner: owner.publicKey.toBase58(),
    fromAsset: usdt,
    toAsset: usdc,
    amountIn,
    amountOutQuoted: 9_500_000n,
    amountOutMinimum,
    route: {
      kind: 'orca-whirlpool',
      poolAddresses: [pool.toBase58()],
      programIds: [ORCA_WHIRLPOOL.toBase58()],
      aToB: true,
      associatedTokenAccountMints: [usdc.mint.toBase58()],
      temporaryWrappedSol: false,
      publicRoute: []
    },
    computeUnitEstimate: COMPUTE_UNITS,
    transaction,
    auxiliarySigners: [],
    blockhash: transaction.recentBlockhash,
    lastValidBlockHeight: 123
  })
}

function preparedOrcaTwoHop(options?: {
  remainingVariant?: 'SupplementalTickArraysOne' | 'TransferHookInput'
}): PreparedSolanaVenueSwap {
  const owner = Keypair.generate()
  const pools = [randomKey(), randomKey()]
  const source = getAssociatedTokenAddressSync(usdt.mint, owner.publicKey)
  const destination = getAssociatedTokenAddressSync(
    usdc.mint,
    owner.publicKey
  )
  const amountIn = 10_000_000n
  const amountOutMinimum = 9_000_000n
  const vaults = [randomKey(), randomKey(), randomKey(), randomKey()]
  const ticks = [
    [randomKey(), randomKey(), randomKey(), randomKey()],
    [randomKey(), randomKey(), randomKey(), randomKey()]
  ]
  const oracles = [randomKey(), randomKey()]
  const remainingVariant =
    options?.remainingVariant ?? 'SupplementalTickArraysOne'
  const data = ORCA_CODER.encode('two_hop_swap_v2', {
    amount: new BN(amountIn.toString()),
    other_amount_threshold: new BN(amountOutMinimum.toString()),
    amount_specified_is_input: true,
    a_to_b_one: true,
    a_to_b_two: false,
    sqrt_price_limit_one: new BN('1'),
    sqrt_price_limit_two: new BN('2'),
    remaining_accounts_info: {
      slices: [
        {
          accounts_type: { [remainingVariant]: {} },
          length: 1
        },
        {
          accounts_type: { SupplementalTickArraysTwo: {} },
          length: 1
        }
      ]
    }
  })
  const transaction = new Transaction()
  transaction.feePayer = owner.publicKey
  transaction.recentBlockhash = randomKey().toBase58()
  addComputeBudget(transaction)
  transaction.add(
    createAssociatedTokenAccountIdempotentInstruction(
      owner.publicKey,
      destination,
      owner.publicKey,
      usdc.mint
    ),
    new TransactionInstruction({
      programId: ORCA_WHIRLPOOL,
      keys: [
        { pubkey: pools[0], isSigner: false, isWritable: true },
        { pubkey: pools[1], isSigner: false, isWritable: true },
        { pubkey: usdt.mint, isSigner: false, isWritable: false },
        { pubkey: sol.mint, isSigner: false, isWritable: false },
        { pubkey: usdc.mint, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: source, isSigner: false, isWritable: true },
        ...vaults.map((pubkey) => ({
          pubkey,
          isSigner: false,
          isWritable: true
        })),
        { pubkey: destination, isSigner: false, isWritable: true },
        { pubkey: owner.publicKey, isSigner: true, isWritable: false },
        ...ticks[0].slice(0, 3).map((pubkey) => ({
          pubkey,
          isSigner: false,
          isWritable: true
        })),
        ...ticks[1].slice(0, 3).map((pubkey) => ({
          pubkey,
          isSigner: false,
          isWritable: true
        })),
        ...oracles.map((pubkey) => ({
          pubkey,
          isSigner: false,
          isWritable: true
        })),
        { pubkey: MEMO_PROGRAM, isSigner: false, isWritable: false },
        { pubkey: ticks[0][3], isSigner: false, isWritable: true },
        { pubkey: ticks[1][3], isSigner: false, isWritable: true }
      ],
      data
    })
  )
  return withArxFee({
    providerId: 'orca',
    deploymentId: 'orca-two-hop-test-vector',
    owner: owner.publicKey.toBase58(),
    fromAsset: usdt,
    toAsset: usdc,
    amountIn,
    amountOutQuoted: 9_500_000n,
    amountOutMinimum,
    route: {
      kind: 'orca-whirlpool',
      poolAddresses: pools.map((pool) => pool.toBase58()),
      programIds: [ORCA_WHIRLPOOL.toBase58(), ORCA_WHIRLPOOL.toBase58()],
      aToBByHop: [true, false],
      intermediateMint: sol.mint.toBase58(),
      tickArrayAddressesByHop: ticks.map((hop) =>
        hop.map((address) => address.toBase58())
      ),
      oracleAddresses: oracles.map((oracle) => oracle.toBase58()),
      poolVaultAddresses: vaults.map((vault) => vault.toBase58()),
      sqrtPriceLimits: ['1', '2'],
      associatedTokenAccountMints: [usdc.mint.toBase58()],
      temporaryWrappedSol: false,
      publicRoute: []
    },
    computeUnitEstimate: COMPUTE_UNITS,
    transaction,
    auxiliarySigners: [],
    blockhash: transaction.recentBlockhash,
    lastValidBlockHeight: 123
  })
}

function replaceVenueInstruction(
  prepared: PreparedSolanaVenueSwap,
  instruction: TransactionInstruction,
  pool: PublicKey,
  programId: PublicKey
): PreparedSolanaVenueSwap {
  const index = prepared.transaction.instructions.findIndex((candidate) =>
    candidate.programId.equals(
      prepared.providerId === 'orca' ? ORCA_WHIRLPOOL : RAYDIUM_AMM_V4
    )
  )
  if (index < 0) throw new Error('Test vector has no venue instruction')
  prepared.transaction.instructions[index] = instruction
  return {
    ...prepared,
    route: {
      ...prepared.route,
      poolAddresses: [pool.toBase58()],
      programIds: [programId.toBase58()]
    }
  }
}

const validationContext = {
  temporaryAccountRentLamports: TEMPORARY_RENT_LAMPORTS,
  priorityFeeLamports: PRIORITY_FEE_LAMPORTS
}

describe('Solana direct-swap foundation', () => {
  it('restores retained fee-account rent when settling native SOL output', () => {
    expect(
      calculateSettledNativeSolOutputLamports(
        [81_050_934, 0],
        [79_921_128, 2_039_280],
        0,
        5_000,
        [1]
      )
    ).toBe(914_474n)
  })

  it('settles native SOL output without retained account rent', () => {
    expect(
      calculateSettledNativeSolOutputLamports(
        [10_000_000],
        [10_995_000],
        0,
        5_000
      )
    ).toBe(1_000_000n)
  })

  it('publishes the official Raydium and Orca local-provider lanes', () => {
    const service = new SolanaSwapService({} as never, {} as never)
    expect(service.getCapabilities()).toMatchObject({
      supportedNetworkIds: ['solana'],
      supportedProviderIds: ['raydium', 'orca'],
      providersByNetwork: { solana: ['raydium', 'orca'] }
    })
    service.dispose()
  })

  it('accepts an exact Raydium token route bound to canonical owner accounts', () => {
    expect(() =>
      validatePreparedTransaction(preparedRaydium(), validationContext)
    ).not.toThrow()
  })

  it('rejects Raydium when the SDK changes the exact source account', () => {
    const prepared = preparedRaydium()
    const swap = prepared.transaction.instructions.find((instruction) =>
      instruction.programId.equals(RAYDIUM_AMM_V4)
    )!
    swap.keys[5] = { ...swap.keys[5], pubkey: randomKey() }
    expect(() =>
      validatePreparedTransaction(prepared, validationContext)
    ).toThrow(/source token account/iu)
  })

  it('accepts native SOL only with exact rent funding and owner-bound cleanup', () => {
    expect(() =>
      validatePreparedTransaction(
        preparedRaydium({ nativeInput: true }),
        validationContext
      )
    ).not.toThrow()
  })

  it('funds an empty native fee receiver to rent exemption in the atomic fee transfer', async () => {
    const prepared = preparedRaydium({ nativeInput: true })
    const priorFee = prepared.arxFee!
    const treasury = new PublicKey(priorFee.treasuryAddress)
    const priorFeeIndex = prepared.transaction.instructions.findIndex(
      (instruction) => {
        if (!instruction.programId.equals(SystemProgram.programId)) return false
        try {
          return SystemInstruction.decodeTransfer(instruction).toPubkey.equals(
            treasury
          )
        } catch {
          return false
        }
      }
    )
    expect(priorFeeIndex).toBeGreaterThanOrEqual(0)
    prepared.transaction.instructions.splice(priorFeeIndex, 1)
    const unsignedVenue = { ...prepared, arxFee: undefined }
    const rent = 890_880n
    const plan = await createSolanaArxFeePlan(
      {
        getAccountInfo: async () => null,
        getMinimumBalanceForRentExemption: async () => Number(rent)
      } as never,
      sol,
      priorFee.grossAmountIn
    )

    expect(plan.treasuryRentTopUpLamports).toBe(rent)
    const attached = attachSolanaArxFee(unsignedVenue, plan)
    const feeInstruction = attached.transaction.instructions.find(
      (instruction) => {
        if (!instruction.programId.equals(SystemProgram.programId)) return false
        try {
          return SystemInstruction.decodeTransfer(instruction).toPubkey.equals(
            treasury
          )
        } catch {
          return false
        }
      }
    )!
    expect(
      BigInt(SystemInstruction.decodeTransfer(feeInstruction).lamports)
    ).toBe(plan.feeAmount + rent)
    expect(() =>
      validatePreparedTransaction(attached, validationContext)
    ).not.toThrow()
  })

  it('rejects wrapped-SOL cleanup that sends reclaimed rent elsewhere', () => {
    expect(() =>
      validatePreparedTransaction(
        preparedRaydium({
          nativeInput: true,
          unsafeCloseDestination: randomKey()
        }),
        validationContext
      )
    ).toThrow(/return rent to owner/iu)
  })

  it('accepts an Orca exact-input vector with committed pool direction', () => {
    expect(() =>
      validatePreparedTransaction(preparedOrca(), validationContext)
    ).not.toThrow()
  })

  it('rejects an Orca instruction whose direction differs from the quote', () => {
    const prepared = preparedOrca()
    const swap = prepared.transaction.instructions.find((instruction) =>
      instruction.programId.equals(ORCA_WHIRLPOOL)
    )!
    swap.data[41] = 0
    expect(() =>
      validatePreparedTransaction(prepared, validationContext)
    ).toThrow(/quoted swap direction/iu)
  })

  it('accepts an official atomic Orca two-hop v2 route without an intermediate owner account', () => {
    expect(() =>
      validatePreparedTransaction(preparedOrcaTwoHop(), validationContext)
    ).not.toThrow()
  })

  it('rejects an Orca two-hop route when a pool vault or minimum changes', () => {
    const vaultMutation = preparedOrcaTwoHop()
    const instruction = vaultMutation.transaction.instructions.find(
      (candidate) => candidate.programId.equals(ORCA_WHIRLPOOL)
    )!
    instruction.keys[10] = { ...instruction.keys[10], pubkey: randomKey() }
    expect(() =>
      validatePreparedTransaction(vaultMutation, validationContext)
    ).toThrow(/pool vault/iu)

    const minimumMutation = preparedOrcaTwoHop()
    const minimumInstruction = minimumMutation.transaction.instructions.find(
      (candidate) => candidate.programId.equals(ORCA_WHIRLPOOL)
    )!
    minimumInstruction.data.writeBigUInt64LE(
      minimumMutation.amountOutMinimum - 1n,
      16
    )
    expect(() =>
      validatePreparedTransaction(minimumMutation, validationContext)
    ).toThrow(/quote bounds/iu)
  })

  it('rejects transfer-hook remaining accounts for the classic-token Orca route', () => {
    expect(() =>
      validatePreparedTransaction(
        preparedOrcaTwoHop({ remainingVariant: 'TransferHookInput' }),
        validationContext
      )
    ).toThrow(/unadmitted remaining accounts/iu)
  })

  it('accepts the official Raydium CPMM, CLMM, and two-hop router layouts', () => {
    for (const kind of ['cpmm', 'clmm', 'router'] as const) {
      let prepared = preparedRaydium()
      const owner = new PublicKey(prepared.owner)
      const source = getAssociatedTokenAddressSync(usdt.mint, owner)
      const destination = getAssociatedTokenAddressSync(usdc.mint, owner)
      const pool = randomKey()
      let instruction: TransactionInstruction
      let routeProgram = RAYDIUM_AMM_V4
      if (kind === 'cpmm') {
        routeProgram = RAYDIUM_CPMM
        instruction = new TransactionInstruction({
          programId: RAYDIUM_CPMM,
          keys: [
            { pubkey: owner, isSigner: true, isWritable: false },
            { pubkey: randomKey(), isSigner: false, isWritable: false },
            { pubkey: randomKey(), isSigner: false, isWritable: false },
            { pubkey: pool, isSigner: false, isWritable: true },
            { pubkey: source, isSigner: false, isWritable: true },
            { pubkey: destination, isSigner: false, isWritable: true },
            { pubkey: randomKey(), isSigner: false, isWritable: true },
            { pubkey: randomKey(), isSigner: false, isWritable: true },
            { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
            { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
            { pubkey: usdt.mint, isSigner: false, isWritable: false },
            { pubkey: usdc.mint, isSigner: false, isWritable: false },
            { pubkey: randomKey(), isSigner: false, isWritable: true }
          ],
          data: exactInputData(
            anchorDiscriminator('swap_base_input'),
            prepared.amountIn,
            prepared.amountOutMinimum
          )
        })
      } else if (kind === 'clmm') {
        routeProgram = RAYDIUM_CLMM
        const data = exactInputData(
          anchorDiscriminator('swap_v2'),
          prepared.amountIn,
          prepared.amountOutMinimum,
          17
        )
        data[40] = 1
        instruction = new TransactionInstruction({
          programId: RAYDIUM_CLMM,
          keys: [
            { pubkey: owner, isSigner: true, isWritable: false },
            { pubkey: randomKey(), isSigner: false, isWritable: false },
            { pubkey: pool, isSigner: false, isWritable: true },
            { pubkey: source, isSigner: false, isWritable: true },
            { pubkey: destination, isSigner: false, isWritable: true },
            { pubkey: randomKey(), isSigner: false, isWritable: true },
            { pubkey: randomKey(), isSigner: false, isWritable: true },
            { pubkey: randomKey(), isSigner: false, isWritable: true },
            { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
            { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
            { pubkey: MEMO_PROGRAM, isSigner: false, isWritable: false },
            { pubkey: usdt.mint, isSigner: false, isWritable: false },
            { pubkey: usdc.mint, isSigner: false, isWritable: false }
          ],
          data
        })
      } else {
        instruction = new TransactionInstruction({
          programId: RAYDIUM_ROUTER,
          keys: [
            { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
            { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
            {
              pubkey: ASSOCIATED_TOKEN_PROGRAM_ID,
              isSigner: false,
              isWritable: false
            },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
            { pubkey: owner, isSigner: true, isWritable: false },
            { pubkey: source, isSigner: false, isWritable: true },
            { pubkey: destination, isSigner: false, isWritable: true },
            { pubkey: pool, isSigner: false, isWritable: true }
          ],
          data: exactInputData(
            0,
            prepared.amountIn,
            prepared.amountOutMinimum
          )
        })
      }
      prepared = replaceVenueInstruction(
        prepared,
        instruction,
        pool,
        routeProgram
      )
      expect(() =>
        validatePreparedTransaction(prepared, validationContext)
      ).not.toThrow()
    }
  })

  it('accepts the Orca Token-2022-capable swap_v2 account layout', () => {
    let prepared = preparedOrca()
    const owner = new PublicKey(prepared.owner)
    const source = getAssociatedTokenAddressSync(usdt.mint, owner)
    const destination = getAssociatedTokenAddressSync(usdc.mint, owner)
    const pool = randomKey()
    const data = exactInputData(
      anchorDiscriminator('swap_v2'),
      prepared.amountIn,
      prepared.amountOutMinimum,
      19
    )
    data[40] = 1
    data[41] = 1
    data[42] = 0
    prepared = replaceVenueInstruction(
      prepared,
      new TransactionInstruction({
        programId: ORCA_WHIRLPOOL,
        keys: [
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: MEMO_PROGRAM, isSigner: false, isWritable: false },
          { pubkey: owner, isSigner: true, isWritable: false },
          { pubkey: pool, isSigner: false, isWritable: true },
          { pubkey: usdt.mint, isSigner: false, isWritable: false },
          { pubkey: usdc.mint, isSigner: false, isWritable: false },
          { pubkey: source, isSigner: false, isWritable: true },
          { pubkey: randomKey(), isSigner: false, isWritable: true },
          { pubkey: destination, isSigner: false, isWritable: true },
          { pubkey: randomKey(), isSigner: false, isWritable: true },
          { pubkey: randomKey(), isSigner: false, isWritable: true },
          { pubkey: randomKey(), isSigner: false, isWritable: true },
          { pubkey: randomKey(), isSigner: false, isWritable: true },
          { pubkey: randomKey(), isSigner: false, isWritable: true }
        ],
        data
      }),
      pool,
      ORCA_WHIRLPOOL
    )
    expect(() =>
      validatePreparedTransaction(prepared, validationContext)
    ).not.toThrow()
  })

  it('rejects unquoted programs even when all amounts look valid', () => {
    const prepared = preparedRaydium()
    prepared.transaction.add(
      new TransactionInstruction({
        programId: ASSOCIATED_TOKEN_PROGRAM_ID,
        keys: [],
        data: Buffer.from([9])
      })
    )
    expect(() =>
      validatePreparedTransaction(prepared, validationContext)
    ).toThrow(/unexpected associated-token operation/iu)
  })
})
