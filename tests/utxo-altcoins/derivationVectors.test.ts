import { BIP32Factory } from 'bip32'
import { mnemonicToSeedSync } from 'bip39'
import * as ecc from 'tiny-secp256k1'
import { describe, expect, it } from 'vitest'

import { BITCOIN_CASH_DEFINITION } from '../../src/main/chains/bitcoinCash/module'
import { DOGECOIN_DEFINITION } from '../../src/main/chains/dogecoin/module'
import { LITECOIN_DEFINITION } from '../../src/main/chains/litecoin/module'
import { addressFromPublicKey } from '../../src/main/chains/utxo/address'
import type {
  UtxoAddressType,
  UtxoChainDefinition
} from '../../src/main/chains/utxo/types'

const bip32 = BIP32Factory(ecc)
const PUBLIC_BIP39_VECTOR =
  'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote'

interface DerivationVector {
  definition: UtxoChainDefinition
  networkId: string
  addressType: UtxoAddressType
  expectedPath: string
  expectedPrivateKeyHex: string
  expectedPublicKeyHex: string
  expectedAddress: string
}

const VECTORS: readonly DerivationVector[] = [
  {
    definition: DOGECOIN_DEFINITION,
    networkId: 'dogecoin-mainnet',
    addressType: 'legacy',
    expectedPath: "m/44'/3'/0'/0/0",
    expectedPrivateKeyHex:
      'bcac54f1b5e7addea9a0eb4876095477975fdff397a37fc133c713d2782b20b2',
    expectedPublicKeyHex:
      '028df5c5ff4af74130220bc00d3ec5a6c08a587f7bf9038be679e47980a63ff871',
    expectedAddress: 'DTdKu8YgcxoXyjFCDtCeKimaZzsK27rcwT'
  },
  {
    definition: LITECOIN_DEFINITION,
    networkId: 'litecoin-mainnet',
    addressType: 'legacy',
    expectedPath: "m/44'/2'/0'/0/0",
    expectedPrivateKeyHex:
      '5b523e9aaeea16fd545238e98ab4f7d8c03e20b85b23b835f3dba70c24199840',
    expectedPublicKeyHex:
      '02eb96488da938bc16b8d406afff030cb9b3c37b3c2c178d055be631ba2ab66bbc',
    expectedAddress: 'LM54SL3omxGsf2eTZWGrGrqoGy4NVTrj6c'
  },
  {
    definition: LITECOIN_DEFINITION,
    networkId: 'litecoin-mainnet',
    addressType: 'nested-segwit',
    expectedPath: "m/49'/2'/0'/0/0",
    expectedPrivateKeyHex:
      '43939708c16241e47781724f04c2e95c48fa857bcc61b54b7c70be1418251c0f',
    expectedPublicKeyHex:
      '039987a37562a942b11dd5401fc66688e61789469379435fdd5f7760ece8e4ff53',
    expectedAddress: 'MCtPFWzDadmSdGAJXnrE4KpcHTuMpqn14m'
  },
  {
    definition: LITECOIN_DEFINITION,
    networkId: 'litecoin-mainnet',
    addressType: 'native-segwit',
    expectedPath: "m/84'/2'/0'/0/0",
    expectedPrivateKeyHex:
      'f5ab4ce6359edda674580304914d518458e8398e5a8f979e05fc6811c472b7be',
    expectedPublicKeyHex:
      '03c8ff5571fc52a85a571236d6910fad30504b5733c54daa81739df43e1f82437c',
    expectedAddress: 'ltc1q8jt4qvxlwgych9gtme82egrxce9ush0ue9z7nz'
  },
  {
    definition: BITCOIN_CASH_DEFINITION,
    networkId: 'bitcoin-cash-mainnet',
    addressType: 'legacy',
    expectedPath: "m/44'/145'/0'/0/0",
    expectedPrivateKeyHex:
      '72f3446b193e0ebd2755f57d1c5d10b08f53b8e598e9fb236af231a5b7f82bbe',
    expectedPublicKeyHex:
      '023342708de6a3557949806aa20f4a2d37e4e3e8a3314ebc211e0ef99b98234763',
    expectedAddress:
      'bitcoincash:qpj2p3ykvwktp9uvx5dpkq3uv3zqd5n67qcjtlynnp'
  }
]

describe('independent BIP39/BIP32 derivation vectors', () => {
  const root = bip32.fromSeed(mnemonicToSeedSync(PUBLIC_BIP39_VECTOR))

  for (const vector of VECTORS) {
    it(`matches ${vector.definition.chainId} path, key, and address`, () => {
      const path = vector.definition.derivationPath(
        vector.networkId,
        vector.addressType,
        0,
        0,
        0
      )
      const derived = root.derivePath(path)
      expect(path).toBe(vector.expectedPath)
      expect(Buffer.from(derived.privateKey ?? []).toString('hex')).toBe(
        vector.expectedPrivateKeyHex
      )
      expect(Buffer.from(derived.publicKey).toString('hex')).toBe(
        vector.expectedPublicKeyHex
      )
      expect(
        addressFromPublicKey(
          vector.definition,
          vector.definition.networks[vector.networkId],
          derived.publicKey,
          vector.addressType
        )
      ).toBe(vector.expectedAddress)
    })
  }
})
