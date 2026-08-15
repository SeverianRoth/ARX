export function approvalSimulationSucceeded(returnData: string): boolean {
  if (returnData === '0x') return true

  try {
    return BigInt(returnData) !== 0n
  } catch {
    return false
  }
}

export function shouldResetExactApproval({
  currentAllowance,
  desiredAllowance,
  directApprovalSupported
}: {
  currentAllowance: bigint
  desiredAllowance: bigint
  directApprovalSupported: boolean
}): boolean {
  return (
    currentAllowance > 0n &&
    currentAllowance !== desiredAllowance &&
    !directApprovalSupported
  )
}
