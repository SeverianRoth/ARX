import { createHash } from 'node:crypto'

import { EVMChain } from '@chainlink/ccip-sdk/dist/evm/index.js'
import { networkInfo } from '@chainlink/ccip-sdk/dist/networks.js'
import { SolanaChain } from '@chainlink/ccip-sdk/dist/solana/index.js'
import { PublicKey } from '@solana/web3.js'
import { TransactionInstruction } from '@solana/web3.js'
import {
  getAddress,
  hexlify,
  Interface,
  ZeroAddress,
  zeroPadValue
} from 'ethers'
import { describe, expect, it } from 'vitest'

import {
  CHAINLINK_CCIP_ASSETS,
  CHAINLINK_CCIP_NETWORKS,
  CHAINLINK_CCIP_PAIRS,
  getChainlinkCcipAsset
} from '../src/main/swap/chainlinkCcipConfig'
import {
  calculateChainlinkCcipCommitment,
  isUnrestrictedChainlinkOnRamp,
  validateChainlinkCcipEvmTransactions
} from '../src/main/swap/chainlinkCcipValidation'
import {
  decodeChainlinkCcipSolanaSendInstruction,
  prepareExactChainlinkCcipSolanaInstructions
} from '../src/main/swap/chainlinkCcipSolanaTransaction'

const ROUTER = new Interface([
  'function ccipSend(uint64 destinationChainSelector,(bytes receiver,bytes data,(address token,uint256 amount)[] tokenAmounts,address feeToken,bytes extraArgs) message) payable returns (bytes32)'
])
const SOURCE = '0x000000000000000000000000000000000000dEaD'
const DESTINATION = '0x2222222222222222222222222222222222222222'
const SOLANA_DESTINATION = new PublicKey(
  '7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV'
).toBase58()

function encodedBytes(value: Uint8Array): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32LE(value.length)
  return Buffer.concat([length, Buffer.from(value)])
}

function solanaSendData(amount = 1_000_000n): Buffer {
  const discriminator = createHash('sha256')
    .update('global:ccip_send')
    .digest()
    .subarray(0, 8)
  const selector = Buffer.alloc(8)
  selector.writeBigUInt64LE(CHAINLINK_CCIP_NETWORKS.ethereum.chainSelector)
  const tokenCount = Buffer.alloc(4)
  tokenCount.writeUInt32LE(1)
  const tokenAmount = Buffer.alloc(8)
  tokenAmount.writeBigUInt64LE(amount)
  const extraArgs = Buffer.from(
    SolanaChain.encodeExtraArgs({
      gasLimit: 0n,
      allowOutOfOrderExecution: true
    }).slice(2),
    'hex'
  )
  return Buffer.concat([
    discriminator,
    selector,
    encodedBytes(
      Buffer.concat([
        Buffer.alloc(12),
        Buffer.from(DESTINATION.slice(2), 'hex')
      ])
    ),
    encodedBytes(Buffer.alloc(0)),
    tokenCount,
    new PublicKey(getChainlinkCcipAsset('usdc-solana')!.token).toBuffer(),
    tokenAmount,
    PublicKey.default.toBuffer(),
    encodedBytes(extraArgs),
    encodedBytes(Buffer.from([0]))
  ])
}

function evmSend(input: {
  destinationNetworkId: 'base' | 'solana'
  destinationAddress: string
  amount?: bigint
  nativeFee?: bigint
}) {
  const sourceAsset = getChainlinkCcipAsset('usdc-ethereum')!
  const destinationAsset = getChainlinkCcipAsset(
    input.destinationNetworkId === 'base' ? 'usdc-base' : 'usdc-solana'
  )!
  const destination = CHAINLINK_CCIP_NETWORKS[input.destinationNetworkId]
  const amount = input.amount ?? 1_000_000n
  const nativeFee = input.nativeFee ?? 123n
  const built =
    destination.family === 'evm'
      ? EVMChain.buildMessageForDest({
          receiver: input.destinationAddress,
          data: '0x',
          tokenAmounts: [{ token: sourceAsset.token, amount }],
          feeToken: ZeroAddress,
          extraArgs: { gasLimit: 0n, allowOutOfOrderExecution: true }
        })
      : SolanaChain.buildMessageForDest({
          receiver: input.destinationAddress,
          data: '0x',
          tokenAmounts: [{ token: sourceAsset.token, amount }],
          feeToken: ZeroAddress,
          extraArgs: { gasLimit: 0n, allowOutOfOrderExecution: true }
        })
  const receiver =
    destination.family === 'evm'
      ? zeroPadValue(getAddress(built.receiver), 32)
      : hexlify(new PublicKey(built.receiver).toBytes())
  const transaction = {
    from: SOURCE,
    to: CHAINLINK_CCIP_NETWORKS.ethereum.router,
    value: nativeFee,
    data: ROUTER.encodeFunctionData('ccipSend', [
      destination.chainSelector,
      {
        receiver,
        data: built.data ?? '0x',
        tokenAmounts: built.tokenAmounts ?? [],
        feeToken: built.feeToken ?? ZeroAddress,
        extraArgs: EVMChain.encodeExtraArgs(built.extraArgs)
      }
    ])
  }
  return {
    sourceAsset,
    destinationAsset,
    amount,
    nativeFee,
    transaction
  }
}

describe('Chainlink CCIP official-SDK foundation', () => {
  it('admits only reviewed unrestricted EVM OnRamp generations', () => {
    expect(
      isUnrestrictedChainlinkOnRamp('evm', {
        typeAndVersion: 'EVM2EVMOnRamp 1.5.0'
      })
    ).toBe(true)
    expect(
      isUnrestrictedChainlinkOnRamp('evm', {
        typeAndVersion: 'OnRamp 1.6.0',
        allowlistAdmin: ZeroAddress,
        messageInterceptor: ZeroAddress,
        allowlistEnabled: false
      })
    ).toBe(true)
    expect(
      isUnrestrictedChainlinkOnRamp('evm', {
        typeAndVersion: 'OnRamp 1.6.0',
        allowlistAdmin: SOURCE,
        messageInterceptor: ZeroAddress,
        allowlistEnabled: false
      })
    ).toBe(false)
    expect(
      isUnrestrictedChainlinkOnRamp('evm', {
        typeAndVersion: 'OnRamp 2.0.0',
        allowlistAdmin: ZeroAddress,
        messageInterceptor: ZeroAddress,
        allowlistEnabled: false
      })
    ).toBe(false)
    expect(
      isUnrestrictedChainlinkOnRamp('solana', {
        typeAndVersion: 'ccip-router 1.6.2',
        allowListEnabled: false,
        allowedSenders: []
      })
    ).toBe(true)
    expect(
      isUnrestrictedChainlinkOnRamp('solana', {
        typeAndVersion: 'ccip-router 1.6.2',
        allowListEnabled: true,
        allowedSenders: [SOLANA_DESTINATION]
      })
    ).toBe(false)
  })

  it('pins the official directory selectors and exact native-USDC mesh', () => {
    for (const configured of Object.values(CHAINLINK_CCIP_NETWORKS)) {
      const official = networkInfo(configured.ccipNetworkName)
      expect(official.chainSelector).toBe(configured.chainSelector)
    }
    expect(CHAINLINK_CCIP_ASSETS).toHaveLength(7)
    expect(CHAINLINK_CCIP_PAIRS.size).toBe(24)
    expect(CHAINLINK_CCIP_PAIRS.has('usdc-ethereum->usdc-solana')).toBe(true)
    expect(CHAINLINK_CCIP_PAIRS.has('usdc-base->usdc-ethereum')).toBe(false)
    expect(CHAINLINK_CCIP_PAIRS.has('usdc-ethereum->usdc-base')).toBe(false)
    expect(CHAINLINK_CCIP_PAIRS.has('usdc-solana->usdc-ethereum')).toBe(false)
    expect(CHAINLINK_CCIP_PAIRS.has('usdc-polygon->usdc-solana')).toBe(false)
    expect(CHAINLINK_CCIP_PAIRS.has('usdt-ethereum->usdt-solana')).toBe(false)
    expect(CHAINLINK_CCIP_PAIRS.has('usdc-bsc->usdc-ethereum')).toBe(false)
  })

  it('accepts an exact token-only EVM destination message', () => {
    const fixture = evmSend({
      destinationNetworkId: 'base',
      destinationAddress: DESTINATION
    })
    expect(
      validateChainlinkCcipEvmTransactions({
        sourceAsset: fixture.sourceAsset,
        destinationAsset: fixture.destinationAsset,
        sourceAddress: SOURCE,
        destinationAddress: DESTINATION,
        amountInAtomic: fixture.amount,
        nativeFee: fixture.nativeFee,
        transactions: [fixture.transaction]
      })
    ).toEqual(fixture.transaction)
  })

  it('accepts the official SVM token-receiver encoding', () => {
    const fixture = evmSend({
      destinationNetworkId: 'solana',
      destinationAddress: SOLANA_DESTINATION
    })
    expect(() =>
      validateChainlinkCcipEvmTransactions({
        sourceAsset: fixture.sourceAsset,
        destinationAsset: fixture.destinationAsset,
        sourceAddress: SOURCE,
        destinationAddress: SOLANA_DESTINATION,
        amountInAtomic: fixture.amount,
        nativeFee: fixture.nativeFee,
        transactions: [fixture.transaction]
      })
    ).not.toThrow()
  })

  it('rejects changed amount, recipient, and native fee fields', () => {
    const fixture = evmSend({
      destinationNetworkId: 'base',
      destinationAddress: DESTINATION
    })
    const validate = (
      overrides: Partial<Parameters<typeof validateChainlinkCcipEvmTransactions>[0]>
    ) =>
      validateChainlinkCcipEvmTransactions({
        sourceAsset: fixture.sourceAsset,
        destinationAsset: fixture.destinationAsset,
        sourceAddress: SOURCE,
        destinationAddress: DESTINATION,
        amountInAtomic: fixture.amount,
        nativeFee: fixture.nativeFee,
        transactions: [fixture.transaction],
        ...overrides
      })
    expect(() => validate({ amountInAtomic: fixture.amount + 1n })).toThrow()
    expect(() =>
      validate({ destinationAddress: '0x3333333333333333333333333333333333333333' })
    ).toThrow()
    expect(() => validate({ nativeFee: fixture.nativeFee + 1n })).toThrow()
  })

  it('binds the complete reviewed source intent in its commitment', () => {
    const fixture = evmSend({
      destinationNetworkId: 'base',
      destinationAddress: DESTINATION
    })
    const input = {
      sourceAsset: fixture.sourceAsset,
      destinationAsset: fixture.destinationAsset,
      sourceAddress: SOURCE,
      destinationAddress: DESTINATION,
      amountInAtomic: fixture.amount,
      amountOutMinimumAtomic: fixture.amount,
      nativeFee: fixture.nativeFee,
      transaction: fixture.transaction,
      quoteDeadline: '2026-08-04T12:00:00.000Z'
    }
    const commitment = calculateChainlinkCcipCommitment(input)
    expect(commitment).toMatch(/^0x[0-9a-f]{64}$/)
    expect(
      calculateChainlinkCcipCommitment({
        ...input,
        amountOutMinimumAtomic: input.amountOutMinimumAtomic - 1n
      })
    ).not.toBe(commitment)
  })

  it('independently decodes the official Solana ccipSend layout', () => {
    const decoded = decodeChainlinkCcipSolanaSendInstruction(solanaSendData())
    expect(decoded.destinationChainSelector).toBe(
      CHAINLINK_CCIP_NETWORKS.ethereum.chainSelector
    )
    expect(decoded.receiver).toEqual(
      Buffer.concat([Buffer.alloc(12), Buffer.from(DESTINATION.slice(2), 'hex')])
    )
    expect(decoded.data).toHaveLength(0)
    expect(decoded.tokenAmounts).toHaveLength(1)
    expect(decoded.tokenAmounts[0].token.toBase58()).toBe(
      getChainlinkCcipAsset('usdc-solana')!.token
    )
    expect(decoded.tokenAmounts[0].amount).toBe(1_000_000n)
    expect(decoded.feeToken.equals(PublicKey.default)).toBe(true)
    expect(decoded.tokenIndexes).toEqual(Buffer.from([0]))
    expect(SolanaChain.decodeExtraArgs(decoded.extraArgs)).toMatchObject({
      _tag: 'EVMExtraArgsV2',
      gasLimit: 0n,
      allowOutOfOrderExecution: true
    })
    expect(() =>
      decodeChainlinkCcipSolanaSendInstruction(
        Buffer.concat([solanaSendData(), Buffer.from([1])])
      )
    ).toThrow(/trailing bytes/)
  })

  it('replaces SDK Solana delegation with one exact atomic approval', () => {
    const router = new PublicKey(CHAINLINK_CCIP_NETWORKS.solana.router)
    const source = new PublicKey(SOLANA_DESTINATION)
    const send = new TransactionInstruction({
      programId: router,
      keys: [],
      data: solanaSendData()
    })
    const prepared = prepareExactChainlinkCcipSolanaInstructions({
      unsigned: {
        family: 'SVM',
        mainIndex: 0,
        instructions: [send],
        lookupTables: []
      },
      sourceAsset: getChainlinkCcipAsset('usdc-solana')!,
      sourceAddress: source.toBase58(),
      amountInAtomic: 42n
    })
    expect(prepared.instructions).toHaveLength(2)
    const approval = Buffer.from(prepared.instructions[0].data)
    expect(approval[0]).toBe(4)
    expect(approval.readBigUInt64LE(1)).toBe(42n)
    expect(prepared.instructions[1]).toBe(send)
  })
})
