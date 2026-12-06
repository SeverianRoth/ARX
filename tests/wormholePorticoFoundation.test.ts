import { PorticoBridge } from '@wormhole-foundation/sdk-connect'
import { toChainId } from '@wormhole-foundation/sdk-base'
import { hexlify, Interface } from 'ethers'
import { describe, expect, it } from 'vitest'

import { getEvmSwapAsset } from '../src/main/swap/evmSwapConfig'
import {
  calculatePorticoPreparedCommitment,
  validatePorticoEvmSourceTransaction
} from '../src/main/swap/wormholePorticoEvmRouteAdapter'
import {
  getWormholeAutomaticAsset
} from '../src/main/swap/wormholeAutomaticConfig'
import {
  wormholePorticoAddress,
  wormholePorticoPairs
} from '../src/main/swap/wormholePorticoConfig'

const PORTICO = new Interface([
  'function start((bytes32,address,address,address,address,address,uint256,uint256,uint256,uint256)) returns (address,uint16,uint64)'
])
const SOURCE = '0x000000000000000000000000000000000000dEaD'
const DESTINATION = '0x2222222222222222222222222222222222222222'
const AMOUNT = 1_000_000_000_000_000_000n
const MESSAGE_FEE = 10_000_000_000_000n
const sourceAsset = getWormholeAutomaticAsset('eth-base')!
const destinationAsset = getWormholeAutomaticAsset('eth-ethereum')!

function routeTransaction(overrides: {
  destinationAddress?: string
  amount?: bigint
  destinationChain?: number
} = {}) {
  const sourceEvm = getEvmSwapAsset(sourceAsset.optionId)!
  const destinationEvm = getEvmSwapAsset(destinationAsset.optionId)!
  const flags = PorticoBridge.serializeFlagSet({
    flags: { shouldWrapNative: true, shouldUnwrapNative: true },
    recipientChain:
      overrides.destinationChain ?? toChainId(destinationAsset.chain),
    bridgeNonce: 7,
    feeTierStart: 100,
    feeTierFinish: 100,
    padding: new Uint8Array(19)
  })
  return {
    to: wormholePorticoAddress(sourceAsset.chain, 'eth'),
    from: SOURCE,
    data: PORTICO.encodeFunctionData('start', [
      [
        hexlify(flags),
        sourceEvm.address,
        '0x3333333333333333333333333333333333333333',
        destinationEvm.address,
        overrides.destinationAddress ?? DESTINATION,
        wormholePorticoAddress(destinationAsset.chain, 'eth'),
        overrides.amount ?? AMOUNT,
        998_500_000_000_000_000n,
        997_002_250_000_000_000n,
        2_000_000_000_000n
      ]
    ]),
    value: MESSAGE_FEE + (overrides.amount ?? AMOUNT)
  }
}

function validate(transaction = routeTransaction()) {
  return validatePorticoEvmSourceTransaction({
    group: 'eth',
    transaction,
    sourceAsset,
    destinationAsset,
    sourceAddress: SOURCE,
    destinationAddress: DESTINATION,
    amountInAtomic: AMOUNT,
    expectedMessageFee: MESSAGE_FEE
  })
}

describe('Wormhole Portico foundation', () => {
  it('admits the exact official ETH Bridge target, flags, amount, and recipient', () => {
    expect(validate()).toEqual({
      approvalSpender: wormholePorticoAddress(sourceAsset.chain, 'eth')
    })
  })

  it('rejects destination, amount, and Wormhole-chain tampering', () => {
    expect(() =>
      validate(routeTransaction({ destinationAddress: SOURCE }))
    ).toThrow(/intent/u)
    expect(() => validate(routeTransaction({ amount: AMOUNT + 1n }))).toThrow(
      /intent|native value/u
    )
    expect(() =>
      validate(routeTransaction({ destinationChain: 4 }))
    ).toThrow(/flags/u)
  })

  it('keeps ETH and USDT as distinct providers and binds the exact source bytes', () => {
    expect(
      wormholePorticoPairs('eth').pairs.has('eth-base->eth-ethereum')
    ).toBe(true)
    expect(
      wormholePorticoPairs('usdt').pairs.has('eth-base->eth-ethereum')
    ).toBe(false)
    const transaction = routeTransaction()
    const original = calculatePorticoPreparedCommitment({
      group: 'eth',
      sourceAsset,
      destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic: AMOUNT.toString(),
      amountOutMinimumAtomic: '996000000000000000',
      quoteDeadline: '2030-01-02T03:04:05.000Z',
      transaction
    })
    const changed = calculatePorticoPreparedCommitment({
      group: 'eth',
      sourceAsset,
      destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic: AMOUNT.toString(),
      amountOutMinimumAtomic: '995999999999999999',
      quoteDeadline: '2030-01-02T03:04:05.000Z',
      transaction
    })
    expect(original).toMatch(/^0x[0-9a-f]{64}$/u)
    expect(changed).not.toBe(original)
  })
})

