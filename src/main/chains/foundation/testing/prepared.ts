import type { JsonObject } from '../adapter'
import {
  assertPreparedTransactionIntegrity,
  clonePreparedTransaction,
  disposePreparedTransaction,
  disposeSignedTransaction,
  verifySignedPreparedTransaction,
  type PreparedTransaction,
  type PreparedTransactionSigner,
  type Sha256Commitment,
  type SignedTransaction
} from '../preparedTransaction'

export interface PreparedVerificationResult {
  preparedCommitment: Sha256Commitment
  signingPayloadHash: Sha256Commitment
  encodedBytes: number
}

/** Deterministic no-broadcast verifier used by per-chain vector suites. */
export async function verifyPreparedTransactionVector<
  TData extends JsonObject = JsonObject
>(options: {
  prepared: PreparedTransaction<TData>
  signer: PreparedTransactionSigner<TData>
  assertSigned?: (signed: SignedTransaction) => Promise<void> | void
  now?: number
}): Promise<PreparedVerificationResult> {
  const prepared = clonePreparedTransaction(options.prepared)
  let signed: SignedTransaction | undefined
  try {
    assertPreparedTransactionIntegrity(prepared)
    signed = await options.signer.signPrepared(prepared)
    assertPreparedTransactionIntegrity(prepared)
    const verified = verifySignedPreparedTransaction(
      prepared,
      signed,
      options.now ?? Date.now()
    )
    await options.assertSigned?.(verified.signed)
    return {
      preparedCommitment: prepared.commitment,
      signingPayloadHash: prepared.signing.payloadHash,
      encodedBytes: signed.encoded.byteLength
    }
  } finally {
    disposePreparedTransaction(prepared)
    if (signed) disposeSignedTransaction(signed)
  }
}
