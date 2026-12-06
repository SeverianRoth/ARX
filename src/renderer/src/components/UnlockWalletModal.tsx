import { styled } from '@linaria/react'
import { Eye, EyeOff, LockKeyhole, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { WalletRuntimeStatus } from '../../../shared/wallet'
import { stripIpcErrorPrefix } from '../features/ipcError'

const ModalBackdrop = styled.div`
  position: fixed;
  z-index: 120;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgb(0 0 0 / 72%);
  backdrop-filter: blur(4px);
  animation: backdrop-in 150ms ease;
  -webkit-app-region: no-drag;
`

const ModalPanel = styled.section`
  width: min(460px, calc(100vw - 48px));
  max-height: calc(100vh - 52px);
  overflow-y: auto;
  border: 1px solid #303030;
  border-radius: 18px;
  background: #000;
  box-shadow: 0 28px 90px rgb(0 0 0 / 78%);
  animation: modal-in 190ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const ModalHeader = styled.div`
  height: 68px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 0 22px;
  border-bottom: 1px solid #191919;
`

const HeaderIdentity = styled.div`
  display: flex;
  align-items: center;
  gap: 12px;
`

const LockBadge = styled.span`
  width: 38px;
  height: 38px;
  display: grid;
  place-items: center;
  border: 1px solid #303030;
  border-radius: 11px;
  color: #ededed;
`

const ModalTitle = styled.h2`
  margin: 0;
  color: #ededed;
  font-size: 17px;
  font-weight: 590;
  letter-spacing: -0.025em;
`

const CloseButton = styled.button`
  width: 36px;
  height: 36px;
  display: grid;
  place-items: center;
  border: 1px solid transparent;
  border-radius: 10px;
  color: #a1a1a1;
  background: transparent;

  &:hover:not(:disabled) {
    color: #ededed;
    border-color: #191919;
  }

  &:disabled {
    cursor: default;
    opacity: 0.45;
  }
`

const Form = styled.form`
  display: grid;
  gap: 16px;
  padding: 22px;
`

const Message = styled.p`
  margin: 0;
  color: #a1a1a1;
  font-size: 13px;
  line-height: 1.55;
`

const Field = styled.label`
  display: grid;
  gap: 8px;
  color: #a1a1a1;
  font-size: 12px;
`

const InputWrap = styled.div`
  position: relative;
`

const PasswordInput = styled.input`
  width: 100%;
  height: 44px;
  padding: 0 46px 0 13px;
  border: 1px solid #303030;
  border-radius: 11px;
  outline: 0;
  color: #ededed;
  background: #000;
  font-size: 13px;
  user-select: text;

  &:focus {
    border-color: #006efe;
  }

  &::placeholder {
    color: #666;
  }
`

const RevealButton = styled.button`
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

  &:hover {
    color: #ededed;
  }
`

const RecoveryInput = styled.textarea`
  width: 100%;
  min-height: 108px;
  resize: vertical;
  padding: 13px;
  border: 1px solid #303030;
  border-radius: 11px;
  outline: 0;
  color: #ededed;
  background: #000;
  font: 13px/1.55 "Geist Mono Variable", monospace;
  user-select: text;

  &:focus {
    border-color: #006efe;
  }

  &::placeholder {
    color: #666;
  }
`

const ErrorBox = styled.div`
  padding: 10px 12px;
  border: 1px solid rgb(241 51 66 / 42%);
  border-radius: 10px;
  color: #f16772;
  font-size: 12px;
  line-height: 1.45;
`

const SubmitButton = styled.button`
  height: 46px;
  border: 1px solid #006efe;
  border-radius: 12px;
  color: #fff;
  background: #006efe;
  font-size: 13px;
  font-weight: 590;

  &:hover:not(:disabled) {
    background: #147aff;
  }

  &:disabled {
    cursor: default;
    color: #666;
    border-color: #191919;
    background: #000;
  }
`

export interface UnlockWalletModalProps {
  status: WalletRuntimeStatus | null
  titleId?: string
  onUnlocked: (status: WalletRuntimeStatus) => void | Promise<void>
  onClose: () => void
  onBusyChange?: (busy: boolean) => void
}

export function UnlockWalletModal({
  status,
  titleId = 'unlock-wallet-modal-title',
  onUnlocked,
  onClose,
  onBusyChange
}: UnlockWalletModalProps): React.JSX.Element {
  const [credential, setCredential] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const busyRef = useRef(false)
  const onBusyChangeRef = useRef(onBusyChange)
  onBusyChangeRef.current = onBusyChange

  const storageMode = status?.storageMode
  const passwordMode = storageMode === 'password'
  const deviceMode = storageMode === 'device'

  const handleClose = useCallback((): void => {
    if (busyRef.current) return
    setCredential('')
    setShowPassword(false)
    setError(null)
    onClose()
  }, [onClose])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      setCredential('')
      setShowPassword(false)
      if (busyRef.current) {
        busyRef.current = false
        onBusyChangeRef.current?.(false)
      }
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busyRef.current) {
        event.stopPropagation()
        handleClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleClose])

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (busyRef.current) return
    if (!deviceMode && credential.length === 0) return

    busyRef.current = true
    setBusy(true)
    onBusyChangeRef.current?.(true)
    setError(null)
    try {
      const result = await window.arxWallet.unlockWallet(
        passwordMode
          ? { method: 'password', password: credential }
          : deviceMode
            ? { method: 'device' }
            : { method: 'recovery', recoveryPhrase: credential }
      )
      setCredential('')
      setShowPassword(false)
      if (!mountedRef.current) return
      await onUnlocked(result.status)
    } catch (caught) {
      if (mountedRef.current) {
        setError(stripIpcErrorPrefix(caught, 'Unable to unlock this wallet'))
      }
    } finally {
      busyRef.current = false
      onBusyChangeRef.current?.(false)
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  return (
    <ModalBackdrop
      role="presentation"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) handleClose()
      }}
    >
      <ModalPanel
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <ModalHeader>
          <HeaderIdentity>
            <LockBadge>
              <LockKeyhole size={18} strokeWidth={1.8} />
            </LockBadge>
            <ModalTitle id={titleId}>Unlock wallet</ModalTitle>
          </HeaderIdentity>
          <CloseButton
            type="button"
            aria-label="Close unlock dialog"
            disabled={busy}
            onClick={handleClose}
          >
            <X size={18} strokeWidth={1.7} />
          </CloseButton>
        </ModalHeader>

        <Form onSubmit={(event) => void submit(event)}>
          <Message>
            {passwordMode
              ? 'Enter the wallet password to enable signing.'
              : deviceMode
                ? 'Retry Windows automatic wallet unlock.'
                : 'Enter the matching recovery phrase once to migrate this older ARX wallet into encrypted local storage.'}
          </Message>

          {passwordMode && (
            <Field>
              Password
              <InputWrap>
                <PasswordInput
                  type={showPassword ? 'text' : 'password'}
                  value={credential}
                  autoFocus
                  autoComplete="current-password"
                  disabled={busy}
                  placeholder="Enter wallet password"
                  onChange={(event) => setCredential(event.target.value)}
                />
                <RevealButton
                  type="button"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPassword((visible) => !visible)}
                >
                  {showPassword ? (
                    <EyeOff size={16} strokeWidth={1.7} />
                  ) : (
                    <Eye size={16} strokeWidth={1.7} />
                  )}
                </RevealButton>
              </InputWrap>
            </Field>
          )}

          {!passwordMode && !deviceMode && (
            <Field>
              Recovery phrase
              <RecoveryInput
                value={credential}
                autoFocus
                disabled={busy}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                placeholder="Enter the recovery phrase for this ARX wallet"
                onChange={(event) => setCredential(event.target.value)}
              />
            </Field>
          )}

          {error && <ErrorBox role="alert">{error}</ErrorBox>}

          <SubmitButton
            type="submit"
            disabled={busy || (!deviceMode && credential.length === 0)}
          >
            {busy ? 'Unlocking…' : 'Unlock wallet'}
          </SubmitButton>
        </Form>
      </ModalPanel>
    </ModalBackdrop>
  )
}
