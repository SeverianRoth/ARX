import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { Interface, ZeroAddress } from 'ethers'
import { describe, expect, it } from 'vitest'

import {
  ETHEREUM_SWAP_DEPLOYMENT,
  getEthereumSwapAsset
} from '../src/main/swap/ethereumSwapConfig'
import { encodeV3Path } from '../src/main/swap/ethereumSwapUtils'
import { UNIVERSAL_ROUTER_INTERFACE } from '../src/main/swap/universalRouter'
import {
  assertRailgunPrivateSwapCalls,
  buildRailgunPrivateSwapCalls
} from '../src/main/privacy/railgunPrivateSwap'
import { RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS } from '../src/main/privacy/railgunProtocol'

function route() {
  const usdt = getEthereumSwapAsset('usdt-ethereum')!
  const weth = getEthereumSwapAsset('eth-ethereum')!
  return {
    kind: 'uniswap-v3' as const,
    assets: [usdt, weth],
    pools: ['0x0000000000000000000000000000000000000010'],
    fees: [500],
    path: encodeV3Path([usdt.address, weth.address], [500])
  }
}

function reverseRoute() {
  const canonicalWeth = getEthereumSwapAsset('eth-ethereum')!
  const weth = { ...canonicalWeth, symbol: 'WETH', native: false as const }
  const usdt = getEthereumSwapAsset('usdt-ethereum')!
  return {
    kind: 'uniswap-v3' as const,
    assets: [weth, usdt],
    pools: ['0x0000000000000000000000000000000000000010'],
    fees: [500],
    path: encodeV3Path([weth.address, usdt.address], [500])
  }
}

describe('RAILGUN private direct-Uniswap calls', () => {
  it('uses reset plus exact Permit2 authorization and leaves WETH wrapped', () => {
    const deadline = Math.floor(Date.now() / 1000) + 180
    const calls = buildRailgunPrivateSwapCalls({
      route: route(),
      dexInputUsdtAtomic: 2_493_750n,
      minimumWethBeforeShieldAtomic: 1_200_000_000_000_000n,
      deadline
    })
    expect(calls).toHaveLength(4)
    expect(calls[0].to.toLowerCase()).toBe(
      getEthereumSwapAsset('usdt-ethereum')!.address.toLowerCase()
    )
    expect(calls[2].to).toBe(ETHEREUM_SWAP_DEPLOYMENT.permit2.address)
    expect(calls[3].to).toBe(
      ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address
    )
    const decoded = UNIVERSAL_ROUTER_INTERFACE.decodeFunctionData(
      'execute',
      calls[3].data
    )
    expect(decoded[0]).toBe('0x00')
    expect(decoded[0]).not.toContain('0a')
    expect(calls.every((call) => call.value === '0')).toBe(true)
    expect(RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS).not.toBe(
      ETHEREUM_SWAP_DEPLOYMENT.universalRouter.address
    )
    expect(() =>
      assertRailgunPrivateSwapCalls({
        dexInputUsdtAtomic: '2493750',
        minimumWethBeforeShieldAtomic: '1200000000000000',
        deadline,
        route: route(),
        crossContractCalls: calls
      })
    ).not.toThrow()
  })

  it('rejects any value, approval, route, or deadline mutation', () => {
    const deadline = Math.floor(Date.now() / 1000) + 180
    const calls = buildRailgunPrivateSwapCalls({
      route: route(),
      dexInputUsdtAtomic: 2_493_750n,
      minimumWethBeforeShieldAtomic: 1_200_000_000_000_000n,
      deadline
    })
    const base = {
      dexInputUsdtAtomic: '2493750',
      minimumWethBeforeShieldAtomic: '1200000000000000',
      deadline,
      route: route()
    }
    expect(() =>
      assertRailgunPrivateSwapCalls({
        ...base,
        crossContractCalls: calls.map((call, index) =>
          index === 0 ? { ...call, value: '1' } : call
        )
      })
    ).toThrow(/values are invalid/)
    expect(() =>
      assertRailgunPrivateSwapCalls({
        ...base,
        dexInputUsdtAtomic: '2493751',
        crossContractCalls: calls
      })
    ).toThrow(/approval/)
    expect(() =>
      assertRailgunPrivateSwapCalls({
        ...base,
        deadline: deadline + 1,
        crossContractCalls: calls
      })
    ).toThrow(/Permit2 allowance/)
    expect(() =>
      assertRailgunPrivateSwapCalls({
        ...base,
        minimumWethBeforeShieldAtomic: '1200000000000001',
        crossContractCalls: calls
      })
    ).toThrow(/calldata differs/)
  })

  it('uses exact WETH authorization for the reverse 0zk ETH to 0zk USDT route', () => {
    const deadline = Math.floor(Date.now() / 1000) + 180
    const calls = buildRailgunPrivateSwapCalls({
      route: reverseRoute(),
      direction: 'weth-to-usdt',
      dexInputUsdtAtomic: 1_000_000_000_000_000n,
      minimumWethBeforeShieldAtomic: 2_900_000n,
      deadline
    })
    expect(calls[0].to.toLowerCase()).toBe(
      getEthereumSwapAsset('eth-ethereum')!.address.toLowerCase()
    )
    expect(() =>
      assertRailgunPrivateSwapCalls({
        direction: 'weth-to-usdt',
        dexInputUsdtAtomic: '1000000000000000',
        minimumWethBeforeShieldAtomic: '2900000',
        deadline,
        route: reverseRoute(),
        crossContractCalls: calls
      })
    ).not.toThrow()
    expect(() =>
      assertRailgunPrivateSwapCalls({
        direction: 'usdt-to-weth',
        dexInputUsdtAtomic: '1000000000000000',
        minimumWethBeforeShieldAtomic: '2900000',
        deadline,
        route: reverseRoute(),
        crossContractCalls: calls
      })
    ).toThrow(/targets or values/)
  })

  it('uses the official Relay Adapt all-output unwrap and fixed public recipient', () => {
    const recipient = '0x0000000000000000000000000000000000000042'
    const deadline = Math.floor(Date.now() / 1000) + 180
    const calls = buildRailgunPrivateSwapCalls({
      route: route(),
      dexInputUsdtAtomic: 4_950_000n,
      minimumWethBeforeShieldAtomic: 2_000_000_000_000_000n,
      publicRecipientAddress: recipient,
      deadline
    })
    const officialRelayAdapt = new Interface(
      JSON.parse(
        readFileSync(
          resolve(
            'resources/railgun-runtime/node_modules/@railgun-community/engine/dist/abi/V2/RelayAdapt.json'
          ),
          'utf8'
        )
      )
    )

    expect(calls).toHaveLength(6)
    expect(calls[4].to).toBe(RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS)
    expect(calls[5].to).toBe(RAILGUN_ETHEREUM_RELAY_ADAPT_ADDRESS)
    expect(officialRelayAdapt.decodeFunctionData('unwrapBase', calls[4].data)[0]).toBe(0n)
    const transfers = officialRelayAdapt.decodeFunctionData(
      'transfer',
      calls[5].data
    )[0]
    expect(transfers).toHaveLength(1)
    expect(transfers[0].token.tokenType).toBe(0n)
    expect(transfers[0].token.tokenAddress).toBe(ZeroAddress)
    expect(transfers[0].token.tokenSubID).toBe(0n)
    expect(transfers[0].to).toBe(recipient)
    expect(transfers[0].value).toBe(0n)
    expect(() =>
      assertRailgunPrivateSwapCalls({
        outputMode: 'public-native',
        recipientAddress: recipient,
        dexInputUsdtAtomic: '4950000',
        minimumWethBeforeShieldAtomic: '2000000000000000',
        deadline,
        route: route(),
        crossContractCalls: calls
      })
    ).not.toThrow()
    expect(() =>
      assertRailgunPrivateSwapCalls({
        outputMode: 'public-native',
        recipientAddress: '0x0000000000000000000000000000000000000043',
        dexInputUsdtAtomic: '4950000',
        minimumWethBeforeShieldAtomic: '2000000000000000',
        deadline,
        route: route(),
        crossContractCalls: calls
      })
    ).toThrow(/recipient or all-output calls changed/)
  })
})
