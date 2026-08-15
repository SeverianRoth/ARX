import { styled } from '@linaria/react'
import {
  ArrowLeftRight,
  ChevronRight,
  Eye,
  EyeOff,
  Link2,
  KeyRound,
  Network,
  Settings2,
  ShieldCheck,
  UserPlus,
  WalletCards
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import arxMarkUrl from '../../../../icons/arx-mark-white.svg'
import type {
  OperationalWalletProfileKind,
  SecondaryWalletProfileKind,
  WalletProfileState
} from '../../../shared/wallet'
import { formatCurrency } from '../features/wallet/format'
import { walletProfileSwitcherOptions } from '../features/wallet/profilePresentation'
import { getPortfolioFiatBalance } from '../features/wallet/walletMath'
import { useAppSelector } from '../hooks'
import { HeaderUpdateAction } from './HeaderUpdateAction'
import { HeaderNotifications } from './HeaderNotifications'

const Header = styled.header`
  position: relative;
  z-index: 90;
  height: 76px;
  flex: 0 0 76px;
  display: flex;
  align-items: center;
  padding: 0 26px;
  border-bottom: 1px solid #191919;
  background: #000;
  -webkit-app-region: drag;

  &[data-draggable='false'] {
    -webkit-app-region: no-drag;
  }
`

const BalanceBlock = styled.div`
  align-self: stretch;
  display: flex;
  align-items: center;
  gap: 13px;
  min-width: 0;
`

const ProfileSwitcher = styled.div`
  height: 34px;
  display: inline-flex;
  align-items: stretch;
  gap: 2px;
  margin-left: 2px;
  padding: 2px;
  border: 1px solid #191919;
  border-radius: 10px;
  background: #000;
  -webkit-app-region: no-drag;
`

const ProfileButton = styled.button`
  position: relative;
  min-width: 51px;
  height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: 7px;
  color: #666;
  background: transparent;
  font-size: 11px;
  font-weight: 600;
  transition:
    color 140ms ease,
    background-color 140ms ease;

  &:not(:disabled):hover {
    color: #ededed;
    background: #151515;
  }

  &[data-active='true'] {
    color: #c4b5fd;
    background: rgb(167 139 250 / 10%);
  }

  &[data-active='true']::after {
    content: '';
    position: absolute;
    right: 9px;
    bottom: 2px;
    left: 9px;
    height: 1px;
    border-radius: 99px;
    background: #a78bfa;
    box-shadow: 0 0 9px rgb(167 139 250 / 72%);
  }

  &:disabled {
    cursor: default;
    opacity: 0.32;
  }

  &:focus-visible {
    outline: 2px solid #a78bfa;
    outline-offset: 1px;
  }
`

const Mark = styled.img`
  width: 34px;
  height: 34px;
  display: block;
  flex: 0 0 34px;
  object-fit: contain;
  pointer-events: none;
  user-select: none;
`

const PortfolioValue = styled.strong`
  color: #ededed;
  font-size: 20px;
  font-weight: 580;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.02em;
`

const SettingsButton = styled.button`
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border: 0;
  border-radius: 9px;
  color: #a1a1a1;
  background: transparent;
  -webkit-app-region: no-drag;
  transition:
    color 140ms ease,
    background-color 140ms ease;

  &:hover {
    color: #ededed;
    background: #181818;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const SettingsWrap = styled.div`
  position: relative;
  -webkit-app-region: no-drag;
`

const SettingsMenu = styled.div`
  position: absolute;
  top: 44px;
  left: 0;
  z-index: 120;
  width: 286px;
  padding: 8px;
  border: 1px solid #191919;
  border-radius: 14px;
  background: #000;
  box-shadow: 0 22px 70px rgb(0 0 0 / 80%);
  animation: menu-in 150ms ease-out;
`

const SettingsSection = styled.div`
  padding: 8px 9px 6px;
  color: #666;
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.08em;
  text-transform: uppercase;
`

const SettingsMenuItem = styled.button`
  width: 100%;
  min-height: 42px;
  display: grid;
  grid-template-columns: 27px minmax(0, 1fr) 18px;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  border: 0;
  border-radius: 9px;
  color: #ededed;
  background: transparent;
  text-align: left;

  > svg:first-child {
    color: #a1a1a1;
  }

  > svg:last-child {
    color: #666;
  }

  &:hover:not(:disabled) {
    background: #181818;
  }

  &:disabled {
    cursor: default;
    opacity: 0.38;
  }
`

const SettingsDivider = styled.div`
  height: 1px;
  margin: 7px 4px;
  background: #191919;
`

const SettingsVersion = styled.div`
  padding: 6px 9px 4px;
  color: #555;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.02em;
  text-align: right;
`

const Navigation = styled.nav`
  position: absolute;
  top: 0;
  left: 50%;
  align-self: stretch;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  transform: translateX(-50%);
`

const HeaderActions = styled.div`
  position: absolute;
  top: 50%;
  right: 154px;
  z-index: 110;
  display: flex;
  align-items: center;
  gap: 8px;
  transform: translateY(-50%);
  -webkit-app-region: no-drag;
`

const NavItem = styled.button`
  position: relative;
  min-width: 96px;
  height: 58px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  border: 0;
  border-radius: 12px;
  color: #5d5d5d;
  background: transparent;
  font-size: 14px;
  font-weight: 570;
  -webkit-app-region: no-drag;
  transition:
    color 150ms ease,
    background-color 150ms ease,
    transform 150ms ease;

  &:not(:disabled):hover {
    color: #ededed;
    background: rgb(255 255 255 / 4%);
  }

  &[data-active='true'] {
    color: #ededed;
  }

  &[data-active='true']::after {
    content: '';
    position: absolute;
    right: 18px;
    bottom: -10px;
    left: 18px;
    height: 2px;
    border-radius: 99px;
    background: #006efe;
    box-shadow: 0 0 14px rgb(0 110 254 / 70%);
  }

  &:disabled {
    cursor: default;
    opacity: 0.72;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

export type PrimaryTab = 'wallet' | 'swap'

interface TopNavigationProps {
  windowControlsVisible: boolean
  activeTab: PrimaryTab
  onTabChange: (tab: PrimaryTab) => void
  settingsOpen: boolean
  onSettingsOpenChange: (open: boolean) => void
  onOpenProxySettings: () => void
  onOpenWalletConnect: () => void
  onOpenSecurity: (action: HeaderSecurityAction) => void
  profileState: WalletProfileState | null
  profileSwitching: boolean
  onProfileChange: (profile: OperationalWalletProfileKind) => void
  onCreateAgentWallet: () => void
  onCreateAnonymousWallet: () => void
  onProfileVisibilityChange: (
    profile: SecondaryWalletProfileKind,
    visible: boolean
  ) => void
}

export type HeaderSecurityAction =
  | 'restore-wallet'
  | 'backup'
  | 'backup-anonymous-public'
  | 'backup-0zk'
  | 'create-anonymous-public'
  | 'setup-password'
  | 'change-password'
  | 'disable-password'

export function TopNavigation({
  windowControlsVisible,
  activeTab,
  onTabChange,
  settingsOpen,
  onSettingsOpenChange,
  onOpenProxySettings,
  onOpenWalletConnect,
  onOpenSecurity,
  profileState,
  profileSwitching,
  onProfileChange,
  onCreateAgentWallet,
  onCreateAnonymousWallet,
  onProfileVisibilityChange
}: TopNavigationProps): React.JSX.Element {
  const assets = useAppSelector((state) => state.wallet.assets)
  const runtimeStatus = useAppSelector((state) => state.wallet.runtimeStatus)
  const total = getPortfolioFiatBalance(assets)
  const [maximized, setMaximized] = useState(false)
  const [fullScreen, setFullScreen] = useState(false)
  const [appVersion, setAppVersion] = useState<string | null>(null)
  const settingsRef = useRef<HTMLDivElement>(null)
  const profileSwitcherOptions = walletProfileSwitcherOptions(profileState)
  const agentProfile = profileState?.profiles.agent
  const anonymousProfile = profileState?.profiles.anonymous

  useEffect(() => {
    let mounted = true

    void Promise.all([
      window.arxWindow.isMaximized(),
      window.arxWindow.isFullScreen()
    ]).then(([initialMaximized, initialFullScreen]) => {
      if (!mounted) return

      setMaximized(initialMaximized)
      setFullScreen(initialFullScreen)
    })

    const unsubscribeMaximized = window.arxWindow.onMaximizedState(setMaximized)
    const unsubscribeFullScreen = window.arxWindow.onFullScreenState(setFullScreen)

    return () => {
      mounted = false
      unsubscribeMaximized()
      unsubscribeFullScreen()
    }
  }, [])

  useEffect(() => {
    let mounted = true
    void window.arxUpdate
      .getState()
      .then((state) => {
        if (mounted) setAppVersion(state.currentVersion)
      })
      .catch(() => undefined)

    return () => {
      mounted = false
    }
  }, [])

  useEffect(() => {
    if (!settingsOpen) return
    const closeOnOutsidePointer = (event: PointerEvent): void => {
      if (!settingsRef.current?.contains(event.target as Node)) {
        onSettingsOpenChange(false)
      }
    }
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onSettingsOpenChange(false)
    }
    window.addEventListener('pointerdown', closeOnOutsidePointer)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('pointerdown', closeOnOutsidePointer)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [onSettingsOpenChange, settingsOpen])

  const openSecurity = (action: HeaderSecurityAction): void => {
    onSettingsOpenChange(false)
    onOpenSecurity(action)
  }

  return (
    <Header data-draggable={!maximized && !fullScreen && !windowControlsVisible}>
      <BalanceBlock title={`Portfolio balance ${formatCurrency(total)}`}>
        <Mark src={arxMarkUrl} alt="" aria-hidden="true" draggable={false} />
        <PortfolioValue>{formatCurrency(total)}</PortfolioValue>
        <SettingsWrap ref={settingsRef}>
          <SettingsButton
            type="button"
            title="Settings (Ctrl+,)"
            aria-label="Open settings"
            aria-haspopup="menu"
            aria-expanded={settingsOpen}
            onClick={() => onSettingsOpenChange(!settingsOpen)}
          >
            <Settings2 size={17} strokeWidth={1.7} />
          </SettingsButton>
          {settingsOpen && (
            <SettingsMenu role="menu" aria-label="ARX settings">
              <SettingsSection>Wallet profiles</SettingsSection>
              {!agentProfile?.available ? (
                <SettingsMenuItem
                  type="button"
                  role="menuitem"
                  disabled={!profileState || profileSwitching}
                  onClick={() => {
                    onSettingsOpenChange(false)
                    onCreateAgentWallet()
                  }}
                >
                  <UserPlus size={16} strokeWidth={1.7} />
                  <span>Create Agent wallet</span>
                  <span aria-hidden="true" />
                </SettingsMenuItem>
              ) : (
                <SettingsMenuItem
                  type="button"
                  role="menuitem"
                  disabled={profileSwitching}
                  onClick={() => {
                    onSettingsOpenChange(false)
                    onProfileVisibilityChange('agent', !agentProfile.visible)
                  }}
                >
                  {agentProfile.visible ? (
                    <EyeOff size={16} strokeWidth={1.7} />
                  ) : (
                    <Eye size={16} strokeWidth={1.7} />
                  )}
                  <span>
                    {agentProfile.visible ? 'Hide' : 'Show'} Agent wallet
                  </span>
                  <span aria-hidden="true" />
                </SettingsMenuItem>
              )}
              {!anonymousProfile?.available ? (
                <SettingsMenuItem
                  type="button"
                  role="menuitem"
                  disabled={!profileState || profileSwitching}
                  onClick={() => {
                    onSettingsOpenChange(false)
                    onCreateAnonymousWallet()
                  }}
                >
                  <UserPlus size={16} strokeWidth={1.7} />
                  <span>Create Anonymous and 0zk wallets</span>
                  <span aria-hidden="true" />
                </SettingsMenuItem>
              ) : (
                <SettingsMenuItem
                  type="button"
                  role="menuitem"
                  disabled={profileSwitching}
                  onClick={() => {
                    onSettingsOpenChange(false)
                    onProfileVisibilityChange(
                      'anonymous',
                      !anonymousProfile.visible
                    )
                  }}
                >
                  {anonymousProfile.visible ? (
                    <EyeOff size={16} strokeWidth={1.7} />
                  ) : (
                    <Eye size={16} strokeWidth={1.7} />
                  )}
                  <span>
                    {anonymousProfile.visible ? 'Hide' : 'Show'} Anonymous wallet
                  </span>
                  <span aria-hidden="true" />
                </SettingsMenuItem>
              )}
              <SettingsDivider />
              <SettingsSection>Current wallet</SettingsSection>
              {profileState?.activeProfile === 'anonymous' ? (
                <SettingsMenuItem
                  type="button"
                  role="menuitem"
                  disabled={
                    !runtimeStatus?.hasProfile ||
                    !runtimeStatus.unlocked ||
                    runtimeStatus.requiresRecoveryMigration
                  }
                  onClick={() => openSecurity('create-anonymous-public')}
                >
                  <WalletCards size={16} strokeWidth={1.7} />
                  <span>Create new Anonymous public wallet</span>
                  <ChevronRight size={14} strokeWidth={1.7} />
                </SettingsMenuItem>
              ) : (
                <SettingsMenuItem
                  type="button"
                  role="menuitem"
                  disabled={
                    !runtimeStatus?.hasProfile ||
                    !runtimeStatus.unlocked ||
                    runtimeStatus.requiresRecoveryMigration
                  }
                  onClick={() => openSecurity('restore-wallet')}
                >
                  <WalletCards size={16} strokeWidth={1.7} />
                  <span>Restore existing wallet</span>
                  <ChevronRight size={14} strokeWidth={1.7} />
                </SettingsMenuItem>
              )}
              <SettingsDivider />
              <SettingsSection>Wallet security</SettingsSection>
              {profileState?.activeProfile === 'anonymous' ? (
                <>
                  <SettingsMenuItem
                    type="button"
                    role="menuitem"
                    disabled={
                      !runtimeStatus?.hasProfile ||
                      runtimeStatus.requiresRecoveryMigration
                    }
                    onClick={() => openSecurity('backup-anonymous-public')}
                  >
                    <ShieldCheck size={16} strokeWidth={1.7} />
                    <span>Back up Anonymous public seed</span>
                    <ChevronRight size={14} strokeWidth={1.7} />
                  </SettingsMenuItem>
                  <SettingsMenuItem
                    type="button"
                    role="menuitem"
                    disabled={
                      !runtimeStatus?.hasProfile ||
                      runtimeStatus.requiresRecoveryMigration
                    }
                    onClick={() => openSecurity('backup-0zk')}
                  >
                    <ShieldCheck size={16} strokeWidth={1.7} />
                    <span>Back up 0zk seed</span>
                    <ChevronRight size={14} strokeWidth={1.7} />
                  </SettingsMenuItem>
                </>
              ) : (
                <SettingsMenuItem
                  type="button"
                  role="menuitem"
                  disabled={
                    !runtimeStatus?.hasProfile ||
                    runtimeStatus.requiresRecoveryMigration
                  }
                  onClick={() => openSecurity('backup')}
                >
                  <ShieldCheck size={16} strokeWidth={1.7} />
                  <span>Back up seed</span>
                  <ChevronRight size={14} strokeWidth={1.7} />
                </SettingsMenuItem>
              )}
              {!runtimeStatus?.passwordEnabled ? (
                <SettingsMenuItem
                  type="button"
                  role="menuitem"
                  disabled={
                    !runtimeStatus?.hasProfile ||
                    runtimeStatus.requiresRecoveryMigration
                  }
                  onClick={() => openSecurity('setup-password')}
                >
                  <KeyRound size={16} strokeWidth={1.7} />
                  <span>Set up password</span>
                  <ChevronRight size={14} strokeWidth={1.7} />
                </SettingsMenuItem>
              ) : (
                <>
                  <SettingsMenuItem
                    type="button"
                    role="menuitem"
                    onClick={() => openSecurity('change-password')}
                  >
                    <KeyRound size={16} strokeWidth={1.7} />
                    <span>Change password</span>
                    <ChevronRight size={14} strokeWidth={1.7} />
                  </SettingsMenuItem>
                  <SettingsMenuItem
                    type="button"
                    role="menuitem"
                    onClick={() => openSecurity('disable-password')}
                  >
                    <KeyRound size={16} strokeWidth={1.7} />
                    <span>Disable password</span>
                    <ChevronRight size={14} strokeWidth={1.7} />
                  </SettingsMenuItem>
                </>
              )}
              <SettingsDivider />
              <SettingsSection>Connections</SettingsSection>
              <SettingsMenuItem
                type="button"
                role="menuitem"
                onClick={() => {
                  onSettingsOpenChange(false)
                  onOpenWalletConnect()
                }}
              >
                <Link2 size={16} strokeWidth={1.7} />
                <span>WalletConnect</span>
                <ChevronRight size={14} strokeWidth={1.7} />
              </SettingsMenuItem>
              <SettingsDivider />
              <SettingsSection>Network</SettingsSection>
              <SettingsMenuItem
                type="button"
                role="menuitem"
                onClick={() => {
                  onSettingsOpenChange(false)
                  onOpenProxySettings()
                }}
              >
                <Network size={16} strokeWidth={1.7} />
                <span>Proxy</span>
                <ChevronRight size={14} strokeWidth={1.7} />
              </SettingsMenuItem>
              <SettingsDivider />
              <SettingsVersion>
                ARX {appVersion ? `v${appVersion}` : 'version unavailable'}
              </SettingsVersion>
            </SettingsMenu>
          )}
        </SettingsWrap>
        {profileSwitcherOptions.length > 0 && (
          <ProfileSwitcher aria-label="Wallet profile">
          {profileSwitcherOptions.map((profile) => {
            const summary = profileState?.profiles[profile]
            const active = profileState?.activeProfile === profile
            return (
              <ProfileButton
                key={profile}
                type="button"
                data-active={active}
                aria-pressed={active}
                title={
                  summary?.available === false
                    ? summary.unavailableReason
                    : profile === 'anonymous'
                      ? 'Switch to Anonymous — independent public wallet with access to the shared 0zk account'
                      : `Switch to ${summary?.label ?? profile}`
                }
                disabled={profileSwitching}
                onClick={() => {
                  onProfileChange(profile)
                }}
              >
                {summary?.label ??
                  `${profile[0].toUpperCase()}${profile.slice(1)}`}
              </ProfileButton>
            )
          })}
          </ProfileSwitcher>
        )}
      </BalanceBlock>

      <Navigation aria-label="Primary">
        <NavItem
          type="button"
          data-active={activeTab === 'wallet'}
          aria-current={activeTab === 'wallet' ? 'page' : undefined}
          onClick={() => onTabChange('wallet')}
        >
          <WalletCards size={18} strokeWidth={1.7} />
          Wallet
        </NavItem>
        <NavItem
          type="button"
          data-active={activeTab === 'swap'}
          aria-current={activeTab === 'swap' ? 'page' : undefined}
          onClick={() => onTabChange('swap')}
        >
          <ArrowLeftRight size={18} strokeWidth={1.7} />
          Swap
        </NavItem>
      </Navigation>

      <HeaderActions aria-label="Header actions">
        <HeaderUpdateAction />
        <HeaderNotifications />
      </HeaderActions>
    </Header>
  )
}
