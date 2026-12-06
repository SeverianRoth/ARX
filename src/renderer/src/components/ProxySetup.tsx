import { styled } from '@linaria/react'
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Globe2,
  LoaderCircle,
  LockKeyhole,
  Shield,
  ShieldCheck,
  TriangleAlert,
  Wifi,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type {
  ARXConnectionMode,
  ARXProxyProtocol,
  ARXProxyStatus,
  ARXSystemNetworkMode
} from '../../../shared/proxy'
import { stripIpcErrorPrefix } from '../features/ipcError'

const Backdrop = styled.div`
  position: fixed;
  inset: 0;
  z-index: 200;
  display: grid;
  place-items: center;
  padding: 32px;
  background: #000;
  -webkit-app-region: no-drag;
  animation: backdrop-in 150ms ease;
`

const Panel = styled.section`
  position: relative;
  width: min(530px, 100%);
  padding: 34px;
  border: 1px solid #1f1f1f;
  border-radius: 22px;
  background: #090909;
  box-shadow: 0 30px 100px rgb(0 0 0 / 75%);
  animation: modal-in 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const IconButton = styled.button`
  position: absolute;
  top: 16px;
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border: 0;
  border-radius: 9px;
  color: #a1a1a1;
  background: transparent;

  &:hover {
    color: #ededed;
    background: #181818;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const CloseButton = styled(IconButton)`
  right: 16px;
`

const BackButton = styled(IconButton)`
  left: 16px;
`

const Header = styled.div`
  display: grid;
  justify-items: center;
  gap: 13px;
  margin-bottom: 26px;
  text-align: center;
`

const HeaderIcon = styled.span`
  width: 52px;
  height: 52px;
  display: grid;
  place-items: center;
  border: 1px solid #303030;
  border-radius: 16px;
  color: #ededed;
  background: #111;
`

const Title = styled.h1`
  margin: 0;
  color: #ededed;
  font-size: 23px;
  font-weight: 610;
  letter-spacing: -0.035em;
`

const Subtitle = styled.p`
  max-width: 440px;
  margin: -4px 0 0;
  color: #a1a1a1;
  font-size: 13px;
  line-height: 1.55;
`

const ChoiceList = styled.div`
  display: grid;
  gap: 10px;
`

const Spinner = styled(LoaderCircle)`
  animation: spin 800ms linear infinite;
`

const Choice = styled.button<{ recommended?: boolean; quiet?: boolean }>`
  width: 100%;
  min-height: 76px;
  display: grid;
  grid-template-columns: 38px minmax(0, 1fr) 18px;
  align-items: center;
  gap: 13px;
  padding: 13px 15px;
  border: 1px solid
    ${({ recommended, quiet }) =>
      recommended ? '#145bb5' : quiet ? '#181818' : '#303030'};
  border-radius: 13px;
  color: ${({ quiet }) => (quiet ? '#777' : '#ededed')};
  background: ${({ recommended }) =>
    recommended ? 'rgb(0 110 254 / 12%)' : '#0d0d0d'};
  text-align: left;
  transition:
    border-color 140ms ease,
    background 140ms ease,
    transform 140ms ease;

  &:hover {
    border-color: ${({ recommended, quiet }) =>
      recommended ? '#2580f5' : quiet ? '#303030' : '#4a4a4a'};
    background: ${({ recommended }) =>
      recommended ? 'rgb(0 110 254 / 18%)' : '#131313'};
  }

  &:active {
    transform: scale(0.997);
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const ChoiceIcon = styled.span`
  width: 36px;
  height: 36px;
  display: grid;
  place-items: center;
  border: 1px solid #2c2c2c;
  border-radius: 10px;
  background: #111;
`

const ChoiceCopy = styled.span`
  display: grid;
  gap: 4px;

  strong {
    font-size: 13px;
    font-weight: 590;
  }

  small {
    color: #888;
    font-size: 11px;
    line-height: 1.4;
  }
`

const Badge = styled.span`
  display: inline-flex;
  width: fit-content;
  margin-left: 7px;
  padding: 2px 6px;
  border-radius: 999px;
  color: #73adff;
  background: rgb(0 110 254 / 20%);
  font-size: 9px;
  font-weight: 650;
  letter-spacing: 0.04em;
  text-transform: uppercase;
`

const Form = styled.form`
  display: grid;
  gap: 14px;
`

const FieldGrid = styled.div`
  display: grid;
  grid-template-columns: minmax(0, 1fr) 122px;
  gap: 11px;
`

const CredentialGrid = styled.div`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 11px;
`

const Field = styled.label`
  display: grid;
  gap: 7px;
  color: #a1a1a1;
  font-size: 12px;
  font-weight: 540;
`

const Input = styled.input`
  width: 100%;
  height: 44px;
  padding: 0 13px;
  border: 1px solid #303030;
  border-radius: 11px;
  outline: 0;
  color: #ededed;
  background: #050505;
  font: 13px "Geist Mono Variable", monospace;
  transition: border-color 140ms ease;

  &:focus {
    border-color: #006efe;
  }

  &::placeholder {
    color: #555;
  }

  &:disabled {
    opacity: 0.62;
  }
`

const Select = styled.select`
  width: 100%;
  height: 44px;
  padding: 0 12px;
  border: 1px solid #303030;
  border-radius: 11px;
  outline: 0;
  color: #ededed;
  background: #050505;
  font-size: 13px;

  &:focus {
    border-color: #006efe;
  }
`

const Footnote = styled.p`
  margin: 0;
  color: #6f6f6f;
  font-size: 11px;
  line-height: 1.5;
`

const SavedCredentials = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 11px;
  border: 1px solid #242424;
  border-radius: 9px;
  color: #858585;
  background: #0c0c0c;
  font-size: 11px;

  button {
    border: 0;
    color: #8dbbff;
    background: transparent;
    font-size: 11px;
  }
`

const ErrorText = styled.div`
  padding: 11px 13px;
  border: 1px solid rgb(241 51 66 / 42%);
  border-radius: 10px;
  color: #f16772;
  font-size: 12px;
  line-height: 1.45;
`

const PrimaryButton = styled.button`
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  border: 1px solid #006efe;
  border-radius: 11px;
  color: white;
  background: #006efe;
  font-size: 13px;
  font-weight: 590;
  transition:
    filter 140ms ease,
    transform 140ms ease;

  &:not(:disabled):hover {
    filter: brightness(1.08);
  }

  &:not(:disabled):active {
    transform: scale(0.995);
  }

  &:disabled {
    cursor: default;
    opacity: 0.58;
  }

  svg[data-spinning='true'] {
    animation: spin 800ms linear infinite;
  }
`

const Warning = styled.div`
  display: grid;
  gap: 16px;
  justify-items: center;
  padding: 5px 0 0;
  text-align: center;

  p {
    margin: 0;
    color: #a1a1a1;
    font-size: 13px;
    line-height: 1.55;
  }
`

const WarningIcon = styled.span`
  width: 56px;
  height: 56px;
  display: grid;
  place-items: center;
  border: 1px solid rgb(230 157 27 / 45%);
  border-radius: 50%;
  color: #e6a32a;
  background: rgb(230 157 27 / 9%);
`

const QuietButton = styled.button`
  border: 0;
  color: #777;
  background: transparent;
  font-size: 11px;

  &:hover {
    color: #aaa;
  }
`

const Success = styled.div`
  min-height: 238px;
  display: grid;
  align-content: center;
  justify-items: center;
  gap: 13px;
  text-align: center;
  animation: detail-in 180ms ease;
`

const SuccessIcon = styled.span`
  width: 62px;
  height: 62px;
  display: grid;
  place-items: center;
  border: 1px solid rgb(0 173 58 / 52%);
  border-radius: 50%;
  color: #00d249;
  background: rgb(0 173 58 / 10%);
  box-shadow: 0 0 30px rgb(0 173 58 / 12%);
`

const SuccessTitle = styled.strong`
  color: #ededed;
  font-size: 20px;
  font-weight: 610;
  letter-spacing: -0.025em;
`

const SuccessMeta = styled.span`
  color: #a1a1a1;
  font: 12px "Geist Mono Variable", monospace;
`

type Screen = 'choices' | 'proxy' | 'direct-warning'

const PROTOCOL_LABELS: Record<ARXProxyProtocol, string> = {
  http: 'HTTP CONNECT',
  https: 'HTTPS CONNECT',
  socks4a: 'SOCKS4a',
  socks5: 'SOCKS5'
}

function errorMessage(error: unknown): string {
  return stripIpcErrorPrefix(error, 'Connection setup failed')
}

function successLabel(mode: ARXConnectionMode): string {
  if (mode === 'proxy') return 'Proxy verified'
  if (mode === 'vpn') return 'VPN mode selected'
  return 'Direct connection selected'
}

interface ProxySetupProps {
  status: ARXProxyStatus
  required: boolean
  onComplete: (status: ARXProxyStatus) => void
  onClose: () => void
}

export function ProxySetup({
  status,
  required,
  onComplete,
  onClose
}: ProxySetupProps): React.JSX.Element {
  const [screen, setScreen] = useState<Screen>(
    required ? 'choices' : status.mode === 'proxy' ? 'proxy' : 'choices'
  )
  const [protocol, setProtocol] = useState<ARXProxyProtocol>(
    status.proxy?.protocol ?? 'socks5'
  )
  const [host, setHost] = useState(status.proxy?.host ?? '')
  const [port, setPort] = useState(status.proxy ? String(status.proxy.port) : '')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [reuseSavedCredentials, setReuseSavedCredentials] = useState(
    status.proxy?.hasAuthentication === true
  )
  const [working, setWorking] = useState(false)
  const [success, setSuccess] = useState<ARXProxyStatus | null>(null)
  const [error, setError] = useState<string | null>(status.error ?? null)
  const mountedRef = useRef(true)
  const finishTimerRef = useRef<number | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (finishTimerRef.current !== null) {
        window.clearTimeout(finishTimerRef.current)
        finishTimerRef.current = null
      }
    }
  }, [])

  const sameSavedProxy =
    status.proxy?.protocol === protocol &&
    status.proxy.host.toLowerCase() === host.trim().toLowerCase() &&
    status.proxy.port === Number(port)
  const valid = useMemo(() => {
    const numericPort = Number(port)
    return (
      host.trim().length > 0 &&
      Number.isInteger(numericPort) &&
      numericPort >= 1 &&
      numericPort <= 65_535 &&
      (protocol !== 'socks4a' || password.length === 0)
    )
  }, [host, password, port, protocol])

  useEffect(() => {
    if (required) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !working && !success) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, required, success, working])

  const finish = useCallback(
    (nextStatus: ARXProxyStatus): void => {
      if (!mountedRef.current) return
      setSuccess(nextStatus)
      if (finishTimerRef.current !== null) {
        window.clearTimeout(finishTimerRef.current)
      }
      finishTimerRef.current = window.setTimeout(() => {
        finishTimerRef.current = null
        if (!mountedRef.current) return
        onComplete(nextStatus)
        onClose()
      }, 700)
    },
    [onClose, onComplete]
  )

  const configureProxy = useCallback(async (): Promise<void> => {
    if (!valid || working) return
    setWorking(true)
    setError(null)
    try {
      const shouldReuseSavedCredentials =
        reuseSavedCredentials &&
        sameSavedProxy &&
        status.proxy?.hasAuthentication === true &&
        username.length === 0 &&
        password.length === 0
      const result = await window.arxProxy.configureAndCheck({
        protocol,
        host: host.trim(),
        port: Number(port),
        ...(shouldReuseSavedCredentials
          ? { reuseSavedCredentials: true }
          : username.length > 0
            ? { username, password }
            : {})
      })
      finish(result.status)
    } catch (nextError) {
      if (mountedRef.current) {
        setError(errorMessage(nextError))
        setWorking(false)
      }
    }
  }, [
    finish,
    host,
    password,
    port,
    protocol,
    reuseSavedCredentials,
    sameSavedProxy,
    status.proxy?.hasAuthentication,
    username,
    valid,
    working
  ])

  const selectSystemNetwork = useCallback(
    async (mode: ARXSystemNetworkMode): Promise<void> => {
      if (working) return
      setWorking(true)
      setError(null)
      try {
        const result = await window.arxProxy.useSystemNetwork(mode)
        finish(result.status)
      } catch (nextError) {
        if (mountedRef.current) {
          setError(errorMessage(nextError))
          setWorking(false)
        }
      }
    },
    [finish, working]
  )

  const canGoBack = !success && screen !== 'choices' && !working

  return (
    <Backdrop>
      <Panel
        role="dialog"
        aria-modal="true"
        aria-labelledby="connection-privacy-title"
      >
        {canGoBack && (
          <BackButton
            type="button"
            aria-label="Back to connection choices"
            onClick={() => {
              setError(null)
              setScreen('choices')
            }}
          >
            <ArrowLeft size={17} strokeWidth={1.7} />
          </BackButton>
        )}
        {!required && !success && (
          <CloseButton
            type="button"
            aria-label="Close settings"
            title="Close"
            disabled={working}
            onClick={onClose}
          >
            <X size={17} strokeWidth={1.7} />
          </CloseButton>
        )}

        {success ? (
          <Success aria-live="polite">
            <SuccessIcon>
              <Check size={28} strokeWidth={2} />
            </SuccessIcon>
            <SuccessTitle>{successLabel(success.mode)}</SuccessTitle>
            <SuccessMeta>
              {success.exitIp ? `Exit IP ${success.exitIp}` : 'Ready'}
            </SuccessMeta>
          </Success>
        ) : screen === 'choices' ? (
          <>
            <Header>
              <HeaderIcon>
                {status.ready ? (
                  <ShieldCheck size={23} strokeWidth={1.7} />
                ) : (
                  <Shield size={23} strokeWidth={1.7} />
                )}
              </HeaderIcon>
              <Title id="connection-privacy-title">Connection privacy</Title>
              <Subtitle>
                A proxy hides your home IP from RPCs, swap providers, and other
                services ARX contacts. Choose how ARX should connect.
              </Subtitle>
            </Header>
            <ChoiceList>
              <Choice
                type="button"
                recommended
                onClick={() => {
                  setError(null)
                  setScreen('proxy')
                }}
              >
                <ChoiceIcon>
                  <LockKeyhole size={18} strokeWidth={1.7} />
                </ChoiceIcon>
                <ChoiceCopy>
                  <strong>
                    Configure proxy <Badge>Recommended</Badge>
                  </strong>
                  <small>
                    HTTP, HTTPS, SOCKS4a, or SOCKS5; checked before use.
                  </small>
                </ChoiceCopy>
                <ChevronRight size={17} strokeWidth={1.6} />
              </Choice>
              <Choice
                type="button"
                disabled={working}
                onClick={() => void selectSystemNetwork('vpn')}
              >
                <ChoiceIcon>
                  <Wifi size={18} strokeWidth={1.7} />
                </ChoiceIcon>
                <ChoiceCopy>
                  <strong>I’m using a VPN</strong>
                  <small>
                    Use the current Windows network route. ARX cannot verify
                    whether the VPN is active.
                  </small>
                </ChoiceCopy>
                {working ? (
                  <Spinner size={17} />
                ) : (
                  <ChevronRight size={17} strokeWidth={1.6} />
                )}
              </Choice>
              <Choice
                type="button"
                quiet
                onClick={() => {
                  setError(null)
                  setScreen('direct-warning')
                }}
              >
                <ChoiceIcon>
                  <Globe2 size={18} strokeWidth={1.7} />
                </ChoiceIcon>
                <ChoiceCopy>
                  <strong>Continue without proxy or VPN</strong>
                  <small>Your home IP will be visible to connected services.</small>
                </ChoiceCopy>
                <ChevronRight size={17} strokeWidth={1.6} />
              </Choice>
            </ChoiceList>
            {error && <ErrorText role="alert">{error}</ErrorText>}
          </>
        ) : screen === 'direct-warning' ? (
          <>
            <Header>
              <Title id="connection-privacy-title">Connect directly</Title>
              <Subtitle>
                This choice reduces connection privacy and can be changed later
                in Settings.
              </Subtitle>
            </Header>
            <Warning>
              <WarningIcon>
                <TriangleAlert size={24} strokeWidth={1.7} />
              </WarningIcon>
              <p>
                RPCs, swap providers, and other services ARX contacts can see
                your home IP. Your wallet keys still remain local.
              </p>
              {error && <ErrorText role="alert">{error}</ErrorText>}
              <PrimaryButton
                type="button"
                disabled={working}
                onClick={() => void selectSystemNetwork('direct')}
              >
                {working ? (
                  <>
                    <LoaderCircle
                      size={16}
                      strokeWidth={1.8}
                      data-spinning="true"
                    />
                    Saving…
                  </>
                ) : (
                  'Continue directly'
                )}
              </PrimaryButton>
              <QuietButton
                type="button"
                disabled={working}
                onClick={() => setScreen('choices')}
              >
                Choose a more private option
              </QuietButton>
            </Warning>
          </>
        ) : (
          <>
            <Header>
              <HeaderIcon>
                <ShieldCheck size={23} strokeWidth={1.7} />
              </HeaderIcon>
              <Title id="connection-privacy-title">Configure proxy</Title>
              <Subtitle>
                ARX checks the proxy before saving it. If it later fails, proxy
                mode never falls back to your direct connection.
              </Subtitle>
            </Header>
            <Form
              onSubmit={(event) => {
                event.preventDefault()
                void configureProxy()
              }}
            >
              <Field>
                Protocol
                <Select
                  value={protocol}
                  disabled={working}
                  onChange={(event) => {
                    setProtocol(event.target.value as ARXProxyProtocol)
                    setReuseSavedCredentials(false)
                    if (event.target.value === 'socks4a') setPassword('')
                  }}
                >
                  {Object.entries(PROTOCOL_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
              </Field>
              <FieldGrid>
                <Field>
                  Hostname or IP
                  <Input
                    autoFocus
                    value={host}
                    disabled={working}
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    placeholder="proxy.example.com"
                    onChange={(event) => {
                      setHost(event.target.value)
                      setReuseSavedCredentials(false)
                    }}
                  />
                </Field>
                <Field>
                  Port
                  <Input
                    value={port}
                    disabled={working}
                    inputMode="numeric"
                    placeholder="1080"
                    onChange={(event) => {
                      setPort(
                        event.target.value.replace(/\D/gu, '').slice(0, 5)
                      )
                      setReuseSavedCredentials(false)
                    }}
                  />
                </Field>
              </FieldGrid>
              <CredentialGrid>
                <Field>
                  Username <span>(optional)</span>
                  <Input
                    value={username}
                    disabled={working}
                    autoComplete="off"
                    placeholder={
                      sameSavedProxy && status.proxy?.hasAuthentication
                        ? 'Saved credential'
                        : ''
                    }
                    onChange={(event) => {
                      setUsername(event.target.value)
                      setReuseSavedCredentials(false)
                    }}
                  />
                </Field>
                <Field>
                  Password <span>(optional)</span>
                  <Input
                    type="password"
                    value={password}
                    disabled={working || protocol === 'socks4a'}
                    autoComplete="new-password"
                    placeholder={
                      protocol === 'socks4a'
                        ? 'Not supported'
                        : sameSavedProxy && status.proxy?.hasAuthentication
                          ? 'Saved credential'
                          : ''
                    }
                    onChange={(event) => {
                      setPassword(event.target.value)
                      setReuseSavedCredentials(false)
                    }}
                  />
                </Field>
              </CredentialGrid>
              {sameSavedProxy && status.proxy?.hasAuthentication && (
                <SavedCredentials>
                  <span>
                    {reuseSavedCredentials
                      ? 'Saved Windows-protected credentials will be reused.'
                      : 'Saved credentials will be removed when this proxy is saved.'}
                  </span>
                  <button
                    type="button"
                    disabled={working}
                    onClick={() => setReuseSavedCredentials((value) => !value)}
                  >
                    {reuseSavedCredentials ? 'Remove' : 'Keep'}
                  </button>
                </SavedCredentials>
              )}
              <Footnote>
                Proxy credentials are protected with Windows DPAPI. SOCKS4a
                supports a user ID but no password. HTTPS proxy certificates
                must validate normally; insecure TLS is not accepted.
              </Footnote>
              {error && <ErrorText role="alert">{error}</ErrorText>}
              <PrimaryButton type="submit" disabled={!valid || working}>
                {working ? (
                  <>
                    <LoaderCircle
                      size={16}
                      strokeWidth={1.8}
                      data-spinning="true"
                    />
                    Checking…
                  </>
                ) : (
                  <>
                    <ShieldCheck size={16} strokeWidth={1.8} />
                    Check and use proxy
                  </>
                )}
              </PrimaryButton>
            </Form>
          </>
        )}
      </Panel>
    </Backdrop>
  )
}
