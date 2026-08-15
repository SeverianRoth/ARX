import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  TransactionInstruction
} from '@solana/web3.js'
import {
  createSwiftOrderHash,
  createSwiftRandomKey,
  getAnchorInstructionData,
  getAmountOfFractionalAmount,
  getAssociatedTokenAddress,
  getNormalizeFactor
} from '@mayanfinance/swap-sdk'
import { describe, expect, it, vi } from 'vitest'

import {
  BSC_USDT_CONTRACT,
  MAYAN_CPI_PROXY_PROGRAM_ID,
  MAYAN_FEE_MANAGER_PROGRAM_ID,
  MAYAN_SOLANA_LOOKUP_TABLE,
  MAYAN_SWIFT_V2_SOLANA_PROGRAM_ID,
  SOLANA_USDT_MINT
} from '../src/main/swap/mayanSwiftConfig'
import {
  mayanQuoteFailureMessage,
  validateMayanSwiftInstructions,
  validateMayanSwiftQuote,
  unwrapApprovedMayanCpiProxyInstructions,
  WormholeRouteService
} from '../src/main/swap/wormholeRouteService'
import { BLOCKED_NETWORK_TRANSPORT } from '../src/main/network/transport'
import { PublicStateStore } from '../src/main/wallet/publicStateStore'
import { estimateMayanEvmSourceGas } from '../src/main/swap/mayanAutomaticEvmRouteAdapter'

const SOURCE = '2qcKVUSTNsmXQtjoTcqwevmtoLioxFR12MfFL2RMNjHa'
const DESTINATION = '0xc6d9a8e582839882e955b106b46e3e48f1c22f75'
const AMOUNT_IN = 100_000_000n
const DEADLINE = String(Math.floor(Date.now() / 1_000) + 15 * 60)

function quoteFixture(overrides: Record<string, unknown> = {}): unknown {
  return {
    type: 'SWIFT',
    swiftVersion: 'V2',
    quoteId: '0x00112233445566778899aabbccddeeff',
    memoHex: '0xffeeddccbbaa99887766554433221100',
    fromChain: 'solana',
    toChain: 'bsc',
    fromToken: {
      symbol: 'USDT',
      mint: SOLANA_USDT_MINT,
      contract: SOLANA_USDT_MINT,
      chainId: 0,
      wChainId: 1,
      decimals: 6,
      verified: true,
      standard: 'spl'
    },
    toToken: {
      symbol: 'USDT',
      mint: '8qJSyQprMC57TWKaYEmetUR3UUiTP2M3hXdcvFhkZdmv',
      contract: BSC_USDT_CONTRACT,
      chainId: 56,
      wChainId: 4,
      decimals: 18,
      verified: true,
      standard: 'erc20'
    },
    effectiveAmountIn64: AMOUNT_IN.toString(),
    expectedAmountOut: 99,
    expectedAmountOutBaseUnits: '99000000000000000000',
    minAmountOut: 99,
    minReceived: 99,
    minReceivedBaseUnits: '99000000000000000000',
    slippageBps: 5,
    gasDrop: 0,
    deadline64: DEADLINE,
    referrerBps: 0,
    protocolBps: 0,
    protocolFeeUsd: 0.03,
    swiftInputContract: SOLANA_USDT_MINT,
    swiftInputDecimals: 6,
    swiftInputContractStandard: 'spl',
    swiftMayanContract: MAYAN_SWIFT_V2_SOLANA_PROGRAM_ID,
    swiftAuctionMode: 3,
    gasless: false,
    suggestedPriorityFee: 30_000,
    rentCost: '3000000',
    cancelRelayerFee64: '3064',
    refundRelayerFee64: '12692',
    submitRelayerFee64: '0',
    etaSeconds: 3,
    onlyBridging: false,
    ...overrides
  }
}

function bytes32Address(address: string): Buffer {
  return Buffer.concat([Buffer.alloc(12), Buffer.from(address.slice(2), 'hex')])
}

function writeU64(data: Buffer, offset: number, value: bigint): void {
  data.writeBigUInt64LE(value, offset)
}

function validInstructions() {
  const quote = validateMayanSwiftQuote(
    quoteFixture(),
    AMOUNT_IN,
    '0xffeeddccbbaa99887766554433221100'
  )
  const source = new PublicKey(SOURCE)
  const swiftProgram = new PublicKey(MAYAN_SWIFT_V2_SOLANA_PROGRAM_ID)
  const tokenProgram = new PublicKey(
    'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
  )
  const associatedTokenProgram = new PublicKey(
    'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
  )
  const mint = new PublicKey(SOLANA_USDT_MINT)
  const randomKey = createSwiftRandomKey(quote)
  const orderHash = createSwiftOrderHash(
    quote,
    SOURCE,
    DESTINATION,
    null,
    randomKey.toString('hex'),
    null
  )
  const destinationChain = Buffer.alloc(2)
  destinationChain.writeUInt16LE(4)
  const [state] = PublicKey.findProgramAddressSync(
    [Buffer.from('STATE_SOURCE'), orderHash, destinationChain],
    swiftProgram
  )
  const sourceTokenAccount = getAssociatedTokenAddress(
    mint,
    source,
    false,
    tokenProgram
  )
  const stateTokenAccount = getAssociatedTokenAddress(
    mint,
    state,
    true,
    tokenProgram
  )
  const computeBudget = ComputeBudgetProgram.setComputeUnitPrice({
    microLamports: 30_000
  })
  const createStateTokenAccount = new TransactionInstruction({
    programId: associatedTokenProgram,
    keys: [
      { pubkey: source, isSigner: true, isWritable: true },
      { pubkey: stateTokenAccount, isSigner: false, isWritable: true },
      { pubkey: state, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }
    ],
    data: Buffer.from([1])
  })
  const tokenTransferData = Buffer.alloc(9)
  tokenTransferData[0] = 3
  writeU64(tokenTransferData, 1, AMOUNT_IN)
  const tokenTransfer = new TransactionInstruction({
    programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
    keys: [
      { pubkey: sourceTokenAccount, isSigner: false, isWritable: true },
      { pubkey: stateTokenAccount, isSigner: false, isWritable: true },
      { pubkey: source, isSigner: true, isWritable: false }
    ],
    data: tokenTransferData
  })
  const swiftData = Buffer.alloc(198)
  getAnchorInstructionData('init_order').copy(swiftData, 0)
  writeU64(swiftData, 8, AMOUNT_IN)
  swiftData[16] = 0
  writeU64(swiftData, 17, 0n)
  bytes32Address(DESTINATION).copy(swiftData, 25)
  swiftData.writeUInt16LE(4, 57)
  bytes32Address(BSC_USDT_CONTRACT).copy(swiftData, 59)
  writeU64(
    swiftData,
    91,
    getAmountOfFractionalAmount(
      quote.minAmountOut,
      getNormalizeFactor('bsc', 'SWIFT')
    )
  )
  writeU64(swiftData, 99, 0n)
  writeU64(swiftData, 107, 3064n)
  writeU64(swiftData, 115, 12692n)
  writeU64(swiftData, 123, BigInt(DEADLINE))
  SystemProgram.programId.toBuffer().copy(swiftData, 131)
  swiftData[163] = 0
  swiftData[164] = 0
  swiftData[165] = 3
  randomKey.copy(swiftData, 166)
  const swift = new TransactionInstruction({
    programId: swiftProgram,
    keys: [
      { pubkey: source, isSigner: false, isWritable: false },
      { pubkey: source, isSigner: true, isWritable: true },
      { pubkey: state, isSigner: false, isWritable: true },
      { pubkey: stateTokenAccount, isSigner: false, isWritable: true },
      { pubkey: sourceTokenAccount, isSigner: false, isWritable: true },
      { pubkey: swiftProgram, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      {
        pubkey: new PublicKey(MAYAN_FEE_MANAGER_PROGRAM_ID),
        isSigner: false,
        isWritable: false
      },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
      {
        pubkey: SystemProgram.programId,
        isSigner: false,
        isWritable: false
      }
    ],
    data: swiftData
  })
  const table = new AddressLookupTableAccount({
    key: new PublicKey(MAYAN_SOLANA_LOOKUP_TABLE),
    state: {
      deactivationSlot: 0xffff_ffff_ffff_ffffn,
      lastExtendedSlot: 1,
      lastExtendedSlotStartIndex: 0,
      authority: undefined,
      addresses: []
    }
  })
  return {
    quote,
    computeBudget,
    createStateTokenAccount,
    tokenTransfer,
    swift,
    table
  }
}

describe('Wormhole-family route foundation', () => {
  it('keeps Mayan quotes visible when an unfunded wallet cannot estimate gas', async () => {
    const estimateGas = vi.fn().mockRejectedValue(new Error('insufficient funds'))
    await expect(
      estimateMayanEvmSourceGas(
        { estimateGas } as never,
        '0x000000000000000000000000000000000000dEaD',
        {
          to: '0x2222222222222222222222222222222222222222',
          data: '0x'
        }
      )
    ).resolves.toEqual({ gas: 850_000n, fallback: true })
  })

  it('surfaces Mayan minimum-input failures without leaking transport wrappers', () => {
    expect(
      mayanQuoteFailureMessage({
        code: 'AMOUNT_TOO_SMALL',
        msg: 'Amount too small (min ~1.001 USDT)',
        data: { minAmountIn: 1.001 }
      })
    ).toBe('Minimum for this Wormhole route is 1.001 USDT')
    expect(
      mayanQuoteFailureMessage({ code: 'UNKNOWN', msg: 'Internal detail' })
    ).toBeUndefined()
  })

  it('exposes one Wormhole provider while preserving the selected protocol route internally', () => {
    const service = new WormholeRouteService(
      BLOCKED_NETWORK_TRANSPORT,
      new PublicStateStore('/tmp/arx-wormhole-capabilities-unused.json')
    )
    expect(service.getCapabilities()).toMatchObject({
      supportedProviderIds: ['wormhole'],
      crossChainProvidersByPair: {
        'usdt-solana->usdt-bsc': ['wormhole']
      }
    })
  })

  it('accepts only direct native BSC USDT Swift v2 quotes with bounded refund fees', () => {
    expect(
      validateMayanSwiftQuote(
        quoteFixture(),
        AMOUNT_IN,
        '0xffeeddccbbaa99887766554433221100'
      )
    ).toMatchObject({
      type: 'SWIFT',
      swiftVersion: 'V2',
      swiftAuctionMode: 3
    })
    expect(() =>
      validateMayanSwiftQuote(
        quoteFixture({
          toToken: {
            ...(quoteFixture() as { toToken: Record<string, unknown> }).toToken,
            contract: '0x000000000000000000000000000000000000dEaD'
          }
        }),
        AMOUNT_IN,
        '0xffeeddccbbaa99887766554433221100'
      )
    ).toThrow('outside ARX policy')
    expect(() =>
      validateMayanSwiftQuote(
        quoteFixture({ refundRelayerFee64: AMOUNT_IN.toString() }),
        AMOUNT_IN,
        '0xffeeddccbbaa99887766554433221100'
      )
    ).toThrow('outside ARX policy')
  })

  it('validates the exact local transfer and Swift order fields before signing', () => {
    const {
      quote,
      computeBudget,
      createStateTokenAccount,
      tokenTransfer,
      swift,
      table
    } = validInstructions()
    expect(() =>
      validateMayanSwiftInstructions(
        quote,
        SOURCE,
        DESTINATION,
        [computeBudget, createStateTokenAccount, tokenTransfer, swift],
        [table],
        [],
        false
      )
    ).not.toThrow()

    const altered = new TransactionInstruction({
      programId: swift.programId,
      keys: swift.keys,
      data: Buffer.from(swift.data)
    })
    altered.data[56] ^= 1
    expect(() =>
      validateMayanSwiftInstructions(
        quote,
        SOURCE,
        DESTINATION,
        [computeBudget, createStateTokenAccount, tokenTransfer, altered],
        [table],
        [],
        false
      )
    ).toThrow('does not match the quote')
  })

  it('unwraps only the SDK proxy wrappers for the exact ATA and SPL transfer', () => {
    const {
      quote,
      computeBudget,
      createStateTokenAccount,
      tokenTransfer,
      swift,
      table
    } = validInstructions()
    const wrap = (instruction: TransactionInstruction): TransactionInstruction =>
      new TransactionInstruction({
        programId: new PublicKey(MAYAN_CPI_PROXY_PROGRAM_ID),
        keys: [
          {
            pubkey: instruction.programId,
            isSigner: false,
            isWritable: false
          },
          ...instruction.keys
        ],
        data: Buffer.from(instruction.data)
      })
    const unwrapped = unwrapApprovedMayanCpiProxyInstructions([
      computeBudget,
      wrap(createStateTokenAccount),
      wrap(tokenTransfer),
      swift
    ])
    expect(unwrapped.map((instruction) => instruction.programId.toBase58())).toEqual([
      ComputeBudgetProgram.programId.toBase58(),
      createStateTokenAccount.programId.toBase58(),
      tokenTransfer.programId.toBase58(),
      MAYAN_SWIFT_V2_SOLANA_PROGRAM_ID
    ])
    expect(() =>
      validateMayanSwiftInstructions(
        quote,
        SOURCE,
        DESTINATION,
        unwrapped,
        [table],
        [],
        false
      )
    ).not.toThrow()

    const unapprovedWrapper = new TransactionInstruction({
      programId: new PublicKey(MAYAN_CPI_PROXY_PROGRAM_ID),
      keys: [
        {
          pubkey: Keypair.generate().publicKey,
          isSigner: false,
          isWritable: false
        }
      ],
      data: Buffer.alloc(0)
    })
    expect(() =>
      unwrapApprovedMayanCpiProxyInstructions([unapprovedWrapper])
    ).toThrow('unapproved CPI proxy wrapper')
  })

  it('rejects hosted source-swap programs, extra signers, and unknown lookup tables', () => {
    const {
      quote,
      computeBudget,
      createStateTokenAccount,
      tokenTransfer,
      swift,
      table
    } = validInstructions()
    const unknown = new TransactionInstruction({
      programId: new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'),
      keys: [],
      data: Buffer.alloc(0)
    })
    expect(() =>
      validateMayanSwiftInstructions(
        quote,
        SOURCE,
        DESTINATION,
        [computeBudget, createStateTokenAccount, tokenTransfer, unknown, swift],
        [table],
        [],
        false
      )
    ).toThrow('unapproved Solana program')
    expect(() =>
      validateMayanSwiftInstructions(
        quote,
        SOURCE,
        DESTINATION,
        [computeBudget, createStateTokenAccount, tokenTransfer, swift],
        [table],
        [{ publicKey: SystemProgram.programId }],
        false
      )
    ).toThrow('opaque source swap')

    const wrongTable = new AddressLookupTableAccount({
      key: SystemProgram.programId,
      state: table.state
    })
    expect(() =>
      validateMayanSwiftInstructions(
        quote,
        SOURCE,
        DESTINATION,
        [computeBudget, createStateTokenAccount, tokenTransfer, swift],
        [wrongTable],
        [],
        false
      )
    ).toThrow('unexpected Solana lookup table')
  })
})
