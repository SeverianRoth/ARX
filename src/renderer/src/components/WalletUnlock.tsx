import { styled } from '@linaria/react'
import { Eye, EyeOff, KeyRound, ShieldCheck } from 'lucide-react'
import { useState } from 'react'

import type { WalletRuntimeStatus } from '../../../shared/wallet'

const Backdrop = styled.div`
  position: fixed;
  inset: 76px 0 0;
  z-index: 72;
  display: grid;
  place-items: center;
  padding: 32px;
  background: rgb(0 0 0 / 94%);
  backdrop-filter: blur(12px);
  -webkit-app-region: no-drag;
`

const Panel = styled.section`
  width: min(480px, 100%);
  padding: 30px;
  border: 1px solid #191919;
  border-radius: 20px;
  background: #000;
  box-shadow: 0 30px 100px rgb(0 0 0 / 80%);
  animation: modal-in 180ms ease-out;
`

const Header = styled.div`
  display: grid;
  justify-items: center;
  gap: 12px;
  margin-bottom: 24px;
  text-align: center;
`

const Icon = styled.span`
  width: 48px;
  height: 48px;
  display: grid;
  place-items: center;
  border: 1px solid #303030;
  border-radius: 15px;
  color: #ededed;
`

const Title = styled.h2`
  margin: 0;
  color: #ededed;
  font-size: 21px;
  font-weight: 610;
  letter-spacing: -0.03em;
`

const Copy = styled.p`
  margin: -4px 0 0;
  color: #a1a1a1;
  font-size: 13px;
  line-height: 1.5;
`

const Form = styled.form`
  display: grid;
  gap: 13px;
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
  min-height: 108px;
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
`

const ErrorText = styled.div`
  padding: 10px 12px;
  border: 1px solid rgb(241 51 66 / 40%);
  border-radius: 10px;
  color: #f16772;
  font-size: 12px;
  line-height: 1.45;
`

const Submit = styled.button`
  height: 44px;
  border: 1px solid #006efe;
  border-radius: 11px;
  color: white;
  background: #006efe;
  font-size: 13px;
  font-weight: 590;

  &:disabled {
    cursor: default;
    opacity: 0.45;
  }
`

const Hint = styled.p`
  margin: 2px 0 0;
  color: #666;
  font-size: 11px;
  line-height: 1.45;
  text-align: center;
`

const RecoveryButton = styled.button`
  justify-self: center;
  padding: 0;
  border: 0;
  color: #58a2ff;
  background: transparent;
  font-size: 12px;

  &:hover {
    color: #8abeff;
  }
`

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': Error: /u, '')
  }
  return 'Unable to unlock wallet'
}

export function WalletUnlock({
  status,
  onReady
}: {
  status: WalletRuntimeStatus
  onReady: (status: WalletRuntimeStatus) => void
}): React.JSX.Element {
  const [credential, setCredential] = useState('')
  const [deviceRecovery, setDeviceRecovery] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const passwordMode = status.storageMode === 'password'
  const deviceMode = status.storageMode === 'device'

  const unlock = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const result = await window.arxWallet.unlockWallet(
        passwordMode
          ? { method: 'password', password: credential }
          : deviceMode && !deviceRecovery
            ? { method: 'device' }
            : { method: 'recovery', recoveryPhrase: credential }
      )
      setCredential('')
      onReady(result.status)
    } catch (nextError) {
      setError(errorMessage(nextError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Backdrop>
      <Panel aria-live="polite">
        <Header>
          <Icon>
            {passwordMode ? (
              <KeyRound size={21} strokeWidth={1.7} />
            ) : (
              <ShieldCheck size={21} strokeWidth={1.7} />
            )}
          </Icon>
          <Title>
            {passwordMode
              ? 'Unlock ARX'
              : deviceMode
                ? deviceRecovery
                  ? 'Repair wallet unlock'
                  : 'Retry wallet unlock'
                : 'Secure existing wallet'}
          </Title>
          <Copy>
            {passwordMode
              ? 'Enter the optional password you enabled for this wallet.'
              : deviceMode
                ? deviceRecovery
                  ? 'Enter the matching recovery phrase to rebuild this wallet’s Windows-protected vault.'
                  : status.automaticUnlockError ??
                    'Windows protected storage did not unlock automatically. Retry without exposing the seed.'
                : 'This development wallet predates encrypted storage. Enter its recovery phrase once; ARX will encrypt it on disk and stop asking on future starts.'}
          </Copy>
        </Header>
        <Form onSubmit={(event) => void unlock(event)}>
          {passwordMode && (
            <Field>
              Password
              <InputWrap>
                <Input
                  autoFocus
                  type={showPassword ? 'text' : 'password'}
                  value={credential}
                  autoComplete="current-password"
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
          {!passwordMode && (!deviceMode || deviceRecovery) && (
            <Field>
              Recovery phrase
              <Textarea
                autoFocus
                value={credential}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                onChange={(event) => setCredential(event.target.value)}
              />
            </Field>
          )}
          {error && <ErrorText role="alert">{error}</ErrorText>}
          <Submit
            type="submit"
            disabled={
              busy ||
              ((!deviceMode || deviceRecovery) && credential.length === 0)
            }
          >
            {busy
              ? deviceMode && !deviceRecovery
                ? 'Retrying…'
                : 'Unlocking…'
              : deviceMode && !deviceRecovery
                ? 'Retry Windows unlock'
                : passwordMode
                  ? 'Unlock wallet'
                  : deviceRecovery
                    ? 'Repair and unlock'
                    : 'Encrypt and continue'}
          </Submit>
          {deviceMode && (
            <RecoveryButton
              type="button"
              onClick={() => {
                setCredential('')
                setError(null)
                setDeviceRecovery((enabled) => !enabled)
              }}
            >
              {deviceRecovery
                ? 'Retry Windows unlock'
                : 'Use recovery phrase instead'}
            </RecoveryButton>
          )}
          {passwordMode && (
            <Hint>
              Forgot it? Open header settings and use Change password or Disable
              password with the recovery phrase.
            </Hint>
          )}
        </Form>
      </Panel>
    </Backdrop>
  )
}
