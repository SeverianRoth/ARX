import type { AnonymousFundingOperation, AnonymousFundingPreview } from '../../shared/privacy'

export function assertAgentFundingPreview(
  preview: AnonymousFundingPreview
): AnonymousFundingPreview {
  let maximumPublicFee: bigint
  let maximumApprovalShieldFee: bigint
  let publicSwapFee = 0n
  try {
    maximumPublicFee = BigInt(preview.maximumPublicNetworkFeeWei)
    maximumApprovalShieldFee = BigInt(
      preview.maximumApprovalShieldNetworkFeeWei
    )
    if (preview.publicSwap) {
      publicSwapFee = BigInt(preview.publicSwap.networkFeeWei)
    }
  } catch {
    throw new Error('Agent-funded Anonymous preview has invalid fee limits')
  }
  if (
    preview.sourceProfile !== 'agent' ||
    preview.destinationProfile !== 'anonymous' ||
    (preview.shieldAmountAtomic ?? preview.shieldUsdtAtomic) !== '10000000' ||
    (preview.targetAsset ?? '0zk-usdt') !== '0zk-usdt' ||
    !['eth', 'usdt'].includes(preview.sourceAsset) ||
    preview.shieldUsdtAtomic !== '10000000' ||
    preview.successfulTerminalAsset !== '0zk-usdt' ||
    preview.automaticUnshield !== false ||
    maximumPublicFee <= 0n ||
    maximumApprovalShieldFee <= 0n ||
    preview.stages.some((stage) => /unshield/iu.test(stage)) ||
    (preview.sourceAsset === 'eth' &&
      (!preview.publicSwap ||
        preview.publicSwap.provider !== 'uniswap' ||
        preview.publicSwap.route.length === 0 ||
        !/^0x[a-fA-F0-9]{64}$/u.test(
          preview.publicSwap.routeCommitment
        ) ||
        preview.publicSwap.executionProtection.failClosed !== true ||
        preview.publicSwap.freshnessProtection.onchainDeadline !== true ||
        maximumPublicFee !==
          maximumApprovalShieldFee + publicSwapFee)) ||
    (preview.sourceAsset === 'usdt' &&
      (preview.publicSwap !== undefined ||
        maximumPublicFee !== maximumApprovalShieldFee))
  ) {
    throw new Error('Agent-funded Anonymous preview crossed its fixed boundary')
  }
  return preview
}

export function assertAgentFundingOperation(
  operation: AnonymousFundingOperation
): AnonymousFundingOperation {
  if (
    operation.authorizationScope !== 'funded-test' ||
    operation.sourceProfile !== 'agent' ||
    operation.destinationProfile !== 'anonymous' ||
    (operation.principalAtomic ?? operation.principalUsdtAtomic) !== '10000000' ||
    !['eth', 'usdt'].includes(operation.sourceAsset) ||
    operation.principalUsdtAtomic !== '10000000' ||
    operation.terminalAsset !== '0zk-usdt' ||
    operation.automaticUnshield !== false ||
    (operation.publicSwapRetryCount !== undefined &&
      (!Number.isInteger(operation.publicSwapRetryCount) ||
        operation.publicSwapRetryCount < 0 ||
        operation.publicSwapRetryCount > 100)) ||
    (operation.lastPublicSwapRetryError !== undefined &&
      (typeof operation.lastPublicSwapRetryError !== 'string' ||
        operation.lastPublicSwapRetryError.length > 240)) ||
    (operation.nextPublicSwapRetryAt !== undefined &&
      !Number.isFinite(Date.parse(operation.nextPublicSwapRetryAt))) ||
    (operation.sourceAsset === 'eth' &&
      operation.stage !== 'reviewed' &&
      (!operation.maximumPublicSwapNetworkFeeWei ||
        !/^0x[a-fA-F0-9]{64}$/u.test(
          operation.publicSwapRouteCommitment ?? ''
        )))
  ) {
    throw new Error('Agent-funded Anonymous operation crossed its fixed boundary')
  }
  return operation
}
