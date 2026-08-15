import type {
  OperationalWalletProfileKind,
  WalletProfileState
} from '../../../../shared/wallet'

const SECONDARY_PROFILES = ['agent', 'anonymous'] as const

/**
 * Main needs no selector by itself. Return Main plus each visible secondary
 * profile only when there is an actual profile choice to present.
 */
export function walletProfileSwitcherOptions(
  state: WalletProfileState | null
): OperationalWalletProfileKind[] {
  if (!state || state.experienceMode === null) return []
  const visibleSecondary = SECONDARY_PROFILES.filter((profile) => {
    const summary = state.profiles[profile]
    return summary.available && summary.visible
  })
  return visibleSecondary.length === 0
    ? []
    : ['main', ...visibleSecondary]
}

export function isAgentProfileVisible(state: WalletProfileState | null): boolean {
  const agent = state?.profiles.agent
  return Boolean(agent?.available && agent.visible)
}

export function walletProfileBalanceChecksEnabled(
  state: WalletProfileState | null,
  profile: OperationalWalletProfileKind
): boolean {
  if (state?.experienceMode === null) return false
  const summary = state?.profiles[profile]
  return Boolean(summary?.available && summary.visible)
}
