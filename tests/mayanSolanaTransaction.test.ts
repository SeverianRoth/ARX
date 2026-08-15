import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID
} from '@solana/spl-token'
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type Connection
} from '@solana/web3.js'
import { describe, expect, it } from 'vitest'

import { getMayanAutomaticAsset } from '../src/main/swap/mayanAutomaticConfig'
import { createMayanAutomaticSolanaRouteAdapters } from '../src/main/swap/mayanAutomaticSolanaRouteAdapter'
import {
  assertSignedMayanSolanaTransaction,
  calculateMayanSolanaPreparedCommitment,
  unwrapApprovedMayanCpiProxyInstructions,
  validateMayanSolanaInstructionBundle
} from '../src/main/swap/mayanSolanaTransaction'

const SWIFT_V2 = new PublicKey('mayan34VedncxdK2XobtvWFDXQASUTBXhUVzt2kKgny')
const JUPITER_V6 = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4')

function fakeConnection(): Connection {
  return {
    getMultipleAccountsInfo: async () => [],
    getMinimumBalanceForRentExemption: async () => 2_039_280
  } as unknown as Connection
}

function fixture(amount = 1_000_000n) {
  const wallet = Keypair.generate()
  const asset = getMayanAutomaticAsset('usdc-solana')!
  const sourceTokenAccount = getAssociatedTokenAddressSync(
    new PublicKey(asset.canonicalToken),
    wallet.publicKey
  )
  const destination = Keypair.generate().publicKey
  const transfer = createTransferInstruction(
    sourceTokenAccount,
    destination,
    wallet.publicKey,
    amount,
    [],
    TOKEN_PROGRAM_ID
  )
  const protocol = new TransactionInstruction({
    programId: SWIFT_V2,
    keys: [{ pubkey: wallet.publicKey, isSigner: false, isWritable: false }],
    data: Buffer.from([1])
  })
  return { wallet, asset, amount, instructions: [transfer, protocol] }
}

describe('Mayan Solana source transaction foundation', () => {
  it('lets the MCTP quote API decide indirect Solana input eligibility without WH', () => {
    const adapters = createMayanAutomaticSolanaRouteAdapters(
      {} as never,
      {} as never
    )
    const mctp = adapters.find((adapter) => adapter.providerId === 'mayan-mctp')!
    expect(mctp.supportedPairs.has('usdc-solana->usdc-base')).toBe(true)
    expect(mctp.supportedPairs.has('usdt-solana->usdc-base')).toBe(true)
    expect(adapters.map((adapter) => adapter.providerId)).not.toContain(
      'mayan-wormhole'
    )
  })

  it('admits one exact direct token debit and rejects a mismatched amount', async () => {
    const value = fixture()
    const validated = await validateMayanSolanaInstructionBundle({
      connection: fakeConnection(),
      protocol: 'mayan-swift-v2',
      sourceAsset: value.asset,
      sourceAddress: value.wallet.publicKey.toBase58(),
      amountInAtomic: value.amount,
      instructions: value.instructions,
      signers: [],
      lookupTables: [],
      hasSeparateSwapMessage: false
    })
    expect(validated.sourceTokenAccount?.toBase58()).toBe(
      getAssociatedTokenAddressSync(
        new PublicKey(value.asset.canonicalToken),
        value.wallet.publicKey
      ).toBase58()
    )
    await expect(
      validateMayanSolanaInstructionBundle({
        connection: fakeConnection(),
        protocol: 'mayan-swift-v2',
        sourceAsset: value.asset,
        sourceAddress: value.wallet.publicKey.toBase58(),
        amountInAtomic: value.amount + 1n,
        instructions: value.instructions,
        signers: [],
        lookupTables: [],
        hasSeparateSwapMessage: false
      })
    ).rejects.toThrow(/quoted input/iu)
  })

  it('strictly unwraps the SDK CPI proxy regression before full validation', async () => {
    const value = fixture()
    const wrap = (
      instruction: TransactionInstruction,
      innerFlags = { isSigner: false, isWritable: false }
    ): TransactionInstruction =>
      new TransactionInstruction({
        programId: new PublicKey(
          'D8C8iW6zmoKg5TRr8nQ7h14TMWqQX8FiBdj2ju5MF3wa'
        ),
        keys: [
          { pubkey: instruction.programId, ...innerFlags },
          ...instruction.keys
        ],
        data: Buffer.from(instruction.data)
      })

    const normalized = unwrapApprovedMayanCpiProxyInstructions([
      wrap(value.instructions[0]),
      value.instructions[1]
    ])
    expect(normalized.map((instruction) => instruction.programId.toBase58())).toEqual([
      TOKEN_PROGRAM_ID.toBase58(),
      SWIFT_V2.toBase58()
    ])
    await expect(
      validateMayanSolanaInstructionBundle({
        connection: fakeConnection(),
        protocol: 'mayan-swift-v2',
        sourceAsset: value.asset,
        sourceAddress: value.wallet.publicKey.toBase58(),
        amountInAtomic: value.amount,
        instructions: normalized,
        signers: [],
        lookupTables: [],
        hasSeparateSwapMessage: false
      })
    ).resolves.toMatchObject({})

    for (const programId of [
      SystemProgram.programId,
      TOKEN_2022_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID
    ]) {
      expect(
        unwrapApprovedMayanCpiProxyInstructions([
          wrap(
            new TransactionInstruction({
              programId,
              keys: [],
              data: Buffer.alloc(0)
            })
          )
        ])[0].programId.equals(programId)
      ).toBe(true)
    }
    expect(() =>
      unwrapApprovedMayanCpiProxyInstructions([
        wrap(
          new TransactionInstruction({
            programId: Keypair.generate().publicKey,
            keys: [],
            data: Buffer.alloc(0)
          })
        )
      ])
    ).toThrow(/unapproved CPI proxy wrapper/iu)
    expect(() =>
      unwrapApprovedMayanCpiProxyInstructions([
        wrap(value.instructions[0], { isSigner: true, isWritable: false })
      ])
    ).toThrow(/unapproved CPI proxy wrapper/iu)
  })

  it('admits only the SDK-reviewed indirect source swap bound to the wallet input', async () => {
    const value = fixture()
    const sourceTokenAccount = getAssociatedTokenAddressSync(
      new PublicKey(value.asset.canonicalToken),
      value.wallet.publicKey
    )
    const sourceSwap = new TransactionInstruction({
      programId: JUPITER_V6,
      keys: [
        { pubkey: value.wallet.publicKey, isSigner: true, isWritable: true },
        { pubkey: sourceTokenAccount, isSigner: false, isWritable: true }
      ],
      data: Buffer.from([1])
    })
    const protocol = value.instructions[1]
    await expect(
      validateMayanSolanaInstructionBundle({
        connection: fakeConnection(),
        protocol: 'mayan-swift-v2',
        sourceAsset: value.asset,
        sourceAddress: value.wallet.publicKey.toBase58(),
        amountInAtomic: value.amount,
        instructions: [sourceSwap, protocol],
        signers: [],
        lookupTables: [],
        hasSeparateSwapMessage: false,
        reviewedSourceSwapInstruction: sourceSwap,
        reviewedSourceSwapLookupTableAddresses: []
      })
    ).resolves.toMatchObject({
      sourceTokenAccount
    })
    const wrongInput = new TransactionInstruction({
      programId: JUPITER_V6,
      keys: [
        { pubkey: value.wallet.publicKey, isSigner: true, isWritable: true },
        { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true }
      ],
      data: Buffer.from([1])
    })
    await expect(
      validateMayanSolanaInstructionBundle({
        connection: fakeConnection(),
        protocol: 'mayan-swift-v2',
        sourceAsset: value.asset,
        sourceAddress: value.wallet.publicKey.toBase58(),
        amountInAtomic: value.amount,
        instructions: [wrongInput, protocol],
        signers: [],
        lookupTables: [],
        hasSeparateSwapMessage: false,
        reviewedSourceSwapInstruction: wrongInput,
        reviewedSourceSwapLookupTableAddresses: []
      })
    ).rejects.toThrow(/active wallet input/iu)
  })

  it('binds the route intent and message while deliberately excluding blockhash', () => {
    const value = fixture()
    const build = (blockhash: string) =>
      new TransactionMessage({
        payerKey: value.wallet.publicKey,
        recentBlockhash: blockhash,
        instructions: value.instructions
      }).compileToV0Message()
    const fields = {
      providerId: 'mayan-swift' as const,
      protocol: 'mayan-swift-v2' as const,
      sourceNetworkId: 'solana' as const,
      destinationNetworkId: 'ethereum' as const,
      sourceAddress: value.wallet.publicKey.toBase58(),
      destinationAddress: '0x000000000000000000000000000000000000dEaD',
      fromAssetOptionId: 'usdc-solana' as const,
      toAssetOptionId: 'usdc-ethereum' as const,
      amountInAtomic: value.amount.toString(),
      amountOutMinimumAtomic: '990000',
      quoteDeadline: '2030-01-01T00:00:00.000Z',
      providerQuoteId: 'quote-1'
    }
    const first = calculateMayanSolanaPreparedCommitment({
      ...fields,
      message: build(Keypair.generate().publicKey.toBase58())
    })
    const second = calculateMayanSolanaPreparedCommitment({
      ...fields,
      message: build(Keypair.generate().publicKey.toBase58())
    })
    expect(first).toBe(second)
    expect(
      calculateMayanSolanaPreparedCommitment({
        ...fields,
        amountOutMinimumAtomic: '990001',
        message: build(Keypair.generate().publicKey.toBase58())
      })
    ).not.toBe(first)
  })

  it('cryptographically verifies every required versioned-transaction signer', () => {
    const value = fixture()
    const auxiliary = Keypair.generate()
    const signerInstruction = new TransactionInstruction({
      programId: SWIFT_V2,
      keys: [
        { pubkey: value.wallet.publicKey, isSigner: true, isWritable: false },
        { pubkey: auxiliary.publicKey, isSigner: true, isWritable: false }
      ],
      data: Buffer.from([2])
    })
    const message = new TransactionMessage({
      payerKey: value.wallet.publicKey,
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      instructions: [signerInstruction]
    }).compileToV0Message()
    const transaction = new VersionedTransaction(message)
    transaction.sign([value.wallet, auxiliary])
    expect(
      assertSignedMayanSolanaTransaction(
        transaction,
        new Set([
          value.wallet.publicKey.toBase58(),
          auxiliary.publicKey.toBase58()
        ])
      )
    ).toMatch(/^[1-9A-HJ-NP-Za-km-z]+$/u)
    transaction.signatures[1][0] ^= 1
    expect(() =>
      assertSignedMayanSolanaTransaction(
        transaction,
        new Set([
          value.wallet.publicKey.toBase58(),
          auxiliary.publicKey.toBase58()
        ])
      )
    ).toThrow(/signature is invalid/iu)
  })
})
