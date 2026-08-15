import { describe, expect, it, vi } from 'vitest'

import {
  createChainAccountDeriver,
  type ChainAccountDerivationRequest
} from '../../../src/main/chains/foundation/adapter'
import { createDeterministicFakeTransport } from '../../../src/main/chains/foundation/testing/fakeTransport'
import {
  decodeTronAddress,
  isValidTronAddress,
  tronAddressFromPublicKey
} from '../../../src/main/chains/tron/address'
import { createTronAdapter } from '../../../src/main/chains/tron/adapter'
import type { TronNetworkConfig } from '../../../src/main/chains/tron/types'
import {
  TRON_RECIPIENT,
  TRON_SOURCE,
  TRON_THIRD_ADDRESS,
  TRON_USDT,
  TRON_VECTOR_NOW
} from './fixtures'

const TEST_NETWORK: TronNetworkConfig = {
  networkId: 'tron-test',
  displayName: 'TRON deterministic test network',
  fullNodeUrl: 'http://127.0.0.1:8090',
  solidityNodeUrl: 'https://solidity.example.invalid',
  isTestnet: true,
  broadcastPolicy: 'testnet-only',
  genesisParentHash: '1'.repeat(64),
  historyScanBlocks: 2,
  energySafetyMultiplierBps: 12_000,
  tokens: []
}

describe('TRON address and derivation compatibility', () => {
  it('matches pinned Wallet Core public-key, hex, and Base58Check vectors', () => {
    for (const vector of [TRON_SOURCE, TRON_RECIPIENT, TRON_THIRD_ADDRESS]) {
      const fromPublicKey = tronAddressFromPublicKey(
        Buffer.from(vector.publicKey, 'hex')
      )
      expect(fromPublicKey).toMatchObject({
        base58: vector.base58,
        hex: vector.hex
      })
      expect(decodeTronAddress(vector.base58)).toMatchObject({ hex: vector.hex })
      expect(decodeTronAddress(`0x${vector.hex.toUpperCase()}`)).toMatchObject({
        base58: vector.base58,
        hex: vector.hex
      })
    }
    expect(decodeTronAddress(TRON_USDT.base58).hex).toBe(TRON_USDT.hex)
  })

  it('rejects malformed checksums, wrong network prefixes, and Ethereum hex', () => {
    const badChecksum = `${TRON_SOURCE.base58.slice(0, -1)}f`
    expect(isValidTronAddress(badChecksum)).toBe(false)
    expect(() => decodeTronAddress(badChecksum)).toThrowError(
      expect.objectContaining({ code: 'invalid_address' })
    )
    expect(() =>
      decodeTronAddress(`42${TRON_SOURCE.hex.slice(2)}`)
    ).toThrowError(expect.objectContaining({ code: 'invalid_address' }))
    expect(() => decodeTronAddress(TRON_SOURCE.hex.slice(2))).toThrowError(
      expect.objectContaining({ code: 'invalid_address' })
    )
    expect(() => tronAddressFromPublicKey(new Uint8Array(64))).toThrowError(
      expect.objectContaining({ code: 'verification_failed' })
    )
  })

  it("requests Wallet Core coin 195 at m/44'/195'/account'/0/address", async () => {
    let captured: ChainAccountDerivationRequest | undefined
    const derive = vi.fn(async (request: ChainAccountDerivationRequest) => {
      captured = request
      return {
        address: TRON_SOURCE.base58,
        publicKey: Buffer.from(TRON_SOURCE.publicKey, 'hex'),
        derivationPath: request.derivationPath
      }
    })
    const adapter = createTronAdapter(
      {
        transport: createDeterministicFakeTransport().transport,
        deriver: createChainAccountDeriver({ derivePublicAccount: derive }),
        now: () => TRON_VECTOR_NOW
      },
      { networks: [TEST_NETWORK] }
    )
    const key = { id: 'vault:test', kind: 'vault-profile' } as const
    const account = await adapter.derivePublicAccount({
      networkId: TEST_NETWORK.networkId,
      key,
      accountIndex: 7,
      addressIndex: 9
    })

    expect(captured).toEqual({
      chainId: 'tron',
      networkId: TEST_NETWORK.networkId,
      engine: 'wallet-core',
      key,
      derivationPath: "m/44'/195'/7'/0/9",
      coinType: 195,
      options: { publicKeyType: 'secp256k1Extended' }
    })
    expect(account).toMatchObject({
      address: TRON_SOURCE.base58,
      derivationPath: "m/44'/195'/7'/0/9",
      accountId: `tron:${TEST_NETWORK.networkId}:${TRON_SOURCE.base58}`,
      metadata: {
        hexAddress: TRON_SOURCE.hex,
        accountIndex: 7,
        addressIndex: 9
      }
    })
    await expect(
      adapter.validateAddress({
        networkId: TEST_NETWORK.networkId,
        address: TRON_SOURCE.hex
      })
    ).resolves.toMatchObject({
      valid: true,
      normalizedAddress: TRON_SOURCE.base58
    })
    await expect(
      adapter.getReceiveAddress({
        networkId: TEST_NETWORK.networkId,
        account,
        addressIndex: 9
      })
    ).resolves.toMatchObject({ address: TRON_SOURCE.base58 })
  })

  it('fails closed when the derivation boundary returns a mismatched public key', async () => {
    const adapter = createTronAdapter(
      {
        transport: createDeterministicFakeTransport().transport,
        deriver: createChainAccountDeriver({
          async derivePublicAccount(request) {
            return {
              address: TRON_SOURCE.base58,
              publicKey: Buffer.from(TRON_RECIPIENT.publicKey, 'hex'),
              derivationPath: request.derivationPath
            }
          }
        }),
        now: () => TRON_VECTOR_NOW
      },
      { networks: [TEST_NETWORK] }
    )
    await expect(
      adapter.derivePublicAccount({
        networkId: TEST_NETWORK.networkId,
        key: { id: 'vault:test', kind: 'vault-profile' },
        accountIndex: 0
      })
    ).rejects.toMatchObject({ code: 'verification_failed' })
  })
})
