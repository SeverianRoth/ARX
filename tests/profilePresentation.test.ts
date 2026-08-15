import { describe, expect, it } from 'vitest'

import {
  isAgentProfileVisible,
  walletProfileBalanceChecksEnabled,
  walletProfileSwitcherOptions
} from '../src/renderer/src/features/wallet/profilePresentation'
import type {
  WalletProfileState,
  WalletRuntimeStatus
} from '../src/shared/wallet'

const activeStatus: WalletRuntimeStatus = {
  hasProfile: true,
  unlocked: true,
  storageMode: 'device',
  passwordEnabled: false,
  requiresRecoveryMigration: false
}

function profileState(options: {
  agentAvailable: boolean
  agentVisible: boolean
  anonymousVisible: boolean
  anonymousAvailable?: boolean
  experienceMode?: 'simple' | 'privacy' | null
}): WalletProfileState {
  return {
    experienceMode:
      options.experienceMode === undefined
        ? 'privacy'
        : options.experienceMode,
    privacyUpgradePending: false,
    activeProfile: 'main',
    activeStatus,
    profiles: {
      main: {
        kind: 'main',
        label: 'Main',
        available: true,
        visible: true
      },
      agent: {
        kind: 'agent',
        label: 'Agent',
        available: options.agentAvailable,
        visible: options.agentVisible
      },
      anonymous: {
        kind: 'anonymous',
        label: 'Anonymous',
        available: options.anonymousAvailable ?? true,
        visible: options.anonymousVisible
      }
    }
  }
}

describe('wallet profile header presentation', () => {
  it('shows Main plus only the available visible secondary profiles', () => {
    expect(
      walletProfileSwitcherOptions(
        profileState({
          agentAvailable: false,
          agentVisible: false,
          anonymousVisible: true
        })
      )
    ).toEqual(['main', 'anonymous'])
    expect(
      walletProfileSwitcherOptions(
        profileState({
          agentAvailable: true,
          agentVisible: true,
          anonymousVisible: false
        })
      )
    ).toEqual(['main', 'agent'])
  })

  it('removes the whole chooser when both secondary profiles are hidden', () => {
    const state = profileState({
      agentAvailable: true,
      agentVisible: false,
      anonymousVisible: false
    })
    expect(walletProfileSwitcherOptions(state)).toEqual([])
    expect(isAgentProfileVisible(state)).toBe(false)
  })

  it('allows passive balance checks only for available visible profiles', () => {
    const hidden = profileState({
      agentAvailable: true,
      agentVisible: false,
      anonymousVisible: false
    })
    expect(walletProfileBalanceChecksEnabled(hidden, 'main')).toBe(true)
    expect(walletProfileBalanceChecksEnabled(hidden, 'agent')).toBe(false)
    expect(walletProfileBalanceChecksEnabled(hidden, 'anonymous')).toBe(false)
    expect(walletProfileBalanceChecksEnabled(null, 'main')).toBe(false)

    const unavailable = profileState({
      agentAvailable: false,
      agentVisible: true,
      anonymousVisible: true
    })
    expect(walletProfileBalanceChecksEnabled(unavailable, 'agent')).toBe(false)
    expect(walletProfileBalanceChecksEnabled(unavailable, 'anonymous')).toBe(true)
  })

  it('suppresses profile choices and all balance checks until onboarding is chosen', () => {
    const onboarding = profileState({
      agentAvailable: false,
      agentVisible: false,
      anonymousAvailable: false,
      anonymousVisible: false,
      experienceMode: null
    })
    expect(walletProfileSwitcherOptions(onboarding)).toEqual([])
    expect(walletProfileBalanceChecksEnabled(onboarding, 'main')).toBe(false)
    expect(walletProfileBalanceChecksEnabled(onboarding, 'anonymous')).toBe(
      false
    )
  })
})
