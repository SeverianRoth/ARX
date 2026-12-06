import { createHash } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  createChainAccountDeriver,
  type ChainAccountDerivationResult
} from '../src/main/chains/foundation/adapter'
import { createTestChainTransport } from '../src/main/chains/foundation/transport'
import {
  PinnedWalletCoreBridge,
  SensitiveBytes
} from '../src/main/chains/foundation/walletCore'
import { verifySignedPreparedTransaction } from '../src/main/chains/foundation/preparedTransaction'
import { WasmWalletCoreHost } from '../src/main/chains/foundation/wasmWalletCoreHost'
import { ThorMayaNativeAdapter } from '../src/main/chains/thorMayaNative/adapter'
import {
  normalizeThorMayaAddress,
  thorMayaAddressFromPublicKey
} from '../src/main/chains/thorMayaNative/address'
import {
  MAYACHAIN_NATIVE_ASSET_ID,
  MAYACHAIN_NATIVE_NETWORK,
  THORCHAIN_COIN_TYPE,
  THORCHAIN_NATIVE_ASSET_ID,
  THORCHAIN_NATIVE_NETWORK,
  thorMayaDerivationPath
} from '../src/main/chains/thorMayaNative/config'
import { ARX_PUBLIC_TREASURY_ADDRESSES } from '../src/shared/arxFees'
import { SessionSigningKeyStore } from '../src/main/wallet/signingKeyStore'

const TEST_ENTROPY = Buffer.alloc(16)
const KEY = Object.freeze({ id: 'vault:test', kind: 'vault-profile' as const })

interface BroadcastCapture {
  readonly endpointClass: string
  readonly host: string
  readonly mode: string
  readonly transactionId: string
}

describe('native THORChain and MAYAChain wallet vertical slice', () => {
  let bridge: PinnedWalletCoreBridge
  let walletCoreAccount: ChainAccountDerivationResult

  beforeAll(async () => {
    bridge = new PinnedWalletCoreBridge(new WasmWalletCoreHost())
    await bridge.initialize()
    const entropy = new SensitiveBytes(TEST_ENTROPY)
    try {
      const derived = await bridge.derivePublicAccount({
        coinType: THORCHAIN_COIN_TYPE,
        derivationPath: thorMayaDerivationPath(0),
        entropy
      })
      walletCoreAccount = {
        address: derived.address,
        publicKey: derived.publicKey,
        publicKeyType: derived.publicKeyType,
        derivationPath: thorMayaDerivationPath(0)
      }
    } finally {
      entropy.dispose()
    }
  })

  afterAll(async () => {
    walletCoreAccount.publicKey?.fill(0)
    await bridge.dispose()
  })

  function adapter(
    config: typeof THORCHAIN_NATIVE_NETWORK | typeof MAYACHAIN_NATIVE_NETWORK,
    broadcasts: BroadcastCapture[] = []
  ): ThorMayaNativeAdapter {
    const transport = createTestChainTransport({
      async fetch(endpointClass, url, init) {
        const headers = { 'content-type': 'application/json' }
        if (url.pathname.includes('/cosmos/bank/v1beta1/balances/')) {
          return new Response(
            JSON.stringify({
              balances: [{ denom: config.denom, amount: '50000000000' }],
              pagination: { next_key: null, total: '1' }
            }),
            { status: 200, headers }
          )
        }
        if (url.pathname.endsWith('/cosmos/base/tendermint/v1beta1/node_info')) {
          return new Response(
            JSON.stringify({
              default_node_info: { network: config.protocolChainId }
            }),
            { status: 200, headers }
          )
        }
        if (url.pathname.includes('/cosmos/auth/v1beta1/accounts/')) {
          return new Response(JSON.stringify({ code: 5, message: 'not found' }), {
            status: 404,
            headers
          })
        }
        if (url.pathname.endsWith(config.nativeFeePath)) {
          return new Response(
            JSON.stringify({
              [config.nativeFeeField]: config.defaultNativeFeeAtomic
            }),
            { status: 200, headers }
          )
        }
        if (url.pathname.endsWith('/cosmos/tx/v1beta1/txs')) {
          const request = JSON.parse(String(init?.body)) as {
            tx_bytes: string
            mode: string
          }
          const transactionId = createHash('sha256')
            .update(Buffer.from(request.tx_bytes, 'base64'))
            .digest('hex')
            .toUpperCase()
          broadcasts.push({
            endpointClass,
            host: url.host,
            mode: request.mode,
            transactionId
          })
          return new Response(
            JSON.stringify({
              tx_response: { code: 0, txhash: transactionId, raw_log: '' }
            }),
            { status: 200, headers }
          )
        }
        throw new Error(`Unexpected native test endpoint ${url.pathname}`)
      },
      async getEthersUrl() {
        throw new Error('not used')
      },
      async connectTls() {
        throw new Error('not used')
      }
    })
    const deriver = createChainAccountDeriver({
      async derivePublicAccount(request) {
        expect(request).toMatchObject({
          chainId: config.chainId,
          networkId: config.networkId,
          engine: 'wallet-core',
          coinType: THORCHAIN_COIN_TYPE,
          derivationPath: thorMayaDerivationPath(0)
        })
        return {
          ...walletCoreAccount,
          publicKey: Uint8Array.from(walletCoreAccount.publicKey ?? [])
        }
      }
    })
    return new ThorMayaNativeAdapter(
      { transport, deriver, now: () => 1_700_000_000_000 },
      config
    )
  }

  it('uses Wallet Core coin 931 and re-encodes one verified account hash for both networks', async () => {
    expect(walletCoreAccount.publicKey).toHaveLength(33)
    expect(walletCoreAccount.address).toBe(
      thorMayaAddressFromPublicKey(walletCoreAccount.publicKey!, 'thor')
    )

    const thor = await adapter(THORCHAIN_NATIVE_NETWORK).derivePublicAccount({
      networkId: THORCHAIN_NATIVE_NETWORK.networkId,
      key: KEY,
      accountIndex: 0
    })
    const maya = await adapter(MAYACHAIN_NATIVE_NETWORK).derivePublicAccount({
      networkId: MAYACHAIN_NATIVE_NETWORK.networkId,
      key: KEY,
      accountIndex: 0
    })
    expect(thor.address).toBe(
      'thor1gm00vwsfcp48enm4uv9e5dhm37jtd0ye27wrx0'
    )
    expect(maya.address).toBe(
      'maya1gm00vwsfcp48enm4uv9e5dhm37jtd0ye2fs0sl'
    )
    expect(thor.publicKey).toBe(maya.publicKey)
    expect(normalizeThorMayaAddress(thor.address, 'thor')).toBe(thor.address)
    expect(normalizeThorMayaAddress(maya.address, 'maya')).toBe(maya.address)
    expect(() => normalizeThorMayaAddress(thor.address, 'maya')).toThrow()
  })

  it.each([
    [THORCHAIN_NATIVE_NETWORK, THORCHAIN_NATIVE_ASSET_ID],
    [MAYACHAIN_NATIVE_NETWORK, MAYACHAIN_NATIVE_ASSET_ID]
  ] as const)(
    'derives, receives, and conservatively refreshes $symbol without exposing secret bytes',
    async (config, assetId) => {
      const native = adapter(config)
      const account = await native.derivePublicAccount({
        networkId: config.networkId,
        key: KEY,
        accountIndex: 0,
        addressIndex: 0
      })
      const receive = await native.getReceiveAddress({
        networkId: config.networkId,
        account
      })
      expect(receive.address).toBe(account.address)
      await expect(
        native.getReceiveAddress({
          networkId: 'ethereum-mainnet',
          account
        })
      ).rejects.toMatchObject({ code: 'chain_mismatch' })
      await expect(
        native.refreshHistory({
          networkId: 'ethereum-mainnet',
          account
        })
      ).rejects.toMatchObject({ code: 'chain_mismatch' })
      const balance = await native.refreshBalances({
        networkId: config.networkId,
        account,
        assets: [assetId]
      })
      expect(balance.balances).toEqual([
        expect.objectContaining({
          assetId,
          symbol: config.symbol,
          decimals: config.decimals,
          amountAtomic: '50000000000'
        })
      ])
      const recipient =
        config.addressPrefix === 'thor'
          ? ARX_PUBLIC_TREASURY_ADDRESSES.thorchain
          : ARX_PUBLIC_TREASURY_ADDRESSES.mayachain
      const transfer = await native.previewSend({
        networkId: config.networkId,
        account,
        assetId,
        to: recipient,
        amountAtomic: '1'
      })
      expect(transfer.chainData).toMatchObject({
        transactionKind: 'send',
        accountNumber: '0',
        sequence: '0',
        nativeFeeAtomic: config.defaultNativeFeeAtomic
      })
      expect(transfer.intent.fee?.amountAtomic).toBe(
        config.defaultNativeFeeAtomic
      )

      const deposit = await native.previewSend({
        networkId: config.networkId,
        account,
        assetId,
        to: '0x000000000000000000000000000000000000dEaD',
        amountAtomic: '10000000000',
        memo: `=:ETH.ETH:0x000000000000000000000000000000000000dEaD/${account.address}:1/1/0:test:20`,
        options: { protocolDeposit: true }
      })
      expect(deposit.chainData.transactionKind).toBe('deposit')
      expect(deposit.intent.to).toBe(
        '0x000000000000000000000000000000000000dEaD'
      )
      transfer.signing.payload.fill(0)
      deposit.signing.payload.fill(0)
    }
  )

  it.each([
    THORCHAIN_NATIVE_NETWORK,
    MAYACHAIN_NATIVE_NETWORK
  ] as const)(
    'submits a verified $displayName signed envelope through the one-shot broadcast boundary',
    async (config) => {
      const broadcasts: BroadcastCapture[] = []
      const native = adapter(config, broadcasts)
      const store = new SessionSigningKeyStore(bridge)
      const path = thorMayaDerivationPath(0)
      const signingKey = store.addWalletCoreVault({
        chainId: config.chainId,
        entropy: Buffer.from(TEST_ENTROPY),
        accountIndex: 0,
        coinType: THORCHAIN_COIN_TYPE,
        derivationPath: path
      })
      let preparedPayload: Uint8Array | undefined
      let signedPayload: Uint8Array | undefined
      try {
        const account = await native.derivePublicAccount({
          networkId: config.networkId,
          key: signingKey,
          accountIndex: 0,
          addressIndex: 0
        })
        const destination = '0x000000000000000000000000000000000000dEaD'
        const memo = `=:ETH.ETH:${destination}/${account.address}:1/1/0:test:20`
        const prepared = await native.previewSend({
          networkId: config.networkId,
          account,
          assetId: config.nativeAssetId,
          to: destination,
          amountAtomic:
            config.addressPrefix === 'thor' ? '100000000' : '10000000000',
          memo,
          options: { protocolDeposit: true }
        })
        preparedPayload = prepared.signing.payload
        const signed = await store.signPrepared(prepared)
        signedPayload = signed.encoded
        const verified = verifySignedPreparedTransaction(
          prepared,
          signed,
          1_700_000_001_000
        )
        await expect(native.broadcastPrepared(verified)).resolves.toMatchObject({
          transactionId: signed.transactionId,
          endpointClass: 'broadcast',
          metadata: {
            mode: 'BROADCAST_MODE_SYNC',
            endpoint: new URL(config.balanceEndpoints[0]).host
          }
        })
        expect(broadcasts).toEqual([
          {
            endpointClass: 'broadcast',
            host: new URL(config.balanceEndpoints[0]).host,
            mode: 'BROADCAST_MODE_SYNC',
            transactionId: signed.transactionId
          }
        ])
      } finally {
        preparedPayload?.fill(0)
        signedPayload?.fill(0)
        store.disposeAll()
      }
    }
  )
})
