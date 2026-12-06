import { styled } from '@linaria/react'
import {
  ArrowLeft,
  Bell,
  CheckCheck,
  Settings2,
  Trash2,
  X
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type {
  ARXNotificationKind,
  ARXNotificationState
} from '../../../shared/notifications'

const NotificationWrap = styled.div`
  position: relative;
  width: 34px;
  height: 34px;
  flex: 0 0 34px;
  -webkit-app-region: no-drag;
`

const BellButton = styled.button`
  position: relative;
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

  &:hover,
  &[data-open='true'] {
    color: #ededed;
    background: #181818;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const UnreadBadge = styled.span`
  position: absolute;
  top: 2px;
  right: 1px;
  min-width: 15px;
  height: 15px;
  display: grid;
  place-items: center;
  padding: 0 4px;
  border: 2px solid #000;
  border-radius: 99px;
  color: #fff;
  background: #006efe;
  font-size: 8px;
  font-weight: 750;
  line-height: 1;
  pointer-events: none;
`

const Panel = styled.div`
  position: absolute;
  top: 44px;
  right: 0;
  z-index: 150;
  width: 372px;
  overflow: hidden;
  border: 1px solid #202020;
  border-radius: 14px;
  background: #080808;
  box-shadow: 0 24px 80px rgb(0 0 0 / 86%);
  animation: menu-in 150ms ease-out;
  -webkit-app-region: no-drag;

  &[data-capture='true'] {
    animation: none;
  }
`

const PanelHeader = styled.div`
  height: 54px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 12px 0 16px;
  border-bottom: 1px solid #191919;
`

const PanelTitle = styled.strong`
  min-width: 0;
  flex: 1;
  color: #ededed;
  font-size: 14px;
  font-weight: 650;
`

const HeaderAction = styled.button`
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 0 8px;
  border: 0;
  border-radius: 8px;
  color: #858585;
  background: transparent;
  font-size: 10px;
  font-weight: 620;

  &:hover:not(:disabled) {
    color: #ededed;
    background: #181818;
  }

  &:disabled {
    opacity: 0.36;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 1px;
  }
`

const NotificationList = styled.div`
  max-height: 420px;
  overflow-y: auto;
  overscroll-behavior: contain;
`

const NotificationRow = styled.div`
  position: relative;
  display: grid;
  grid-template-columns: 10px minmax(0, 1fr) 26px;
  gap: 10px;
  padding: 13px 10px 13px 16px;
  border-bottom: 1px solid #151515;
  background: rgb(0 110 254 / 3%);
  cursor: pointer;

  &[data-read='true'] {
    background: transparent;
  }

  &:hover {
    background: #111;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: -2px;
  }
`

const KindDot = styled.span`
  width: 7px;
  height: 7px;
  margin-top: 5px;
  border-radius: 99px;
  background: #006efe;
  box-shadow: 0 0 10px rgb(0 110 254 / 55%);

  &[data-tone='success'] {
    background: #35c97a;
    box-shadow: 0 0 10px rgb(53 201 122 / 45%);
  }

  &[data-tone='danger'] {
    background: #ff5d66;
    box-shadow: 0 0 10px rgb(255 93 102 / 45%);
  }

  &[data-tone='private'] {
    background: #a78bfa;
    box-shadow: 0 0 10px rgb(167 139 250 / 50%);
  }
`

const NotificationCopy = styled.div`
  min-width: 0;
`

const NotificationTitle = styled.div`
  overflow: hidden;
  color: #e8e8e8;
  font-size: 12px;
  font-weight: 640;
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const NotificationBody = styled.div`
  margin-top: 3px;
  color: #878787;
  font-size: 11px;
  line-height: 1.45;
`

const NotificationTime = styled.div`
  margin-top: 6px;
  color: #505050;
  font-size: 9px;
  font-weight: 560;
`

const DismissButton = styled.button`
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border: 0;
  border-radius: 7px;
  color: #555;
  background: transparent;

  &:hover {
    color: #d7d7d7;
    background: #202020;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 1px;
  }
`

const EmptyState = styled.div`
  min-height: 180px;
  display: grid;
  place-items: center;
  padding: 30px;
  color: #5f5f5f;
  font-size: 12px;
  text-align: center;
`

const SettingsBody = styled.div`
  max-height: 474px;
  overflow-y: auto;
  padding: 8px;
`

const SettingsIntro = styled.div`
  padding: 8px 10px 12px;
  color: #6f6f6f;
  font-size: 10px;
  line-height: 1.5;
`

const PreferenceButton = styled.button`
  width: 100%;
  min-height: 48px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 34px;
  align-items: center;
  gap: 12px;
  padding: 7px 10px;
  border: 0;
  border-radius: 9px;
  color: #dedede;
  background: transparent;
  text-align: left;

  &:hover {
    background: #151515;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: -1px;
  }
`

const PreferenceLabel = styled.span`
  display: block;
  font-size: 11px;
  font-weight: 590;
  line-height: 1.35;
`

const PreferenceHint = styled.span`
  display: block;
  margin-top: 2px;
  color: #616161;
  font-size: 9px;
  font-weight: 450;
  line-height: 1.35;
`

const Toggle = styled.span`
  position: relative;
  width: 32px;
  height: 18px;
  border-radius: 99px;
  background: #292929;
  transition: background-color 140ms ease;

  &::after {
    content: '';
    position: absolute;
    top: 3px;
    left: 3px;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: #888;
    transition:
      transform 140ms ease,
      background-color 140ms ease;
  }

  &[data-enabled='true'] {
    background: #006efe;
  }

  &[data-enabled='true']::after {
    background: #fff;
    transform: translateX(14px);
  }
`

const Footer = styled.div`
  min-height: 40px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 7px 12px;
  border-top: 1px solid #191919;
  color: #555;
  font-size: 9px;
`

const preferenceRows: readonly {
  kind: ARXNotificationKind
  label: string
  hint: string
}[] = [
  {
    kind: 'incoming-transfer',
    label: 'Incoming transfers',
    hint: 'A regular public transfer is confirmed.'
  },
  {
    kind: 'outgoing-transfer-confirmed',
    label: 'Outgoing transfers confirmed',
    hint: 'A public send reaches confirmed status.'
  },
  {
    kind: 'outgoing-transfer-failed',
    label: 'Outgoing transfers failed',
    hint: 'A public send fails on-chain.'
  },
  {
    kind: 'swap-confirmed',
    label: 'Swaps confirmed',
    hint: 'A same-chain or cross-chain swap completes.'
  },
  {
    kind: 'swap-failed',
    label: 'Swaps failed or reverted',
    hint: 'A swap terminally fails or reverts.'
  },
  {
    kind: 'swap-refunded',
    label: 'Swap refunds',
    hint: 'A failed cross-chain route returns its funds.'
  },
  {
    kind: 'private-funds-available',
    label: '0zk funds available',
    hint: 'POI standby completes and shielded funds become spendable.'
  },
  {
    kind: 'private-operation-confirmed',
    label: 'Private operations confirmed',
    hint: 'A private swap, transfer, or withdrawal completes.'
  },
  {
    kind: 'private-operation-failed',
    label: 'Private operations failed',
    hint: 'Private funding or an authorized private operation fails.'
  },
  {
    kind: 'update-ready',
    label: 'Updates ready',
    hint: 'A verified ARX update finishes downloading.'
  }
]

function notificationTone(
  kind: ARXNotificationKind
): 'default' | 'success' | 'danger' | 'private' {
  if (kind.includes('failed')) return 'danger'
  if (kind.startsWith('private-')) return 'private'
  if (
    kind === 'incoming-transfer' ||
    kind === 'outgoing-transfer-confirmed' ||
    kind === 'swap-confirmed' ||
    kind === 'swap-refunded'
  ) {
    return 'success'
  }
  return 'default'
}

function relativeTime(timestamp: string): string {
  const parsed = Date.parse(timestamp)
  if (!Number.isFinite(parsed)) return 'Recently'
  const elapsed = Math.max(0, Date.now() - parsed)
  if (elapsed < 60_000) return 'Just now'
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d ago`
  return new Date(parsed).toLocaleDateString()
}

export function HeaderNotifications(): React.JSX.Element {
  const captureView = new URLSearchParams(window.location.search).get(
    'arx-capture'
  )
  const [state, setState] = useState<ARXNotificationState | null>(null)
  const [open, setOpen] = useState(
    captureView === 'notifications' || captureView === 'notification-settings'
  )
  const [settings, setSettings] = useState(
    captureView === 'notification-settings'
  )
  const wrapRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)
  const stateSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    let receivedPush = false
    const unsubscribe = window.arxNotifications.onState((next) => {
      receivedPush = true
      stateSeqRef.current += 1
      if (mountedRef.current) setState(next)
    })
    void window.arxNotifications
      .getState()
      .then((next) => {
        if (mountedRef.current && !receivedPush) setState(next)
      })
      .catch(() => undefined)
    return () => {
      mountedRef.current = false
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const closeOnOutsidePointer = (event: PointerEvent): void => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setOpen(false)
        setSettings(false)
      }
    }
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setOpen(false)
        setSettings(false)
      }
    }
    window.addEventListener('pointerdown', closeOnOutsidePointer)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('pointerdown', closeOnOutsidePointer)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  const updateState = (promise: Promise<ARXNotificationState>): void => {
    const seq = ++stateSeqRef.current
    void promise
      .then((next) => {
        if (mountedRef.current && stateSeqRef.current === seq) setState(next)
      })
      .catch(() => {
        void window.arxNotifications
          .getState()
          .then((next) => {
            if (mountedRef.current && stateSeqRef.current === seq) setState(next)
          })
          .catch(() => undefined)
      })
  }

  const unreadCount = state?.unreadCount ?? 0

  return (
    <NotificationWrap ref={wrapRef}>
      <BellButton
        type="button"
        title="Notifications"
        aria-label={
          unreadCount > 0
            ? `Notifications, ${unreadCount} unread`
            : 'Notifications'
        }
        aria-haspopup="dialog"
        aria-expanded={open}
        data-open={open}
        onClick={() => {
          setOpen((value) => !value)
          if (open) setSettings(false)
        }}
      >
        <Bell
          size={17}
          strokeWidth={1.7}
          fill={unreadCount > 0 ? 'currentColor' : 'none'}
        />
        {unreadCount > 0 && (
          <UnreadBadge aria-hidden="true">
            {unreadCount > 9 ? '9+' : unreadCount}
          </UnreadBadge>
        )}
      </BellButton>

      {open && (
        <Panel
          role="dialog"
          aria-label="ARX notifications"
          data-capture={captureView ? true : undefined}
        >
          <PanelHeader>
            {settings && (
              <HeaderAction
                type="button"
                title="Back to notifications"
                aria-label="Back to notifications"
                onClick={() => setSettings(false)}
              >
                <ArrowLeft size={15} strokeWidth={1.7} />
              </HeaderAction>
            )}
            <PanelTitle>
              {settings ? 'Notification settings' : 'Notifications'}
            </PanelTitle>
            {!settings && unreadCount > 0 && (
              <HeaderAction
                type="button"
                onClick={() => updateState(window.arxNotifications.markAllRead())}
              >
                <CheckCheck size={14} strokeWidth={1.7} />
                Read all
              </HeaderAction>
            )}
            {!settings && (
              <HeaderAction
                type="button"
                title="Notification settings"
                aria-label="Notification settings"
                onClick={() => setSettings(true)}
              >
                <Settings2 size={15} strokeWidth={1.7} />
              </HeaderAction>
            )}
          </PanelHeader>

          {settings ? (
            <SettingsBody>
              <SettingsIntro>
                Each switch controls both the Windows alert and future entries
                in this inbox. Event checkpoints still advance while a category
                is off, so old alerts do not reappear when it is enabled again.
              </SettingsIntro>
              {preferenceRows.map((row) => {
                const enabled = state?.preferences.enabled[row.kind] ?? true
                return (
                  <PreferenceButton
                    key={row.kind}
                    type="button"
                    role="switch"
                    aria-checked={enabled}
                    onClick={() =>
                      updateState(
                        window.arxNotifications.setPreference(
                          row.kind,
                          !enabled
                        )
                      )
                    }
                  >
                    <span>
                      <PreferenceLabel>{row.label}</PreferenceLabel>
                      <PreferenceHint>{row.hint}</PreferenceHint>
                    </span>
                    <Toggle data-enabled={enabled} aria-hidden="true" />
                  </PreferenceButton>
                )
              })}
            </SettingsBody>
          ) : state?.items.length ? (
            <NotificationList>
              {state.items.map((item) => (
                <NotificationRow
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  data-read={item.read}
                  onClick={() => {
                    if (!item.read) {
                      updateState(window.arxNotifications.markRead(item.id))
                    }
                  }}
                  onKeyDown={(event) => {
                    if (
                      !item.read &&
                      (event.key === 'Enter' || event.key === ' ')
                    ) {
                      event.preventDefault()
                      updateState(window.arxNotifications.markRead(item.id))
                    }
                  }}
                >
                  <KindDot data-tone={notificationTone(item.kind)} />
                  <NotificationCopy>
                    <NotificationTitle>{item.title}</NotificationTitle>
                    <NotificationBody>{item.body}</NotificationBody>
                    <NotificationTime>
                      {relativeTime(item.createdAt)}
                    </NotificationTime>
                  </NotificationCopy>
                  <DismissButton
                    type="button"
                    title="Dismiss notification"
                    aria-label="Dismiss notification"
                    onClick={(event) => {
                      event.stopPropagation()
                      updateState(window.arxNotifications.dismiss(item.id))
                    }}
                  >
                    <X size={13} strokeWidth={1.8} />
                  </DismissButton>
                </NotificationRow>
              ))}
            </NotificationList>
          ) : (
            <EmptyState>No notifications yet.</EmptyState>
          )}

          <Footer>
            <span>
              {state?.nativeSupported
                ? 'Windows alerts supported by this build'
                : 'Windows alerts unavailable in this build'}
            </span>
            {!settings && Boolean(state?.items.length) && (
              <HeaderAction
                type="button"
                onClick={() => updateState(window.arxNotifications.clear())}
              >
                <Trash2 size={13} strokeWidth={1.7} />
                Clear
              </HeaderAction>
            )}
          </Footer>
        </Panel>
      )}
    </NotificationWrap>
  )
}
