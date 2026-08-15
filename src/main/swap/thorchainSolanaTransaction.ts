import { createHash } from 'node:crypto'

import {
  PublicKey,
  SystemInstruction,
  SystemProgram,
  Transaction,
  TransactionInstruction
} from '@solana/web3.js'

const MEMO_PROGRAM_ID = new PublicKey(
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
)
const MAX_MEMO_BYTES = 256

export interface ThorchainSolanaIntent {
  readonly sourceAddress: string
  readonly inboundAddress: string
  readonly amountLamports: bigint
  readonly memo: string
  readonly blockhash: string
  readonly lastValidBlockHeight: number
}

export function buildThorchainSolanaTransaction(
  intent: ThorchainSolanaIntent
): Transaction {
  if (
    intent.amountLamports <= 0n ||
    intent.amountLamports > 0xffff_ffff_ffff_ffffn
  ) {
    throw new Error('THORChain SOL amount is outside the u64 range')
  }
  const memo = Buffer.from(intent.memo, 'utf8')
  if (memo.byteLength === 0 || memo.byteLength > MAX_MEMO_BYTES) {
    throw new Error('THORChain Solana memo is outside ARX policy')
  }
  if (
    !Number.isSafeInteger(intent.lastValidBlockHeight) ||
    intent.lastValidBlockHeight <= 0
  ) {
    throw new Error('THORChain Solana blockhash lifetime is invalid')
  }
  const source = new PublicKey(intent.sourceAddress)
  const transaction = new Transaction({
    feePayer: source,
    recentBlockhash: intent.blockhash
  })
  transaction.lastValidBlockHeight = intent.lastValidBlockHeight
  transaction.add(
    SystemProgram.transfer({
      fromPubkey: source,
      toPubkey: new PublicKey(intent.inboundAddress),
      lamports: intent.amountLamports
    }),
    new TransactionInstruction({
      keys: [{ pubkey: source, isSigner: true, isWritable: true }],
      data: memo,
      programId: MEMO_PROGRAM_ID
    })
  )
  return transaction
}

export function validateThorchainSolanaTransaction(input: {
  readonly intent: ThorchainSolanaIntent
  readonly transaction: Transaction
}): void {
  const source = new PublicKey(input.intent.sourceAddress)
  const vault = new PublicKey(input.intent.inboundAddress)
  const transaction = input.transaction
  if (
    !transaction.feePayer?.equals(source) ||
    transaction.recentBlockhash !== input.intent.blockhash ||
    transaction.lastValidBlockHeight !== input.intent.lastValidBlockHeight ||
    transaction.instructions.length !== 2
  ) {
    throw new Error('THORChain Solana transaction changed its envelope')
  }
  const transfer = transaction.instructions[0]
  if (!transfer.programId.equals(SystemProgram.programId)) {
    throw new Error('THORChain Solana source omitted the system transfer')
  }
  const decoded = SystemInstruction.decodeTransfer(transfer)
  if (
    !decoded.fromPubkey.equals(source) ||
    !decoded.toPubkey.equals(vault) ||
    BigInt(decoded.lamports) !== input.intent.amountLamports
  ) {
    throw new Error('THORChain Solana transfer changed after review')
  }
  const memo = transaction.instructions[1]
  if (
    !memo.programId.equals(MEMO_PROGRAM_ID) ||
    memo.keys.length !== 1 ||
    !memo.keys[0].pubkey.equals(source) ||
    !memo.keys[0].isSigner ||
    !memo.keys[0].isWritable ||
    Buffer.from(memo.data).toString('utf8') !== input.intent.memo
  ) {
    throw new Error('THORChain Solana memo changed after review')
  }
}

export function calculateThorchainSolanaCommitment(input: {
  readonly intent: ThorchainSolanaIntent
  readonly transaction: Transaction
  readonly destinationOptionId: string
  readonly destinationAddress: string
  readonly amountOutMinimumThorAtomic: bigint
}): string {
  validateThorchainSolanaTransaction(input)
  return `0x${createHash('sha256')
    .update(
      JSON.stringify({
        sourceAddress: input.intent.sourceAddress,
        inboundAddress: input.intent.inboundAddress,
        amountLamports: input.intent.amountLamports.toString(),
        memo: input.intent.memo,
        blockhash: input.intent.blockhash,
        lastValidBlockHeight: input.intent.lastValidBlockHeight,
        destinationOptionId: input.destinationOptionId,
        destinationAddress: input.destinationAddress,
        amountOutMinimumThorAtomic:
          input.amountOutMinimumThorAtomic.toString(),
        message: Buffer.from(input.transaction.serializeMessage()).toString(
          'base64'
        )
      })
    )
    .digest('hex')}`
}
