import { describe, expect, it, vi } from 'vitest'

import { derivePublicProfile } from '../src/main/wallet/derivation'
import type { TransactionService } from '../src/main/wallet/transactions'
import { SwapWalletAccess } from '../src/main/swap/swapWalletAccess'

describe('SwapWalletAccess address families', () => {
  it('derives a wallet-owned Sapling receiver for shielded Maya routing', async () => {
    const profile = derivePublicProfile(Buffer.alloc(64, 7), {
      createdAt: '2026-08-06T00:00:00.000Z'
    })
    const sapling =
      'zs1mrhc9y7jdh5r9ece8u5khgvj9kg0zgkxzdduyv0whkg7lkcrkx5xqem3e48avjq9wn2rukydkwn'
    const deriveZcashSaplingSwapAddress = vi.fn(async () => sapling)
    const access = new SwapWalletAccess({
      deriveZcashSaplingSwapAddress
    } as unknown as TransactionService)
    const material = {
      seed: Buffer.alloc(64, 1),
      entropy: Buffer.alloc(32, 2)
    }

    await expect(
      access.zcashShieldedSwapAddress(profile, material)
    ).resolves.toBe(sapling)
    expect(deriveZcashSaplingSwapAddress).toHaveBeenCalledWith(
      profile,
      expect.any(Buffer)
    )
    expect(deriveZcashSaplingSwapAddress.mock.calls[0][1]).not.toBe(material.seed)
  })

  it('does not misclassify bitcoin-cash-mainnet as a Bitcoin account format', async () => {
    const profile = derivePublicProfile(Buffer.alloc(64, 7), {
      createdAt: '2026-08-06T00:00:00.000Z'
    })
    const deriveUtxoProductPublicAccount = vi.fn(async () => ({
      address: 'bitcoincash:qpj2p3ykvwktp9uvx5dpkq3uv3zqd5n67qcjtlynnp'
    }))
    const access = new SwapWalletAccess({
      deriveUtxoProductPublicAccount
    } as unknown as TransactionService)

    await expect(
      access.address(
        profile,
        'bitcoin-cash-mainnet',
        { seed: Buffer.alloc(64, 1), entropy: Buffer.alloc(32, 2) }
      )
    ).resolves.toBe(
      'bitcoincash:qpj2p3ykvwktp9uvx5dpkq3uv3zqd5n67qcjtlynnp'
    )
    expect(deriveUtxoProductPublicAccount).toHaveBeenCalledOnce()
    expect(deriveUtxoProductPublicAccount).toHaveBeenCalledWith(
      profile,
      expect.any(Buffer),
      'bitcoin-cash-mainnet'
    )
  })

  it('still derives the selected Bitcoin account address from its xpub', async () => {
    const profile = derivePublicProfile(Buffer.alloc(64, 7), {
      createdAt: '2026-08-06T00:00:00.000Z'
    })
    const access = new SwapWalletAccess()

    await expect(access.address(profile, 'bitcoin-taproot')).resolves.toMatch(
      /^bc1p[0-9a-z]{58}$/u
    )
  })

  it.each([
    ['thorchain-mainnet', 'thor1walletownedaddress'],
    ['mayachain-mainnet', 'maya1walletownedaddress']
  ] as const)(
    'derives a wallet-owned native protocol destination for %s swaps',
    async (networkId, address) => {
      const profile = derivePublicProfile(Buffer.alloc(64, 7), {
        createdAt: '2026-08-06T00:00:00.000Z'
      })
      const deriveWalletCoreProductPublicAccount = vi.fn(async () => ({
        address
      }))
      const access = new SwapWalletAccess({
        deriveWalletCoreProductPublicAccount
      } as unknown as TransactionService)
      const material = {
        seed: Buffer.alloc(64, 1),
        entropy: Buffer.alloc(32, 2)
      }

      await expect(access.address(profile, networkId, material)).resolves.toBe(
        address
      )
      expect(deriveWalletCoreProductPublicAccount).toHaveBeenCalledWith(
        profile,
        expect.any(Buffer),
        networkId
      )
      expect(deriveWalletCoreProductPublicAccount.mock.calls[0][1]).not.toBe(
        material.entropy
      )
    }
  )
})
