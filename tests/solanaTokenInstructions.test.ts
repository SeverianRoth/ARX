import { PublicKey } from '@solana/web3.js'
import { describe, expect, it } from 'vitest'

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID
} from '../src/main/wallet/solanaTokenInstructions'

const owner = new PublicKey('HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk')
const mint = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')
const expectedAta = new PublicKey(
  '5N3f1tj9v1vc5TUZ8S7mCAnVmjVKrfnzXWhxLaxyZAgt'
)

describe('minimal SPL Token instruction helpers', () => {
  it('derives the canonical associated token account', () => {
    expect(getAssociatedTokenAddressSync(mint, owner).toBase58()).toBe(
      expectedAta.toBase58()
    )
  })

  it('matches the canonical associated-token-account instruction layout', () => {
    const instruction = createAssociatedTokenAccountInstruction(
      owner,
      expectedAta,
      owner,
      mint
    )

    expect(instruction.programId.toBase58()).toBe(
      ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()
    )
    expect(instruction.data.toString('hex')).toBe('')
    expect(
      instruction.keys.map(({ pubkey, isSigner, isWritable }) => ({
        pubkey: pubkey.toBase58(),
        isSigner,
        isWritable
      }))
    ).toEqual([
      { pubkey: owner.toBase58(), isSigner: true, isWritable: true },
      { pubkey: expectedAta.toBase58(), isSigner: false, isWritable: true },
      { pubkey: owner.toBase58(), isSigner: false, isWritable: false },
      { pubkey: mint.toBase58(), isSigner: false, isWritable: false },
      {
        pubkey: '11111111111111111111111111111111',
        isSigner: false,
        isWritable: false
      },
      {
        pubkey: TOKEN_PROGRAM_ID.toBase58(),
        isSigner: false,
        isWritable: false
      }
    ])
  })

  it('matches the canonical TransferChecked instruction layout', () => {
    const destination = ASSOCIATED_TOKEN_PROGRAM_ID
    const instruction = createTransferCheckedInstruction(
      expectedAta,
      mint,
      destination,
      owner,
      1_234_567n,
      6
    )

    expect(instruction.programId.toBase58()).toBe(TOKEN_PROGRAM_ID.toBase58())
    expect(instruction.data.toString('hex')).toBe('0c87d612000000000006')
    expect(
      instruction.keys.map(({ pubkey, isSigner, isWritable }) => ({
        pubkey: pubkey.toBase58(),
        isSigner,
        isWritable
      }))
    ).toEqual([
      { pubkey: expectedAta.toBase58(), isSigner: false, isWritable: true },
      { pubkey: mint.toBase58(), isSigner: false, isWritable: false },
      {
        pubkey: destination.toBase58(),
        isSigner: false,
        isWritable: true
      },
      { pubkey: owner.toBase58(), isSigner: true, isWritable: false }
    ])
  })
})
