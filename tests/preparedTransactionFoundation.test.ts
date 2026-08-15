import { describe, expect, it, vi } from 'vitest'

import {
  createPreparedTransactionSigner,
  createPreparedTransaction,
  PreparedTransactionStore,
  type PreparedTransaction,
  type PreparedTransactionSigner
} from '../src/main/chains/foundation/preparedTransaction'
import { verifyPreparedTransactionVector } from '../src/main/chains/foundation/testing/prepared'
import { verifyDeterministicVectors } from '../src/main/chains/foundation/testing/vectors'

const CREATED_AT = 1_700_000_000_000

function prepared(expiresAtMs = CREATED_AT + 60_000): PreparedTransaction {
  return createPreparedTransaction({
    chainId: 'test-chain',
    networkId: 'testnet',
    operation: 'send',
    createdAtMs: CREATED_AT,
    expiresAtMs,
    intent: {
      from: 'from-address',
      to: 'to-address',
      assetId: 'test-asset',
      amountAtomic: '123456789',
      fee: {
        assetId: 'test-asset',
        amountAtomic: '42',
        maximum: true
      },
      warnings: ['deterministic preview']
    },
    signing: {
      engine: 'wallet-core',
      format: 'test.SigningInput',
      signedFormat: 'test.SignedTransaction',
      key: { id: 'profile:0', kind: 'vault-profile' },
      payload: Uint8Array.of(1, 2, 3, 4)
    },
    chainData: { nonce: '7' }
  })
}

function signer(
  callback?: (transaction: PreparedTransaction) => void
): PreparedTransactionSigner {
  return createPreparedTransactionSigner({
    async signPrepared(transaction) {
      callback?.(transaction)
      return {
        chainId: transaction.chainId,
        networkId: transaction.networkId,
        preparedCommitment: transaction.commitment,
        signingPayloadHash: transaction.signing.payloadHash,
        format: 'test.SignedTransaction',
        encoded: Uint8Array.of(9, 8, 7),
        transactionId: 'test-txid'
      }
    }
  })
}

describe('prepared transaction foundation', () => {
  it('signs the exact stored preview once and wipes all working copies', async () => {
    let now = CREATED_AT
    const store = new PreparedTransactionStore(() => now)
    const source = prepared()
    const preview = store.add(source)
    expect([...source.signing.payload]).toEqual([0, 0, 0, 0])
    source.signing.payload[0] = 99

    let signerCopy: PreparedTransaction | undefined
    let signedBytes: Uint8Array | undefined
    const broadcast = vi.fn(async (verified) => {
      signedBytes = verified.signed.encoded
      expect([...verified.prepared.signing.payload]).toEqual([1, 2, 3, 4])
      return verified.signed.transactionId
    })

    await expect(
      store.confirm(
        preview.id,
        signer((transaction) => {
          signerCopy = transaction
        }),
        broadcast
      )
    ).resolves.toBe('test-txid')
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(signerCopy && [...signerCopy.signing.payload]).toEqual([0, 0, 0, 0])
    expect(signedBytes && [...signedBytes]).toEqual([0, 0, 0])

    now += 1
    await expect(
      store.confirm(preview.id, signer(), broadcast)
    ).rejects.toMatchObject({ code: 'preview_already_used' })
    expect(broadcast).toHaveBeenCalledTimes(1)
  })

  it('rejects signer-side mutation and mismatched payload attestations', async () => {
    const store = new PreparedTransactionStore(() => CREATED_AT)
    const forged = store.add(prepared())
    await expect(
      store.confirm(
        forged.id,
        { signPrepared: signer().signPrepared } as PreparedTransactionSigner,
        async () => 'unreachable'
      )
    ).rejects.toMatchObject({ code: 'signer_unavailable' })
    await expect(
      store.confirm(forged.id, signer(), async () => 'recovered')
    ).resolves.toBe('recovered')

    const mutation = store.add(prepared())
    await expect(
      store.confirm(
        mutation.id,
        signer((transaction) => {
          transaction.signing.payload[0] ^= 0xff
        }),
        async () => 'unreachable'
      )
    ).rejects.toMatchObject({ code: 'verification_failed' })

    const mismatch = store.add(prepared())
    await expect(
      store.confirm(
        mismatch.id,
        createPreparedTransactionSigner({
          async signPrepared(transaction) {
            return {
              chainId: transaction.chainId,
              networkId: transaction.networkId,
              preparedCommitment: transaction.commitment,
              signingPayloadHash: `sha256:${'0'.repeat(64)}`,
              format: 'bad',
              encoded: Uint8Array.of(1)
            }
          }
        }),
        async () => 'unreachable'
      )
    ).rejects.toMatchObject({ code: 'verification_failed' })

    const formatMismatch = store.add(prepared())
    await expect(
      store.confirm(
        formatMismatch.id,
        createPreparedTransactionSigner({
          async signPrepared(transaction) {
            return {
              chainId: transaction.chainId,
              networkId: transaction.networkId,
              preparedCommitment: transaction.commitment,
              signingPayloadHash: transaction.signing.payloadHash,
              format: 'wrong.SignedTransaction',
              encoded: Uint8Array.of(1)
            }
          }
        }),
        async () => 'unreachable'
      )
    ).rejects.toMatchObject({ code: 'verification_failed' })
  })

  it('runs policy preflight on a disposable exact copy before invoking the signer', async () => {
    const store = new PreparedTransactionStore(() => CREATED_AT)
    const preview = store.add(prepared())
    const sign = vi.fn(signer().signPrepared)
    let preflightCopy: Readonly<PreparedTransaction> | undefined

    await expect(
      store.confirm(
        preview.id,
        createPreparedTransactionSigner({ signPrepared: sign }),
        async () => 'unreachable',
        (transaction) => {
          preflightCopy = transaction
          expect([...transaction.signing.payload]).toEqual([1, 2, 3, 4])
          throw new Error('simulated signing policy rejection')
        }
      )
    ).rejects.toThrow('simulated signing policy rejection')

    expect(sign).not.toHaveBeenCalled()
    expect(preflightCopy && [...preflightCopy.signing.payload]).toEqual([
      0, 0, 0, 0
    ])
  })

  it('rejects invalid runtime metadata before storing a preview', () => {
    expect(() =>
      prepared(Number.MAX_SAFE_INTEGER)
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }))

    const valid = prepared()
    expect(() =>
      createPreparedTransaction({
        ...valid,
        operation: 'unknown' as PreparedTransaction['operation'],
        signing: {
          ...valid.signing,
          payload: Uint8Array.of(1)
        }
      })
    ).toThrowError(expect.objectContaining({ code: 'invalid_request' }))
    valid.signing.payload.fill(0)
  })

  it('returns a stable expired-preview category before signing', async () => {
    let now = CREATED_AT
    const store = new PreparedTransactionStore(() => now)
    const preview = store.add(prepared(CREATED_AT + 1_000))
    now += 1_001
    const validSigner = signer()
    const sign = vi.fn((transaction: PreparedTransaction) =>
      validSigner.signPrepared(transaction)
    )
    const signerBoundary = createPreparedTransactionSigner({
      signPrepared: sign
    })

    await expect(
      store.confirm(preview.id, signerBoundary, async () => undefined)
    ).rejects.toMatchObject({ code: 'preview_expired' })
    expect(sign).not.toHaveBeenCalled()

    now = CREATED_AT
    const expiresDuringSigning = store.add(prepared(CREATED_AT + 1_000))
    const currentSigner = signer()
    const slowSigner = createPreparedTransactionSigner({
      async signPrepared(transaction) {
        const signed = await currentSigner.signPrepared(transaction)
        now += 1_001
        return signed
      }
    })
    const broadcast = vi.fn(async () => undefined)
    await expect(
      store.confirm(expiresDuringSigning.id, slowSigner, broadcast)
    ).rejects.toMatchObject({ code: 'preview_expired' })
    expect(broadcast).not.toHaveBeenCalled()
  })

  it('provides deterministic vector and no-broadcast prepared verification helpers', async () => {
    await expect(
      verifyDeterministicVectors({
        vectors: [
          { name: 'double', input: 2, expected: 4 },
          { name: 'triple', input: 3, expected: 6 }
        ],
        execute: (value) => value * 2
      })
    ).resolves.toHaveLength(2)

    const transaction = prepared()
    await expect(
      verifyPreparedTransactionVector({
        prepared: transaction,
        signer: signer(),
        now: CREATED_AT + 1
      })
    ).resolves.toMatchObject({
      preparedCommitment: transaction.commitment,
      signingPayloadHash: transaction.signing.payloadHash,
      encodedBytes: 3
    })
  })
})
