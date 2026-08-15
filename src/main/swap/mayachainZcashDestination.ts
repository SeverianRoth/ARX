import { formatUnits } from 'ethers'

import type {
  SwapQuote,
  UnifiedCrossChainSwapOperation,
  WalletPublicProfile
} from '../../shared/wallet'
import { parseDecimalUnits } from '../wallet/amounts'
import type { MayachainAsset } from './mayachainConfig'
import type { ThorchainSettlementTracker } from './thorchainSettlementTracker'
import type {
  SwapWalletAccess,
  SwapWalletKeyMaterial
} from './swapWalletAccess'

const ZCASH_SHIELD_RETRY_MS = 15 * 60_000

function shieldingRetryMessage(error: unknown): string {
  const reason =
    error instanceof Error && error.message.trim().length > 0
      ? error.message.replace(/\s+/gu, ' ').trim()
      : 'unknown native-wallet failure'
  return `MayaChain swap completed; automatic Ironwood shielding will retry: ${reason}`.slice(
    0,
    240
  )
}

export interface MayachainDestinationQuoteAdjustment {
  readonly expectedOutAtomic: bigint
  readonly minimumOutAtomic: bigint
  readonly includedProtocolFees?: SwapQuote['includedProtocolFees']
  readonly routeWarning?: string
  readonly durationExtraSeconds?: number
}

export async function resolveMayachainDestinationAddress(input: {
  readonly walletAccess: SwapWalletAccess
  readonly profile: WalletPublicProfile
  readonly destinationAsset: MayachainAsset
  readonly keyMaterial?: SwapWalletKeyMaterial
}): Promise<string> {
  const address =
    input.destinationAsset.chain === 'ZEC'
      ? await input.walletAccess.zcashShieldedSwapAddress(
          input.profile,
          input.keyMaterial
        )
      : await input.walletAccess.address(
          input.profile,
          input.destinationAsset.networkId,
          input.keyMaterial
        )
  if (
    input.destinationAsset.chain === 'ZEC' &&
    !/^zs1[0-9a-z]+$/u.test(address)
  ) {
    throw new Error('MayaChain Zcash destination is not a native Sapling address')
  }
  return address
}

export function adjustMayachainDestinationQuote(input: {
  readonly destinationAsset: MayachainAsset
  readonly expectedOutAtomic: bigint
  readonly minimumOutAtomic: bigint
}): MayachainDestinationQuoteAdjustment {
  return {
    expectedOutAtomic: input.expectedOutAtomic,
    minimumOutAtomic: input.minimumOutAtomic
  }
}

export function isShieldedZcashAddress(address: string): boolean {
  return /^(?:u1|zs1)[0-9a-z]+$/u.test(address)
}

export async function postProcessMayachainZcashDestination(input: {
  readonly settlement: ThorchainSettlementTracker
  readonly walletAccess: SwapWalletAccess
  readonly profile: WalletPublicProfile
  readonly seed?: Buffer
  readonly completed: UnifiedCrossChainSwapOperation
}): Promise<UnifiedCrossChainSwapOperation> {
  const { settlement, walletAccess, profile, seed, completed } = input
  if (completed.destinationNetworkId !== 'zcash-mainnet') {
    seed?.fill(0)
    return completed
  }
  // Current live MAYANodes pay ARX's wallet-owned Sapling receiver directly.
  // Keep any already-persisted private destination terminal, and retain the
  // transparent-shield state machine only for pre-direct-payout operations.
  if (isShieldedZcashAddress(completed.destinationAddress)) {
    seed?.fill(0)
    return completed
  }
  let operation = completed
  const prior = operation.zcashDestinationShielding
  try {
    if (prior?.status === 'confirmed') return operation
    if (prior?.transactionId && seed) {
      const status = await walletAccess.zcashTransactionStatus(
        profile,
        Buffer.from(seed),
        prior.transactionId,
        operation.destinationTxHash
      )
      if (status === 'confirmed') {
        const confirmed = {
          ...operation,
          status: 'completed' as const,
          ...(prior.amountAtomic
            ? { amountOutActual: formatUnits(prior.amountAtomic, 8) }
            : {}),
          zcashDestinationShielding: {
            ...prior,
            status: 'confirmed' as const,
            updatedAt: new Date().toISOString()
          },
          statusMessage:
            'MayaChain swap completed and the ZEC payout is shielded in Ironwood',
          updatedAt: new Date().toISOString(),
          completedAt: new Date().toISOString()
        }
        await settlement.persist(confirmed)
        return confirmed
      }
      if (
        status === 'pending' ||
        (status === undefined &&
          prior.status === 'submitted' &&
          Date.now() - Date.parse(prior.updatedAt) < ZCASH_SHIELD_RETRY_MS)
      ) {
        const pending = {
          ...operation,
          status: 'completed' as const,
          zcashDestinationShielding: {
            ...prior,
            status: 'submitted' as const
          },
          statusMessage:
            'MayaChain swap completed; automatic Ironwood shielding is pending',
          updatedAt: new Date().toISOString(),
          completedAt: operation.completedAt ?? new Date().toISOString()
        }
        await settlement.persist(pending)
        return pending
      }
    }
    if (!seed) {
      const waiting = {
        ...operation,
        status: 'completed' as const,
        zcashDestinationShielding: prior ?? {
          kind: 'zcash-ironwood-shield' as const,
          transparentAddress: operation.destinationAddress,
          status: 'waiting' as const,
          updatedAt: new Date().toISOString()
        },
        statusMessage:
          'MayaChain swap completed; unlock ARX to finish automatic Ironwood shielding',
        updatedAt: new Date().toISOString(),
        completedAt: operation.completedAt ?? new Date().toISOString()
      }
      await settlement.persist(waiting)
      return waiting
    }
    operation = {
      ...operation,
      status: 'completed',
      zcashDestinationShielding: prior ?? {
        kind: 'zcash-ironwood-shield',
        transparentAddress: operation.destinationAddress,
        status: 'waiting',
        updatedAt: new Date().toISOString()
      },
      statusMessage:
        'MayaChain swap completed; preparing automatic Ironwood shielding',
      updatedAt: new Date().toISOString(),
      completedAt: operation.completedAt ?? new Date().toISOString()
    }
    // Zcash synchronization can take minutes. Persist the transition before
    // opening the native wallet so a restart never leaves a completed Maya
    // payout looking lost while the shield transaction is being prepared.
    await settlement.persist(operation)
    const scanTransactionId = operation.destinationTxHash?.toLowerCase()
    if (!scanTransactionId || !/^[a-fA-F0-9]{64}$/u.test(scanTransactionId)) {
      throw new Error('The confirmed MayaChain Zcash payout ID is missing')
    }
    const shield = await walletAccess.broadcastZcashTransparentShield({
      profile,
      seed: Buffer.from(seed),
      scanTransactionId,
      beforeBroadcast: async (checkpoint, preview) => {
        operation = {
          ...operation,
          status: 'completed',
          zcashDestinationShielding: {
            kind: 'zcash-ironwood-shield',
            transparentAddress: operation.destinationAddress,
            status: 'signed',
            transactionId: checkpoint.transactionId,
            amountAtomic: parseDecimalUnits(preview.amount, 8).toString(),
            feeAtomic: parseDecimalUnits(preview.feeAmount, 8).toString(),
            updatedAt: new Date().toISOString()
          },
          statusMessage:
            'MayaChain swap completed; signed automatic Ironwood shielding transaction',
          updatedAt: new Date().toISOString(),
          completedAt: operation.completedAt ?? new Date().toISOString()
        }
        await settlement.persist(operation)
      }
    })
    const submitted = {
      ...operation,
      status: 'completed' as const,
      zcashDestinationShielding: {
        kind: 'zcash-ironwood-shield' as const,
        transparentAddress: operation.destinationAddress,
        status: 'submitted' as const,
        transactionId: shield.txid,
        amountAtomic: shield.amountAtomic,
        feeAtomic: shield.feeAtomic,
        updatedAt: new Date().toISOString()
      },
      statusMessage:
        'MayaChain swap completed; automatic Ironwood shielding is pending',
      updatedAt: new Date().toISOString(),
      completedAt: operation.completedAt ?? new Date().toISOString()
    }
    await settlement.persist(submitted)
    return submitted
  } catch (error) {
    console.warn(
      'Automatic Zcash shielding will retry:',
      error instanceof Error ? error.message.slice(0, 240) : 'unknown failure'
    )
    const retryAt = new Date().toISOString()
    const statusMessage = shieldingRetryMessage(error)
    const waiting = {
      ...operation,
      status: 'completed' as const,
      zcashDestinationShielding: {
        ...(operation.zcashDestinationShielding ??
          prior ?? {
            kind: 'zcash-ironwood-shield' as const,
            transparentAddress: operation.destinationAddress,
            status: 'waiting' as const
          }),
        updatedAt: retryAt
      },
      statusMessage,
      updatedAt: retryAt,
      completedAt: operation.completedAt ?? retryAt
    }
    await settlement.persist(waiting)
    return waiting
  } finally {
    seed?.fill(0)
  }
}
