import { styled } from '@linaria/react'
import {
  Eye,
  EyeOff,
  KeyRound,
  ShieldCheck,
  WalletCards,
  X
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import {
  WALLET_PASSWORD_MINIMUM_CHARACTERS,
  type WalletRuntimeStatus
} from '../../../shared/wallet'
import { stripIpcErrorPrefix } from '../features/ipcError'
import type { HeaderSecurityAction } from './TopNavigation'

const Backdrop = styled.div`
  position: fixed;
  inset: 0;
  z-index: 180;
  display: grid;
  place-items: center;
  padding: 32px;
  background: rgb(0 0 0 / 78%);
  backdrop-filter: blur(12px);
  -webkit-app-region: no-drag;
`

const Modal = styled.section`
  width: min(520px, 100%);
  max-height: calc(100vh - 64px);
  overflow-y: auto;
  padding: 26px;
  border: 1px solid #191919;
  border-radius: 19px;
  background: #000;
  box-shadow: 0 32px 110px rgb(0 0 0 / 85%);
  animation: modal-in 180ms ease-out;
`

const Header = styled.div`
  display: flex;
  align-items: center;
  gap: 13px;
  margin-bottom: 23px;
`

const HeaderIcon = styled.span`
  width: 42px;
  height: 42px;
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  border: 1px solid #303030;
  border-radius: 13px;
  color: #ededed;
`

const HeaderCopy = styled.div`
  min-width: 0;
  display: grid;
  gap: 3px;

  h2 {
    margin: 0;
    color: #ededed;
    font-size: 18px;
    font-weight: 610;
    letter-spacing: -0.025em;
  }

  p {
    margin: 0;
    color: #a1a1a1;
    font-size: 12px;
    line-height: 1.45;
  }
`

const CloseButton = styled.button`
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  margin-left: auto;
  border: 0;
  border-radius: 9px;
  color: #a1a1a1;
  background: transparent;

  &:hover {
    color: #ededed;
    background: #181818;
  }
`

const Form = styled.form`
  display: grid;
  gap: 14px;
`

const Field = styled.label`
  display: grid;
  gap: 7px;
  color: #a1a1a1;
  font-size: 12px;
`

const InputWrap = styled.div`
  position: relative;
`

const Input = styled.input`
  width: 100%;
  height: 44px;
  padding: 0 46px 0 13px;
  border: 1px solid #303030;
  border-radius: 11px;
  outline: none;
  color: #ededed;
  background: #000;

  &:focus {
    border-color: #006efe;
  }
`

const Textarea = styled.textarea`
  width: 100%;
  min-height: 106px;
  resize: vertical;
  padding: 13px;
  border: 1px solid #303030;
  border-radius: 11px;
  outline: none;
  color: #ededed;
  background: #000;
  font: 13px/1.55 "Geist Mono Variable", monospace;
  user-select: text;

  &:focus {
    border-color: #006efe;
  }
`

const InlineButton = styled.button`
  position: absolute;
  top: 0;
  right: 0;
  width: 43px;
  height: 44px;
  display: grid;
  place-items: center;
  border: 0;
  color: #a1a1a1;
  background: transparent;
`

const TextButton = styled.button`
  padding: 0;
  border: 0;
  color: #58a2ff;
  background: transparent;
  font-size: 12px;
  text-align: left;

  &:hover {
    color: #8abeff;
  }
`

const Notice = styled.div`
  padding: 11px 12px;
  border: 1px solid #191919;
  border-radius: 10px;
  color: #a1a1a1;
  font-size: 11px;
  line-height: 1.5;
`

const ReplacementConfirmation = styled.label`
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 12px;
  border: 1px solid #303030;
  border-radius: 10px;
  color: #a1a1a1;
  font-size: 11px;
  line-height: 1.5;

  input {
    width: 15px;
    height: 15px;
    flex: 0 0 auto;
    margin: 1px 0 0;
    accent-color: #006efe;
  }
`

const ErrorText = styled.div`
  padding: 10px 12px;
  border: 1px solid rgb(241 51 66 / 40%);
  border-radius: 10px;
  color: #f16772;
  font-size: 12px;
  line-height: 1.45;
`

const Actions = styled.div`
  display: flex;
  justify-content: flex-end;
  gap: 9px;
  margin-top: 3px;
`

const Button = styled.button`
  min-width: 108px;
  height: 42px;
  padding: 0 15px;
  border: 1px solid #303030;
  border-radius: 10px;
  color: #ededed;
  background: #000;
  font-size: 12px;
  font-weight: 570;

  &[data-primary='true'] {
    border-color: #006efe;
    color: white;
    background: #006efe;
  }

  &[data-danger='true'] {
    border-color: rgb(241 51 66 / 58%);
    color: #fff;
    background: #b42331;
  }

  &:disabled {
    cursor: default;
    opacity: 0.42;
  }
`

const PhraseGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  user-select: text;
`

const Word = styled.div`
  min-width: 0;
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr);
  gap: 7px;
  padding: 9px;
  border: 1px solid #191919;
  border-radius: 9px;
  color: #ededed;
  background: #000;
  font: 12px "Geist Mono Variable", monospace;

  span {
    color: #666;
    text-align: right;
  }
`

function errorMessage(error: unknown): string {
  return stripIpcErrorPrefix(error, 'Wallet security operation failed')
}

const ACTION_COPY: Record<
  HeaderSecurityAction,
  { title: string; description: string }
> = {
  'restore-wallet': {
    title: 'Restore existing wallet',
    description: 'Replace the active profile with an existing BIP39 wallet.'
  },
  backup: {
    title: 'Back up seed',
    description: 'Reveal the recovery phrase only for deliberate offline backup.'
  },
  'backup-anonymous-public': {
    title: 'Back up Anonymous public seed',
    description:
      'This phrase controls only the current public Anonymous addresses.'
  },
  'backup-0zk': {
    title: 'Back up 0zk seed',
    description:
      'This permanent phrase restores the shared RAILGUN 0zk identity and shielded funds.'
  },
  'create-anonymous-public': {
    title: 'Create new Anonymous public wallet',
    description:
      'Generate new public addresses without changing the 0zk identity.'
  },
  'setup-password': {
    title: 'Set up password',
    description: 'Replace automatic Windows unlock with Argon2id password protection.'
  },
  'change-password': {
    title: 'Change password',
    description: 'Re-encrypt the vault key under a new Argon2id password.'
  },
  'disable-password': {
    title: 'Disable password',
    description: 'Return this wallet to automatic Windows account unlock.'
  }
}

export function WalletSecurity({
  action,
  anonymous,
  status,
  onStatus,
  onClose
}: {
  action: HeaderSecurityAction
  anonymous: boolean
  status: WalletRuntimeStatus
  onStatus: (status: WalletRuntimeStatus) => void
  onClose: () => void
}): React.JSX.Element {
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [recoveryPhrase, setRecoveryPhrase] = useState('')
  const [privacyRecoveryPhrase, setPrivacyRecoveryPhrase] = useState('')
  const [recoveryMode, setRecoveryMode] = useState(!status.unlocked && action === 'change-password')
  const [showPasswords, setShowPasswords] = useState(false)
  const [mnemonic, setMnemonic] = useState<string | null>(null)
  const [replacementConfirmed, setReplacementConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      setCurrentPassword('')
      setNewPassword('')
      setConfirmation('')
      setRecoveryPhrase('')
      setPrivacyRecoveryPhrase('')
      setMnemonic(null)
    }
  }, [])

  const copy = ACTION_COPY[action]
  const needsNewPassword =
    action === 'setup-password' || action === 'change-password'
  const isBackup =
    action === 'backup' ||
    action === 'backup-anonymous-public' ||
    action === 'backup-0zk'
  const passwordBackup = isBackup && status.passwordEnabled
  const passwordPublicReplacement =
    action === 'create-anonymous-public' && status.passwordEnabled
  const passwordWalletReplacement =
    action === 'restore-wallet' && anonymous && status.passwordEnabled

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy) return
    setError(null)
    if (needsNewPassword && newPassword !== confirmation) {
      setError('New password and confirmation do not match')
      return
    }
    setBusy(true)
    try {
      if (isBackup) {
        const password = passwordBackup ? currentPassword : undefined
        const result =
          action === 'backup-0zk'
            ? await window.arxWallet.backupAnonymousSeed('0zk', password)
            : action === 'backup-anonymous-public'
              ? await window.arxWallet.backupAnonymousSeed('public', password)
              : await window.arxWallet.backupSeed(password)
        setCurrentPassword('')
        if (!mountedRef.current) return
        setMnemonic(result.mnemonic)
        return
      }
      if (action === 'create-anonymous-public') {
        const result = await window.arxWallet.createNewAnonymousPublicWallet(
          passwordPublicReplacement ? currentPassword : undefined
        )
        setCurrentPassword('')
        if (!mountedRef.current) return
        onStatus(result.status)
        onClose()
        return
      }
      if (action === 'restore-wallet') {
        const result = await window.arxWallet.replaceWallet(
          recoveryPhrase,
          passwordWalletReplacement ? currentPassword : undefined
        )
        setCurrentPassword('')
        setRecoveryPhrase('')
        if (!mountedRef.current) return
        onStatus(result.status)
        onClose()
        return
      }
      if (action === 'setup-password') {
        const nextStatus = await window.arxWallet.setUpPassword(newPassword)
        if (!mountedRef.current) return
        onStatus(nextStatus)
        onClose()
        return
      }

      const authorization = recoveryMode
        ? ({
            method: 'recovery',
            recoveryPhrase,
            ...(anonymous ? { privacyRecoveryPhrase } : {})
          } as const)
        : ({
            method: 'password',
            password: currentPassword
          } as const)

      const nextStatus =
        action === 'change-password'
          ? await window.arxWallet.changePassword({
              authorization,
              newPassword
            })
          : await window.arxWallet.disablePassword({ authorization })
      if (!mountedRef.current) return
      onStatus(nextStatus)
      onClose()
    } catch (nextError) {
      if (mountedRef.current) setError(errorMessage(nextError))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const canSubmit =
    action === 'restore-wallet'
      ? recoveryPhrase.trim().length > 0 &&
        replacementConfirmed &&
        (!passwordWalletReplacement || currentPassword.length > 0)
      : action === 'create-anonymous-public'
        ? replacementConfirmed &&
          (!passwordPublicReplacement || currentPassword.length > 0)
        : isBackup
          ? !status.passwordEnabled || currentPassword.length > 0
          : action === 'setup-password'
            ? Array.from(newPassword).length >=
                WALLET_PASSWORD_MINIMUM_CHARACTERS && confirmation.length > 0
            : (recoveryMode
                ? recoveryPhrase.trim().length > 0 && (!anonymous || privacyRecoveryPhrase.trim().length > 0)
                : currentPassword.length > 0) &&
              (!needsNewPassword ||
                (Array.from(newPassword).length >=
                  WALLET_PASSWORD_MINIMUM_CHARACTERS &&
                  confirmation.length > 0))

  return (
    <Backdrop
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <Modal
        role="dialog"
        aria-modal="true"
        aria-labelledby="wallet-security-title"
      >
        <Header>
          <HeaderIcon>
            {action === 'restore-wallet' ||
            action === 'create-anonymous-public' ? (
              <WalletCards size={19} strokeWidth={1.7} />
            ) : isBackup ? (
              <ShieldCheck size={19} strokeWidth={1.7} />
            ) : (
              <KeyRound size={19} strokeWidth={1.7} />
            )}
          </HeaderIcon>
          <HeaderCopy>
            <h2 id="wallet-security-title">{copy.title}</h2>
            <p>{copy.description}</p>
          </HeaderCopy>
          <CloseButton
            type="button"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
          >
            <X size={17} strokeWidth={1.8} />
          </CloseButton>
        </Header>

        {mnemonic ? (
          <>
            <PhraseGrid aria-label="Recovery phrase">
              {mnemonic.split(' ').map((word, index) => (
                <Word key={`${word}-${index}`}>
                  <span>{index + 1}</span>
                  {word}
                </Word>
              ))}
            </PhraseGrid>
            <Notice>
              Write these words down in order and keep them offline. Anyone with
              this phrase controls the{' '}
              {action === 'backup-0zk'
                ? '0zk identity and shielded funds'
                : 'corresponding wallet'}
              . ARX does not copy it to the clipboard.
            </Notice>
            <Actions>
              <Button type="button" onClick={onClose}>
                Done
              </Button>
            </Actions>
          </>
        ) : (
          <Form onSubmit={(event) => void submit(event)}>
            {action === 'restore-wallet' && (
              <>
                <Field>
                  Recovery phrase
                  <Textarea
                    autoFocus
                    value={recoveryPhrase}
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    placeholder="Enter 12, 18, or 24 words"
                    onChange={(event) => setRecoveryPhrase(event.target.value)}
                  />
                </Field>
                <Notice>
                  Replacing the active wallet does not move funds. ARX will
                  forget the current profile on this device, clear its local swap
                  history, and restore automatic Windows unlock for the imported
                  wallet. Back up the current seed first if you may need it again.
                </Notice>
                <ReplacementConfirmation>
                  <input
                    type="checkbox"
                    checked={replacementConfirmed}
                    onChange={(event) =>
                      setReplacementConfirmed(event.target.checked)
                    }
                  />
                  <span>
                    I have backed up the current wallet and understand that this
                    replaces it on this device.
                  </span>
                </ReplacementConfirmation>
              </>
            )}

            {action === 'create-anonymous-public' && (
              <>
                <Notice>
                  This creates a new public Anonymous identity across supported
                  chains. ARX does not move funds, pending transfers, or history
                  from the current public addresses. The permanent 0zk identity
                  and all shielded balances stay unchanged.
                </Notice>
                <ReplacementConfirmation>
                  <input
                    type="checkbox"
                    checked={replacementConfirmed}
                    onChange={(event) =>
                      setReplacementConfirmed(event.target.checked)
                    }
                  />
                  <span>
                    I backed up the current Anonymous public seed and understand
                    that its public funds are not moved to the new wallet.
                  </span>
                </ReplacementConfirmation>
              </>
            )}

            {(passwordBackup ||
              passwordPublicReplacement ||
              passwordWalletReplacement ||
              ((action === 'change-password' ||
                action === 'disable-password') &&
                !recoveryMode)) && (
              <Field>
                Current password
                <InputWrap>
                  <Input
                    autoFocus
                    type={showPasswords ? 'text' : 'password'}
                    value={currentPassword}
                    autoComplete="current-password"
                    onChange={(event) => setCurrentPassword(event.target.value)}
                  />
                  <InlineButton
                    type="button"
                    aria-label={
                      showPasswords ? 'Hide passwords' : 'Show passwords'
                    }
                    onClick={() => setShowPasswords((visible) => !visible)}
                  >
                    {showPasswords ? (
                      <EyeOff size={16} strokeWidth={1.7} />
                    ) : (
                      <Eye size={16} strokeWidth={1.7} />
                    )}
                  </InlineButton>
                </InputWrap>
              </Field>
            )}

            {(action === 'change-password' ||
              action === 'disable-password') &&
              recoveryMode && (
                <>
                <Field>
                  {anonymous ? 'Anonymous public recovery phrase' : 'Recovery phrase'}
                  <Textarea
                    autoFocus
                    value={recoveryPhrase}
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    onChange={(event) => setRecoveryPhrase(event.target.value)}
                  />
                </Field>
                {anonymous && (
                  <Field>
                    0zk recovery phrase
                    <Textarea
                      value={privacyRecoveryPhrase}
                      spellCheck={false}
                      autoCapitalize="none"
                      autoCorrect="off"
                      onChange={(event) => setPrivacyRecoveryPhrase(event.target.value)}
                    />
                  </Field>
                )}
                </>
              )}

            {needsNewPassword && (
              <>
                <Field>
                  New password
                  <InputWrap>
                    <Input
                      autoFocus={action === 'setup-password'}
                      type={showPasswords ? 'text' : 'password'}
                      value={newPassword}
                      autoComplete="new-password"
                      onChange={(event) => setNewPassword(event.target.value)}
                    />
                    <InlineButton
                      type="button"
                      aria-label={
                        showPasswords ? 'Hide passwords' : 'Show passwords'
                      }
                      onClick={() => setShowPasswords((visible) => !visible)}
                    >
                      {showPasswords ? (
                        <EyeOff size={16} strokeWidth={1.7} />
                      ) : (
                        <Eye size={16} strokeWidth={1.7} />
                      )}
                    </InlineButton>
                  </InputWrap>
                </Field>
                <Field>
                  Confirm new password
                  <Input
                    type={showPasswords ? 'text' : 'password'}
                    value={confirmation}
                    autoComplete="new-password"
                    onChange={(event) => setConfirmation(event.target.value)}
                  />
                </Field>
                <Notice>Minimum 8 characters.</Notice>
              </>
            )}

            {(action === 'change-password' ||
              action === 'disable-password') && (
              <TextButton
                type="button"
                onClick={() => {
                  setError(null)
                  setCurrentPassword('')
                  setRecoveryPhrase('')
                  setPrivacyRecoveryPhrase('')
                  setRecoveryMode((enabled) => !enabled)
                }}
              >
                {recoveryMode
                  ? 'Use current password'
                  : 'Forgot password? Use recovery phrase'}
              </TextButton>
            )}

            {action === 'disable-password' && (
              <Notice>
                Disabling the password restores automatic Windows account unlock.
                The vault remains encrypted, but same-user malware can ask Windows
                to decrypt its wrapping key.
              </Notice>
            )}
            {error && <ErrorText role="alert">{error}</ErrorText>}
            <Actions>
              <Button type="button" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button
                type="submit"
                data-primary={
                  action !== 'disable-password' &&
                  action !== 'restore-wallet' &&
                  action !== 'create-anonymous-public'
                }
                data-danger={
                  action === 'disable-password' ||
                  action === 'restore-wallet' ||
                  action === 'create-anonymous-public'
                }
                disabled={busy || !canSubmit}
              >
                {busy
                  ? 'Working…'
                  : action === 'restore-wallet'
                    ? 'Replace wallet'
                  : action === 'create-anonymous-public'
                    ? 'Create new wallet'
                  : isBackup
                    ? 'Reveal seed'
                    : copy.title}
              </Button>
            </Actions>
          </Form>
        )}
      </Modal>
    </Backdrop>
  )
}
