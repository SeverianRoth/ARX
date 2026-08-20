export interface InstalledUpdateEligibility {
  readonly isPackaged: boolean
  readonly platform: NodeJS.Platform
  readonly portableExecutableFile?: string
  readonly hasUpdateConfiguration: boolean
  readonly hasTrustedReleaseVerifier: boolean
}

export function isInstalledUpdateBuild(
  eligibility: InstalledUpdateEligibility
): boolean {
  return (
    eligibility.isPackaged &&
    eligibility.platform === 'win32' &&
    !eligibility.portableExecutableFile &&
    eligibility.hasUpdateConfiguration &&
    eligibility.hasTrustedReleaseVerifier
  )
}
