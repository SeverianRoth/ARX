import type { ThorchainQuoteSources } from './thorchainRuntime'
import {
  ARX_PUBLIC_TREASURY_ADDRESSES,
  ARX_SWAP_FEE_BASIS_POINTS
} from '../../shared/arxFees'
import type { MayachainAsset } from './mayachainConfig'
import {
  parseThorchainInputAmount,
  protocolAtomicToAssetAtomic,
  reconcileThorchainQuotes,
  thorchainDurationEstimate,
  type ReconciledThorchainQuote
} from './thorchainValidation'
import { MAYACHAIN_DECIMALS } from './mayachainConfig'
import { formatUnits } from 'ethers'

function mayaError(error: unknown): never {
  if (error instanceof Error) {
    throw new Error(error.message.replaceAll('THORChain', 'MayaChain'), {
      cause: error
    })
  }
  throw error
}

export function parseMayachainInputAmount(
  amount: string,
  sourceDecimals: number
): ReturnType<typeof parseThorchainInputAmount> {
  try {
    return parseThorchainInputAmount(amount, sourceDecimals)
  } catch (error) {
    return mayaError(error)
  }
}

export function reconcileMayachainQuotes(input: {
  readonly snapshots: ThorchainQuoteSources
  readonly sourceAsset: MayachainAsset
  readonly destinationAsset: MayachainAsset
  readonly amountThorAtomic: bigint
  readonly destinationAddress: string
  readonly refundAddress: string
  readonly nowMs?: number
  readonly affiliateAddress?: string
  readonly affiliateBasisPoints?: number
}): ReconciledThorchainQuote {
  try {
    const affiliateBasisPoints =
      input.affiliateBasisPoints ?? ARX_SWAP_FEE_BASIS_POINTS
    return reconcileThorchainQuotes({
      ...input,
      affiliateAddress:
        affiliateBasisPoints === 0
          ? undefined
          : input.affiliateAddress ?? ARX_PUBLIC_TREASURY_ADDRESSES.mayachain,
      ...(affiliateBasisPoints > 0
        ? {
            affiliateTreasuryAddress:
              ARX_PUBLIC_TREASURY_ADDRESSES.mayachain
          }
        : {}),
      affiliateBasisPoints,
      affiliateAssetSymbol: 'CACAO',
      affiliateSettlementLabel: 'CACAO affiliate payout on MAYAChain',
      quoteOutputDecimals: input.destinationAsset.protocolSettlement
        ? input.destinationAsset.decimals
        : MAYACHAIN_DECIMALS
    })
  } catch (error) {
    return mayaError(error)
  }
}

export function formatMayachainOutput(
  amount: bigint,
  asset: MayachainAsset
): string {
  try {
    const quoteDecimals = asset.protocolSettlement
      ? asset.decimals
      : MAYACHAIN_DECIMALS
    return formatUnits(
      protocolAtomicToAssetAtomic(amount, quoteDecimals, asset.decimals),
      asset.decimals
    )
  } catch (error) {
    return mayaError(error)
  }
}

export const mayachainDurationEstimate = thorchainDurationEstimate
