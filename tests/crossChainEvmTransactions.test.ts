import { Interface, Transaction, Wallet, type JsonRpcProvider } from 'ethers'
import { describe, expect, it, vi } from 'vitest'

import type { UnifiedCrossChainSwapOperation } from '../src/shared/wallet'
import {
  assertPersistedEvmCrossChainBatch,
  crossChainEvmMaximumRequiredGasLimit,
  shortDeadlineEvmPriorityFeeFromHistory,
  shortDeadlineEvmPriorityFeePerGas,
  signEvmCrossChainBatch,
  submitSignedEvmCrossChainOperation
} from '../src/main/swap/crossChainEvmTransactions'
import { PUBLIC_DIRECT_EVM_SWAP_RUNTIMES } from '../src/main/swap/directEvmSwapRuntimes'
import { ETHEREUM_DIRECT_SWAP_RUNTIME } from '../src/main/swap/ethereumSwapService'

const ERC20 = new Interface([
  'function approve(address spender,uint256 amount) returns (bool)'
])

async function expiredNativeOperation(
  providerId: 'thorchain' | 'mayachain',
  status: 'source-signed' | 'source-submitted' = 'source-submitted'
): Promise<UnifiedCrossChainSwapOperation> {
  const signer = new Wallet(`0x${'21'.repeat(32)}`)
  const rawTransaction = await signer.signTransaction({
    type: 2,
    chainId: 1,
    nonce: 7,
    to: '0x4444444444444444444444444444444444444444',
    data: '0x1234',
    value: 500_000_000_000_000n,
    gasLimit: 80_000n,
    maxFeePerGas: 2n,
    maxPriorityFeePerGas: 1n
  })
  const source = Transaction.from(rawTransaction)
  return {
    version: 2,
    id: `expired-${providerId}`,
    profileId: '0123456789abcdef01234567',
    providerId,
    protocol: providerId === 'thorchain' ? 'thorchain-swap' : 'mayachain-swap',
    status,
    sourceNetworkId: 'ethereum',
    destinationNetworkId: 'avalanche',
    sourceAddress: signer.address,
    destinationAddress: signer.address,
    refundAddress: signer.address,
    fromAssetOptionId: 'eth-ethereum',
    toAssetOptionId: 'avax-avalanche',
    amountIn: '0.0005',
    amountInAtomic: '500000000000000',
    amountOutQuoted: '0.1',
    amountOutMinimum: '0.09',
    amountOutMinimumAtomic: '90000000000000000',
    providerQuoteId: `quote-${providerId}`,
    quoteDeadline: '2000-01-01T00:00:00.000Z',
    preparedCommitment: `0x${'44'.repeat(32)}`,
    authorizationTransactions: [],
    sourceTransaction: {
      format: 'evm-raw-hex',
      txHash: source.hash!,
      rawTransaction,
      nonce: 7,
      expiresAt: '2000-01-01T00:00:00.000Z'
    },
    recovery: {
      kind:
        providerId === 'thorchain' ? 'thorchain-inbound' : 'mayachain-inbound',
      primaryId: source.hash!
    },
    createdAt: '2000-01-01T00:00:00.000Z',
    updatedAt: '2000-01-01T00:00:00.000Z'
  }
}

function noReceiptProvider(transaction: unknown = null): JsonRpcProvider {
  return {
    getTransactionReceipt: vi.fn().mockResolvedValue(null),
    getTransaction: vi.fn().mockResolvedValue(transaction)
  } as unknown as JsonRpcProvider
}

describe('signed EVM cross-chain batch', () => {
  it('uses a bounded recent inclusion tip without raising maxFeePerGas', async () => {
    expect(
      shortDeadlineEvmPriorityFeeFromHistory({
        reward: [['0x1'], ['0x4c4b40'], ['0x989680']]
      })
    ).toBe(5_000_000n)
    expect(
      shortDeadlineEvmPriorityFeeFromHistory({
        reward: [['0x12a05f200'], ['0x12a05f200'], ['0x12a05f200']]
      })
    ).toBe(2_000_000_000n)

    const send = vi.fn().mockResolvedValue({
      reward: [['0x1'], ['0x4c4b40'], ['0x989680']]
    })
    await expect(
      shortDeadlineEvmPriorityFeePerGas({ send })
    ).resolves.toBe(5_000_000n)
    expect(send).toHaveBeenCalledWith('eth_feeHistory', [
      '0x8',
      'latest',
      [25]
    ])

    const signer = new Wallet(`0x${'32'.repeat(32)}`)
    const signed = await signEvmCrossChainBatch({
      runtime: ETHEREUM_DIRECT_SWAP_RUNTIME,
      publicProvider: {
        getFeeData: vi.fn().mockResolvedValue({
          maxFeePerGas: 95_000_000n,
          maxPriorityFeePerGas: 100_000n,
          gasPrice: 45_000_000n
        }),
        estimateGas: vi.fn().mockResolvedValue(120_000n),
        getBalance: vi.fn().mockResolvedValue(10n ** 18n)
      } as unknown as JsonRpcProvider,
      privateProvider: {
        send: vi.fn().mockResolvedValue('0x0')
      } as unknown as JsonRpcProvider,
      signer,
      authorizations: [],
      sourceTransaction: {
        chainId: 1,
        to: '0x4444444444444444444444444444444444444444',
        data: '0x1234',
        value: 1n
      },
      minimumPriorityFeePerGas: 5_000_000n
    })
    const transaction = Transaction.from(
      signed.sourceTransaction.rawTransaction
    )
    expect(transaction.maxPriorityFeePerGas).toBe(5_000_000n)
    expect(transaction.maxFeePerGas).toBe(95_000_000n)
  })

  it.each(['thorchain', 'mayachain'] as const)(
    'terminates a dropped expired native %s source without rebroadcasting',
    async (providerId) => {
      const operation = await expiredNativeOperation(providerId)
      const submitRawTransaction = vi.fn()
      const persist = vi.fn().mockResolvedValue(undefined)
      const runtime = {
        ...ETHEREUM_DIRECT_SWAP_RUNTIME,
        isTransactionKnown: vi.fn().mockResolvedValue(false),
        submitRawTransaction
      }

      const result = await submitSignedEvmCrossChainOperation({
        operation,
        runtime,
        publicProvider: noReceiptProvider(),
        privateProvider: noReceiptProvider(),
        persist,
        validateSource: () => undefined
      })

      expect(result.status).toBe('failed')
      expect(result.statusMessage).toMatch(/expired without confirmation/iu)
      expect(result.completedAt).toBeDefined()
      expect(submitRawTransaction).not.toHaveBeenCalled()
      expect(persist).toHaveBeenCalledWith(result)
    }
  )

  it('cancels a relay-known expired native source before terminating it', async () => {
    const operation = await expiredNativeOperation('thorchain')
    const cancelRelayTransaction = vi.fn().mockResolvedValue(undefined)
    const submitRawTransaction = vi.fn()
    const runtime = {
      ...ETHEREUM_DIRECT_SWAP_RUNTIME,
      isTransactionKnown: vi.fn().mockResolvedValue(true),
      cancelRelayTransaction,
      submitRawTransaction
    }

    const result = await submitSignedEvmCrossChainOperation({
      operation,
      runtime,
      publicProvider: noReceiptProvider(),
      privateProvider: noReceiptProvider(),
      persist: vi.fn().mockResolvedValue(undefined),
      validateSource: () => undefined
    })

    expect(cancelRelayTransaction).toHaveBeenCalledWith(
      expect.anything(),
      operation.sourceTransaction.txHash
    )
    expect(result.status).toBe('failed')
    expect(submitRawTransaction).not.toHaveBeenCalled()
  })

  it('does not rebroadcast an expired source still visible publicly', async () => {
    const operation = await expiredNativeOperation('mayachain')
    const submitRawTransaction = vi.fn()
    const persist = vi.fn().mockResolvedValue(undefined)
    const runtime = {
      ...ETHEREUM_DIRECT_SWAP_RUNTIME,
      isTransactionKnown: vi.fn().mockResolvedValue(false),
      submitRawTransaction
    }

    const result = await submitSignedEvmCrossChainOperation({
      operation,
      runtime,
      publicProvider: noReceiptProvider({
        hash: operation.sourceTransaction.txHash
      }),
      privateProvider: noReceiptProvider(),
      persist,
      validateSource: () => undefined
    })

    expect(result.status).toBe('source-submitted')
    expect(result.statusMessage).toMatch(/expired and remains pending/iu)
    expect(submitRawTransaction).not.toHaveBeenCalled()
    expect(persist).toHaveBeenCalledWith(result)
  })

  it('fails an expired never-submitted native source without approval-cleanup errors', async () => {
    const operation = await expiredNativeOperation('thorchain', 'source-signed')
    const submitRawTransaction = vi.fn()
    const runtime = {
      ...ETHEREUM_DIRECT_SWAP_RUNTIME,
      isTransactionKnown: vi.fn().mockResolvedValue(false),
      submitRawTransaction
    }

    const result = await submitSignedEvmCrossChainOperation({
      operation,
      runtime,
      publicProvider: noReceiptProvider(),
      privateProvider: noReceiptProvider(),
      persist: vi.fn().mockResolvedValue(undefined),
      validateSource: () => undefined
    })

    expect(result.status).toBe('failed')
    expect(result.statusMessage).not.toMatch(/approval/iu)
    expect(submitRawTransaction).not.toHaveBeenCalled()
  })

  it('accepts an already-confirmed expired source before attempting expiry recovery', async () => {
    const operation = await expiredNativeOperation('mayachain', 'source-signed')
    const submitRawTransaction = vi.fn()
    const isTransactionKnown = vi.fn()
    const runtime = {
      ...ETHEREUM_DIRECT_SWAP_RUNTIME,
      isTransactionKnown,
      submitRawTransaction
    }

    const result = await submitSignedEvmCrossChainOperation({
      operation,
      runtime,
      publicProvider: noReceiptProvider(),
      privateProvider: {
        getTransactionReceipt: vi.fn().mockResolvedValue({
          hash: operation.sourceTransaction.txHash,
          status: 1,
          blockNumber: 22_334_455
        })
      } as unknown as JsonRpcProvider,
      persist: vi.fn().mockResolvedValue(undefined),
      validateSource: () => undefined
    })

    expect(result.status).toBe('source-confirmed')
    expect(result.sourceBlockNumber).toBe(22_334_455)
    expect(isTransactionKnown).not.toHaveBeenCalled()
    expect(submitRawTransaction).not.toHaveBeenCalled()
  })

  it('does not broadcast a never-submitted token authorization after the Maya route expires', async () => {
    const signer = new Wallet(`0x${'22'.repeat(32)}`)
    const tokenAddress = '0x2222222222222222222222222222222222222222'
    const spender = '0x3333333333333333333333333333333333333333'
    const signed = await signEvmCrossChainBatch({
      runtime: ETHEREUM_DIRECT_SWAP_RUNTIME,
      publicProvider: {
        getFeeData: vi.fn().mockResolvedValue({
          maxFeePerGas: 2n,
          maxPriorityFeePerGas: 1n,
          gasPrice: null
        }),
        estimateGas: vi.fn().mockResolvedValue(120_000n),
        getBalance: vi.fn().mockResolvedValue(10n ** 18n)
      } as unknown as JsonRpcProvider,
      privateProvider: {
        send: vi.fn().mockResolvedValue('0x3')
      } as unknown as JsonRpcProvider,
      signer,
      authorizations: [
        {
          kind: 'approval',
          tokenAddress,
          spender,
          amount: 10_000n,
          gasLimit: 60_000n
        }
      ],
      sourceTransaction: {
        chainId: 1,
        to: '0x4444444444444444444444444444444444444444',
        data: '0x1234',
        value: 0n
      },
      sourceExpiresAt: '2000-01-01T00:00:00.000Z'
    })
    const operation: UnifiedCrossChainSwapOperation = {
      ...(await expiredNativeOperation('mayachain', 'source-signed')),
      sourceAddress: signer.address,
      fromAssetOptionId: 'usdt-ethereum',
      amountIn: '0.01',
      amountInAtomic: '10000',
      authorizationTransactions: signed.authorizationTransactions,
      approvalCleanupTransactions: signed.approvalCleanupTransactions,
      sourceTransaction: signed.sourceTransaction,
      recovery: {
        kind: 'mayachain-inbound',
        primaryId: signed.sourceTransaction.txHash
      }
    }
    const submitRawTransaction = vi.fn()
    const runtime = {
      ...ETHEREUM_DIRECT_SWAP_RUNTIME,
      isTransactionKnown: vi.fn().mockResolvedValue(false),
      submitRawTransaction
    }

    const result = await submitSignedEvmCrossChainOperation({
      operation,
      runtime,
      publicProvider: noReceiptProvider(),
      privateProvider: noReceiptProvider(),
      persist: vi.fn().mockResolvedValue(undefined),
      validateSource: () => undefined
    })

    expect(result.status).toBe('failed')
    expect(result.statusMessage).toMatch(/before its token authorization/iu)
    expect(submitRawTransaction).not.toHaveBeenCalled()
  })

  it('does not re-simulate a token source call before its approval exists on-chain', async () => {
    const runtime = PUBLIC_DIRECT_EVM_SWAP_RUNTIMES.base
    const signer = new Wallet(`0x${'12'.repeat(32)}`)
    const tokenAddress = '0x2222222222222222222222222222222222222222'
    const spender = '0x3333333333333333333333333333333333333333'
    const protocolTarget = '0x4444444444444444444444444444444444444444'
    const publicProvider = {
      getFeeData: vi.fn().mockResolvedValue({
        maxFeePerGas: 2n,
        maxPriorityFeePerGas: 1n,
        gasPrice: null
      }),
      estimateGas: vi.fn().mockRejectedValue(
        Object.assign(new Error('missing allowance'), {
          code: 'CALL_EXCEPTION'
        })
      ),
      getBalance: vi.fn().mockResolvedValue(10n ** 18n)
    } as unknown as JsonRpcProvider
    const privateProvider = {
      getTransactionCount: vi.fn().mockResolvedValue(4)
    } as unknown as JsonRpcProvider

    const signed = await signEvmCrossChainBatch({
      runtime,
      publicProvider,
      privateProvider,
      signer,
      authorizations: [
        {
          kind: 'approval',
          tokenAddress,
          spender,
          amount: 1_890_408n,
          gasLimit: 60_000n
        }
      ],
      sourceTransaction: {
        chainId: runtime.chainId,
        to: protocolTarget,
        data: '0x1234',
        value: 0n
      },
      sourceGasLimit: 850_000n
    })

    expect(publicProvider.estimateGas).not.toHaveBeenCalled()
    expect(
      Transaction.from(signed.sourceTransaction.rawTransaction).gasLimit
    ).toBe(1_062_500n)
  })

  it('pre-signs a same-nonce cancel and following exact-approval revoke', async () => {
    const runtime = PUBLIC_DIRECT_EVM_SWAP_RUNTIMES.base
    const signer = new Wallet(`0x${'11'.repeat(32)}`)
    const tokenAddress = '0x2222222222222222222222222222222222222222'
    const spender = '0x3333333333333333333333333333333333333333'
    const protocolTarget = '0x4444444444444444444444444444444444444444'
    const publicProvider = {
      getFeeData: vi.fn().mockResolvedValue({
        maxFeePerGas: 2n,
        maxPriorityFeePerGas: 1n,
        gasPrice: null
      }),
      estimateGas: vi.fn().mockResolvedValue(120_000n),
      getBalance: vi.fn().mockResolvedValue(10n ** 18n)
    } as unknown as JsonRpcProvider
    const privateProvider = {
      getTransactionCount: vi.fn().mockResolvedValue(7)
    } as unknown as JsonRpcProvider

    const signed = await signEvmCrossChainBatch({
      runtime,
      publicProvider,
      privateProvider,
      signer,
      authorizations: [
        {
          kind: 'approval',
          tokenAddress,
          spender,
          amount: 10_000_000n,
          gasLimit: 60_000n
        }
      ],
      sourceTransaction: {
        chainId: runtime.chainId,
        to: protocolTarget,
        data: '0x1234',
        value: 0n
      },
      sourceExpiresAt: '2033-05-18T03:33:20.000Z'
    })

    expect(signed.authorizationTransactions).toHaveLength(1)
    expect(signed.sourceTransaction.nonce).toBe(8)
    expect(signed.approvalCleanupTransactions).toHaveLength(2)
    const cancel = Transaction.from(
      signed.approvalCleanupTransactions[0].rawTransaction
    )
    expect(cancel.nonce).toBe(8)
    expect(cancel.to).toBe(signer.address)
    expect(cancel.data).toBe('0x')
    const revoke = Transaction.from(
      signed.approvalCleanupTransactions[1].rawTransaction
    )
    expect(revoke.nonce).toBe(9)
    expect(revoke.to).toBe(tokenAddress)
    expect(
      ERC20.decodeFunctionData('approve', revoke.data).map(String)
    ).toEqual([spender, '0'])

    const operation: UnifiedCrossChainSwapOperation = {
      version: 2,
      id: '019fbcfb-049c-7b4e-853d-1851dcde01cb',
      profileId: '0123456789abcdef01234567',
      providerId: 'mayan-mctp',
      protocol: 'mayan-mctp',
      status: 'source-signed',
      sourceNetworkId: 'base',
      destinationNetworkId: 'ethereum',
      sourceAddress: signer.address,
      destinationAddress: signer.address,
      refundAddress: signer.address,
      fromAssetOptionId: 'usdc-base',
      toAssetOptionId: 'usdc-ethereum',
      amountIn: '10',
      amountInAtomic: '10000000',
      amountOutQuoted: '9.99',
      amountOutMinimum: '9.98',
      amountOutMinimumAtomic: '9980000',
      providerQuoteId: 'quote-1',
      quoteDeadline: '2033-05-18T03:33:20.000Z',
      preparedCommitment: `0x${'44'.repeat(32)}`,
      authorizationTransactions: signed.authorizationTransactions,
      approvalCleanupTransactions: signed.approvalCleanupTransactions,
      sourceTransaction: signed.sourceTransaction,
      recovery: {
        kind: 'mayan-explorer',
        primaryId: signed.sourceTransaction.txHash
      },
      createdAt: '2026-08-04T00:00:00.000Z',
      updatedAt: '2026-08-04T00:00:00.000Z'
    }
    expect(() =>
      assertPersistedEvmCrossChainBatch(operation, runtime, (source) => {
        expect(source.to).toBe(protocolTarget)
      })
    ).not.toThrow()

    expect(() =>
      assertPersistedEvmCrossChainBatch(
        {
          ...operation,
          approvalCleanupTransactions: [
            operation.approvalCleanupTransactions![0],
            {
              ...operation.approvalCleanupTransactions![1],
              spender: '0x5555555555555555555555555555555555555555'
            }
          ]
        },
        runtime,
        () => undefined
      )
    ).toThrow(/cleanup/iu)
  })

  it('keeps conditional revoke gas out of the normal estimate but reserves it before signing', async () => {
    const authorization = {
      kind: 'approval' as const,
      tokenAddress: '0x2222222222222222222222222222222222222222',
      spender: '0x3333333333333333333333333333333333333333',
      amount: 1n,
      gasLimit: 60_000n
    }
    // 125% source + 125% approval + 125% conditional approve(0).
    expect(
      crossChainEvmMaximumRequiredGasLimit(120_000n, [authorization])
    ).toBe(293_750n)

    const runtime = PUBLIC_DIRECT_EVM_SWAP_RUNTIMES.base
    const signer = new Wallet(`0x${'13'.repeat(32)}`)
    const publicProvider = {
      getFeeData: vi.fn().mockResolvedValue({
        maxFeePerGas: 2n,
        maxPriorityFeePerGas: 1n,
        gasPrice: 1n
      }),
      estimateGas: vi.fn().mockResolvedValue(120_000n),
      // One wei below source value plus the maximum conditional reserve.
      getBalance: vi.fn().mockResolvedValue(587_499n)
    } as unknown as JsonRpcProvider
    const privateProvider = {
      getTransactionCount: vi.fn().mockResolvedValue(1)
    } as unknown as JsonRpcProvider

    await expect(
      signEvmCrossChainBatch({
        runtime,
        publicProvider,
        privateProvider,
        signer,
        authorizations: [authorization],
        sourceTransaction: {
          chainId: runtime.chainId,
          to: '0x4444444444444444444444444444444444444444',
          data: '0x1234',
          value: 0n
        }
      })
    ).rejects.toThrow(/conditional approval cleanup/iu)
  })
})
