import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token'
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type Connection
} from '@solana/web3.js'
import { serializeLayout, toChainId } from '@wormhole-foundation/sdk-base'
import {
  relayInstructionsLayout,
  signedQuoteLayout,
  toUniversal
} from '@wormhole-foundation/sdk-definitions'
import { describe, expect, it } from 'vitest'

import {
  circleV2Contracts,
  circleV2Domains,
  solanaExecutorId
} from '../src/main/swap/cctpExecutorUpstream'
import { CircleCctpSolanaRouteAdapter } from '../src/main/swap/circleCctpSolanaRouteAdapter'
import { validateCctpSolanaTransaction } from '../src/main/swap/circleCctpSolanaTransaction'
import { getWormholeAutomaticAsset } from '../src/main/swap/wormholeAutomaticConfig'

const sourceAsset = getWormholeAutomaticAsset('usdc-solana')!
const destinationAsset = getWormholeAutomaticAsset('usdc-ethereum')!
const destinationAddress = '0x2222222222222222222222222222222222222222'
const amount = 1_000_000n
const deadline = new Date('2030-01-02T03:04:05.000Z')

function pda(program: PublicKey, label: string, extra: readonly Buffer[] = []) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(label), ...extra],
    program
  )[0]
}

function u32(value: number): Buffer {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32LE(value)
  return bytes
}

function vector(value: Buffer): Buffer {
  return Buffer.concat([u32(value.length), value])
}

function fixture(tamperAmount = false) {
  const source = Keypair.generate()
  const event = Keypair.generate()
  const payee = Keypair.generate().publicKey
  const tokenMessenger = new PublicKey(
    circleV2Contracts.Mainnet!.Solana!.tokenMessengerV2
  )
  const messageTransmitter = new PublicKey(
    circleV2Contracts.Mainnet!.Solana!.messageTransmitterV2
  )
  const usdc = new PublicKey(sourceAsset.token)
  const sourceAta = getAssociatedTokenAddressSync(usdc, source.publicKey, true)
  const domain = circleV2Domains.Mainnet.Ethereum
  const destination = Buffer.from(
    toUniversal(destinationAsset.chain, destinationAddress).toUint8Array()
  )
  const depositData = Buffer.alloc(96)
  Buffer.from([215, 60, 61, 46, 114, 55, 128, 176]).copy(depositData, 0)
  depositData.writeBigUInt64LE(tamperAmount ? amount + 1n : amount, 8)
  depositData.writeUInt32LE(domain, 16)
  destination.copy(depositData, 20)
  const deposit = new TransactionInstruction({
    programId: tokenMessenger,
    keys: [
      { pubkey: source.publicKey, isSigner: true, isWritable: false },
      { pubkey: source.publicKey, isSigner: true, isWritable: true },
      { pubkey: pda(tokenMessenger, 'sender_authority'), isSigner: false, isWritable: false },
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: pda(tokenMessenger, 'denylist_account', [source.publicKey.toBuffer()]), isSigner: false, isWritable: false },
      { pubkey: pda(messageTransmitter, 'message_transmitter'), isSigner: false, isWritable: true },
      { pubkey: pda(tokenMessenger, 'token_messenger'), isSigner: false, isWritable: false },
      { pubkey: pda(tokenMessenger, 'remote_token_messenger', [Buffer.from(domain.toString())]), isSigner: false, isWritable: false },
      { pubkey: pda(tokenMessenger, 'token_minter'), isSigner: false, isWritable: false },
      { pubkey: pda(tokenMessenger, 'local_token', [usdc.toBuffer()]), isSigner: false, isWritable: true },
      { pubkey: usdc, isSigner: false, isWritable: true },
      { pubkey: event.publicKey, isSigner: true, isWritable: true },
      { pubkey: messageTransmitter, isSigner: false, isWritable: false },
      { pubkey: tokenMessenger, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: pda(tokenMessenger, '__event_authority'), isSigner: false, isWritable: false },
      { pubkey: tokenMessenger, isSigner: false, isWritable: false }
    ],
    data: depositData
  })
  const signedQuote = Buffer.from(
    serializeLayout(signedQuoteLayout, {
      quote: {
        prefix: 'EQ01',
        quoterAddress: new Uint8Array(20).fill(1),
        payeeAddress: payee.toBytes(),
        srcChain: toChainId(sourceAsset.chain),
        dstChain: toChainId(destinationAsset.chain),
        expiryTime: deadline,
        baseFee: 1n,
        dstGasPrice: 1n,
        srcPrice: 1n,
        dstPrice: 1n
      },
      signature: new Uint8Array(65).fill(3)
    })
  )
  const relay = Buffer.from(
    serializeLayout(relayInstructionsLayout, {
      requests: [
        {
          request: {
            type: 'GasInstruction',
            gasLimit: 250_000n,
            msgValue: 0n
          }
        }
      ]
    })
  )
  const fee = Buffer.alloc(8)
  fee.writeBigUInt64LE(5_000n)
  const chain = Buffer.alloc(2)
  chain.writeUInt16LE(toChainId(destinationAsset.chain))
  const executorData = Buffer.concat([
    Buffer.from('6d6b572597c07773', 'hex'),
    fee,
    chain,
    destination,
    source.publicKey.toBuffer(),
    vector(signedQuote),
    vector(Buffer.from('4552433201', 'hex')),
    vector(relay)
  ])
  const executor = new TransactionInstruction({
    programId: new PublicKey(solanaExecutorId.Mainnet!),
    keys: [
      { pubkey: source.publicKey, isSigner: true, isWritable: true },
      { pubkey: payee, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }
    ],
    data: executorData
  })
  const transaction = new VersionedTransaction(
    new TransactionMessage({
      payerKey: source.publicKey,
      recentBlockhash: PublicKey.default.toBase58(),
      instructions: [deposit, executor]
    }).compileToV0Message()
  )
  return { source, event, transaction, sourceAta }
}

describe('Circle CCTP v2 Solana foundation', () => {
  it('advertises issuer-native Solana USDC egress lanes only', () => {
    const adapter = new CircleCctpSolanaRouteAdapter({} as never, {} as never)
    expect(adapter.supportedPairs.has('usdc-solana->usdc-base')).toBe(true)
    expect(adapter.supportedPairs.has('usdt-solana->usdc-base')).toBe(false)
  })

  it('pins the exact Circle burn and Executor request', async () => {
    const value = fixture()
    const result = await validateCctpSolanaTransaction({
      connection: {} as Connection,
      transaction: value.transaction,
      auxiliarySigners: [value.event.publicKey],
      sourceAsset,
      destinationAsset,
      sourceAddress: value.source.publicKey.toBase58(),
      destinationAddress,
      amountInAtomic: amount,
      quoteDeadline: deadline.toISOString()
    })
    expect(result.sourceTokenAccount.toBase58()).toBe(value.sourceAta.toBase58())
    expect(result.protocolFeeLamports).toBe(5_000n)
    expect(result.providerQuoteId).toMatch(/^0x[0-9a-f]{64}$/u)
  })

  it('rejects a provider transaction that burns more USDC than reviewed', async () => {
    const value = fixture(true)
    await expect(
      validateCctpSolanaTransaction({
        connection: {} as Connection,
        transaction: value.transaction,
        auxiliarySigners: [value.event.publicKey],
        sourceAsset,
        destinationAsset,
        sourceAddress: value.source.publicKey.toBase58(),
        destinationAddress,
        amountInAtomic: amount,
        quoteDeadline: deadline.toISOString()
      })
    ).rejects.toThrow(/burn intent/u)
  })
})
