import { describe, expect, it } from 'vitest'

import { SensitiveBytes } from '../../src/main/chains/foundation/walletCore'
import {
  buildUnsignedUtxoTransaction,
  createUtxoSigningRequest,
  encodeUtxoSigningRequest,
  signUtxoTransaction,
  transactionIdFromBytes,
  verifySignedUtxoTransaction
} from '../../src/main/chains/utxo/transaction'
import type { HydratedUtxo } from '../../src/main/chains/utxo/types'
import { SIGNING_VECTORS } from './fixtures/signingVectors'

describe('DOGE/LTC/BCH independent full-byte signing vectors', () => {
  for (const vector of SIGNING_VECTORS) {
    it(`matches the independent serialization oracle: ${vector.name}`, async () => {
      const input: HydratedUtxo = {
        txid: vector.input.txid,
        vout: vector.input.vout,
        value: BigInt(vector.input.valueAtomic),
        scriptPubKey: Buffer.from(vector.input.scriptPubKeyHex, 'hex'),
        height: 1,
        addressType: vector.input.addressType,
        derivationPath: vector.derivationPath,
        tokenStatus: 'none'
      }
      const transaction = buildUnsignedUtxoTransaction({
        transactionVersion: vector.transactionVersion,
        inputs: [input],
        outputs: vector.outputs.map((output) => ({
          value: BigInt(output.valueAtomic),
          scriptPubKey: Buffer.from(output.scriptPubKeyHex, 'hex')
        })),
        sequence: vector.input.sequence
      })
      const request = createUtxoSigningRequest({
        chainId: vector.chainId,
        networkId: vector.networkId,
        transaction,
        sighashMode: vector.sighashMode,
        inputs: [input],
        sighashType: vector.sighashType
      })
      const payload = encodeUtxoSigningRequest(request)
      const signed = await signUtxoTransaction(payload, (path) => {
        expect(path).toBe(vector.derivationPath)
        return new SensitiveBytes(Buffer.from(vector.privateKeyHex, 'hex'))
      })

      expect(Buffer.from(signed).toString('hex')).toBe(vector.expectedSignedHex)
      expect(verifySignedUtxoTransaction(payload, signed)).toBe(
        vector.expectedTxid
      )
      expect(transactionIdFromBytes(signed)).toBe(vector.expectedTxid)

      const tampered = Uint8Array.from(signed)
      tampered[tampered.length - 5] ^= 1
      expect(() => verifySignedUtxoTransaction(payload, tampered)).toThrow()
    })
  }
})
