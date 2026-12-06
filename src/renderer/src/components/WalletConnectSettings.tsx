import { styled } from '@linaria/react'
import {
  AlertTriangle,
  Link2,
  LoaderCircle,
  Unplug,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type {
  WalletConnectPendingRequest,
  WalletConnectProposal,
  WalletConnectState
} from '../../../shared/walletConnect'
import { stripIpcErrorPrefix } from '../features/ipcError'

const Backdrop = styled.div`
  position: fixed;
  inset: 0;
  z-index: 210;
  display: grid;
  place-items: center;
  padding: 28px;
  background: rgb(0 0 0 / 88%);
  backdrop-filter: blur(14px);
  -webkit-app-region: no-drag;
`

const Modal = styled.section`
  width: min(940px, 100%);
  max-height: calc(100vh - 56px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid #202020;
  border-radius: 20px;
  background: #000;
  box-shadow: 0 36px 120px rgb(0 0 0 / 90%);
  animation: modal-in 180ms ease-out;
`

const Header = styled.header`
  display: flex;
  align-items: center;
  gap: 13px;
  padding: 22px 24px;
  border-bottom: 1px solid #191919;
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
    font-size: 19px;
    font-weight: 620;
    letter-spacing: -0.025em;
  }

  p {
    margin: 0;
    color: #7e7e7e;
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

  &:not(:disabled):hover {
    color: #ededed;
    background: #181818;
  }

  &:disabled {
    opacity: 0.4;
  }
`

const Scroll = styled.div`
  min-height: 0;
  display: grid;
  gap: 19px;
  overflow-y: auto;
  padding: 22px 24px 26px;
`

const StatusBar = styled.div`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
`

const StatusCell = styled.div`
  min-width: 0;
  display: grid;
  gap: 5px;
  padding: 11px 12px;
  border: 1px solid #191919;
  border-radius: 11px;
  background: #050505;

  span {
    color: #666;
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.07em;
    text-transform: uppercase;
  }

  strong {
    overflow: hidden;
    color: #ededed;
    font: 12px "Geist Mono Variable", monospace;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &[data-ok='true'] strong {
    color: #52d879;
  }
`

const Section = styled.section`
  display: grid;
  gap: 10px;
`

const SectionHeader = styled.div`
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;

  h3 {
    margin: 0;
    color: #ededed;
    font-size: 13px;
    font-weight: 620;
  }

  span {
    color: #666;
    font-size: 11px;
  }
`

const PairForm = styled.form`
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 9px;
`

const Input = styled.input`
  min-width: 0;
  height: 44px;
  padding: 0 13px;
  border: 1px solid #303030;
  border-radius: 11px;
  outline: 0;
  color: #ededed;
  background: #000;
  font: 12px "Geist Mono Variable", monospace;

  &:focus {
    border-color: #006efe;
  }

  &::placeholder {
    color: #555;
  }
`

const Card = styled.article`
  display: grid;
  gap: 12px;
  padding: 15px;
  border: 1px solid #222;
  border-radius: 13px;
  background: #050505;
`

const CardHeader = styled.div`
  display: flex;
  align-items: flex-start;
  gap: 10px;
`

const Monogram = styled.span`
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  border: 1px solid #303030;
  border-radius: 10px;
  color: #ededed;
  background: #0c0c0c;
  font-size: 12px;
  font-weight: 650;
  text-transform: uppercase;
`

const CardTitle = styled.div`
  min-width: 0;
  display: grid;
  gap: 3px;

  strong {
    overflow: hidden;
    color: #ededed;
    font-size: 13px;
    font-weight: 610;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  span {
    overflow: hidden;
    color: #777;
    font: 11px "Geist Mono Variable", monospace;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
`

const Badge = styled.span`
  flex: 0 0 auto;
  margin-left: auto;
  padding: 5px 7px;
  border: 1px solid #303030;
  border-radius: 7px;
  color: #a1a1a1;
  font-size: 10px;
  font-weight: 650;
`

const MetaGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px 14px;

  div {
    min-width: 0;
    display: grid;
    gap: 3px;
  }

  span {
    color: #666;
    font-size: 10px;
    text-transform: uppercase;
  }

  strong {
    overflow-wrap: anywhere;
    white-space: pre-line;
    color: #c9c9c9;
    font: 11px/1.45 "Geist Mono Variable", monospace;
    font-weight: 500;
  }
`

const Details = styled.div`
  display: grid;
  gap: 6px;
  padding: 10px 11px;
  border: 1px solid #191919;
  border-radius: 9px;
  color: #a1a1a1;
  font-size: 11px;
  line-height: 1.5;

  strong {
    color: #ededed;
    font-weight: 590;
  }
`

const Code = styled.pre`
  max-height: 190px;
  overflow: auto;
  margin: 0;
  padding: 10px 11px;
  border: 1px solid #191919;
  border-radius: 9px;
  color: #bcbcbc;
  background: #000;
  font: 11px/1.5 "Geist Mono Variable", monospace;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
`

const Confirmation = styled.label`
  display: flex;
  align-items: flex-start;
  gap: 9px;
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

const Actions = styled.div`
  display: flex;
  justify-content: flex-end;
  gap: 8px;
`

const Button = styled.button`
  min-width: 104px;
  height: 38px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  padding: 0 13px;
  border: 1px solid #006efe;
  border-radius: 9px;
  color: #fff;
  background: #006efe;
  font-size: 12px;
  font-weight: 590;

  &[data-secondary='true'] {
    border-color: #303030;
    color: #bcbcbc;
    background: transparent;
  }

  &[data-danger='true'] {
    border-color: rgb(241 51 66 / 45%);
    color: #f16772;
    background: transparent;
  }

  &:not(:disabled):hover {
    filter: brightness(1.1);
  }

  &:disabled {
    cursor: default;
    opacity: 0.42;
  }

  svg[data-spinning='true'] {
    animation: spin 800ms linear infinite;
  }
`

const Notice = styled.div`
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 11px 12px;
  border: 1px solid #252525;
  border-radius: 10px;
  color: #8f8f8f;
  font-size: 11px;
  line-height: 1.5;

  svg {
    flex: 0 0 auto;
    margin-top: 1px;
  }

  &[data-error='true'] {
    border-color: rgb(241 51 66 / 42%);
    color: #f16772;
  }
`

const Empty = styled.div`
  padding: 16px;
  border: 1px dashed #252525;
  border-radius: 11px;
  color: #666;
  font-size: 11px;
  text-align: center;
`

function cleanRemoteError(error: unknown): string {
  return stripIpcErrorPrefix(error, 'WalletConnect action failed')
}

function shortAddress(value: string | undefined): string {
  if (!value) return 'Unavailable'
  return `${value.slice(0, 8)}…${value.slice(-6)}`
}

function monogram(name: string): string {
  return name.trim().slice(0, 2) || 'WC'
}

function requestTitle(request: WalletConnectPendingRequest): string {
  if (request.kind === 'transaction') return request.call.decodedAction
  if (request.kind === 'chain-transaction') return request.transaction.summary
  if (request.kind === 'personal-sign') return 'Sign personal message'
  if (request.kind === 'chain-message') return `Sign ${request.networkName} message`
  if (request.kind === 'typed-data') return `Sign ${request.typedData.primaryType}`
  return `Switch to ${request.target.networkName}`
}

function isTransactionRequest(
  request: WalletConnectPendingRequest
): request is Extract<
  WalletConnectPendingRequest,
  { kind: 'transaction' | 'chain-transaction' }
> {
  return request.kind === 'transaction' || request.kind === 'chain-transaction'
}

function accountSummary(
  accounts: WalletConnectProposal['accounts'],
  fallback: string
): string {
  if (!accounts?.length) return fallback
  return accounts
    .map((account) => `${account.networkName}: ${account.address}`)
    .join('\n')
}

function ProposalCard({
  proposal,
  busy,
  confirmed,
  onConfirmed,
  onApprove,
  onReject
}: {
  proposal: WalletConnectProposal
  busy: boolean
  confirmed: boolean
  onConfirmed: (value: boolean) => void
  onApprove: () => void
  onReject: () => void
}): React.JSX.Element {
  return (
    <Card>
      <CardHeader>
        <Monogram>{monogram(proposal.peer.name)}</Monogram>
        <CardTitle>
          <strong>{proposal.peer.name || 'Unknown dApp'}</strong>
          <span>{proposal.peer.originVerified ? proposal.peer.origin : `Claimed origin (unverified): ${proposal.peer.origin}`}</span>
        </CardTitle>
        <Badge>{proposal.profileLabel}</Badge>
      </CardHeader>
      <MetaGrid>
        <div><span>Accounts</span><strong>{accountSummary(proposal.accounts, proposal.account)}</strong></div>
        <div><span>Expires</span><strong>{new Date(proposal.expiresAt).toLocaleString()}</strong></div>
        <div><span>Chains</span><strong>{proposal.chains.join(', ') || 'None'}</strong></div>
        <div><span>Methods</span><strong>{proposal.methods.join(', ') || 'None'}</strong></div>
      </MetaGrid>
      {proposal.unsupportedReason && (
        <Notice data-error="true"><AlertTriangle size={15} />{proposal.unsupportedReason}</Notice>
      )}
      <Confirmation>
        <input
          type="checkbox"
          checked={confirmed}
          disabled={busy || !proposal.supported}
          onChange={(event) => onConfirmed(event.target.checked)}
        />
        Connect these public accounts
      </Confirmation>
      <Actions>
        <Button type="button" data-danger="true" disabled={busy} onClick={onReject}>Reject</Button>
        <Button type="button" disabled={busy || !proposal.supported || !confirmed} onClick={onApprove}>
          {busy && <LoaderCircle size={14} data-spinning="true" />}Connect
        </Button>
      </Actions>
    </Card>
  )
}

function RequestDetails({ request }: { request: WalletConnectPendingRequest }): React.JSX.Element {
  if (request.kind === 'transaction') {
    return (
      <>
        <MetaGrid>
          <div><span>Destination</span><strong>{request.call.to}</strong></div>
          <div><span>Raw native value</span><strong>{request.call.value}</strong></div>
          <div><span>Maximum network fee</span><strong>{request.preview ? `${request.preview.feeAmount} ${request.preview.feeSymbol}` : 'Preview unavailable'}</strong></div>
          <div><span>Calldata</span><strong>{request.call.dataBytes} bytes · {request.call.selector ?? 'none'}</strong></div>
          <div><span>Calldata SHA-256</span><strong>{request.call.dataHash}</strong></div>
          <div><span>ARX preview</span><strong>{request.preview?.id ?? 'Waiting for unlocked bound profile'}</strong></div>
        </MetaGrid>
        {request.call.decodedDetails.length > 0 && (
          <Details>
            {request.call.decodedDetails.map((detail, index) => <span key={`${index}:${detail}`}>{detail}</span>)}
          </Details>
        )}
        {request.preview?.warnings.map((warning, index) => (
          <Notice key={`${index}:${warning}`}><AlertTriangle size={14} />{warning}</Notice>
        ))}
      </>
    )
  }
  if (request.kind === 'personal-sign') {
    return (
      <>
        <MetaGrid>
          <div><span>Encoding</span><strong>{request.message.encoding}</strong></div>
          <div><span>Bytes</span><strong>{request.message.bytes}</strong></div>
          <div><span>Payload SHA-256</span><strong>{request.message.payloadHash}</strong></div>
        </MetaGrid>
        <Code>{request.message.display}</Code>
      </>
    )
  }
  if (request.kind === 'typed-data') {
    return (
      <>
        <MetaGrid>
          <div><span>Primary type</span><strong>{request.typedData.primaryType}</strong></div>
          <div><span>EIP-712 digest</span><strong>{request.typedData.payloadHash}</strong></div>
        </MetaGrid>
        <Details><strong>Domain</strong><Code>{request.typedData.domain}</Code></Details>
        <Details><strong>Types</strong><Code>{request.typedData.types}</Code></Details>
        <Details><strong>Message</strong><Code>{request.typedData.message}</Code></Details>
      </>
    )
  }
  if (request.kind === 'chain-transaction') {
    return (
      <>
        <MetaGrid>
          <div><span>Action</span><strong>{request.transaction.summary}</strong></div>
          <div><span>Maximum network fee</span><strong>{request.preview ? `${request.preview.feeAmount} ${request.preview.feeSymbol}` : 'Preview unavailable'}</strong></div>
          <div><span>Payload SHA-256</span><strong>{request.transaction.payloadHash}</strong></div>
          <div><span>ARX preview</span><strong>{request.preview?.id ?? 'Waiting for unlocked bound profile'}</strong></div>
        </MetaGrid>
        <Details>
          {request.transaction.details.map((detail, index) => <span key={`${index}:${detail}`}>{detail}</span>)}
        </Details>
        {request.preview?.warnings.map((warning, index) => (
          <Notice key={`${index}:${warning}`}><AlertTriangle size={14} />{warning}</Notice>
        ))}
      </>
    )
  }
  if (request.kind === 'chain-message') {
    return (
      <>
        <MetaGrid>
          <div><span>Encoding</span><strong>{request.message.encoding}</strong></div>
          <div><span>Bytes</span><strong>{request.message.bytes}</strong></div>
          <div><span>Payload SHA-256</span><strong>{request.message.payloadHash}</strong></div>
        </MetaGrid>
        <Code>{request.message.display}</Code>
      </>
    )
  }
  return (
    <MetaGrid>
      <div><span>Target chain</span><strong>{request.target.chainId}</strong></div>
      <div><span>Network</span><strong>{request.target.networkName}</strong></div>
    </MetaGrid>
  )
}

interface WalletConnectSettingsProps {
  onClose: () => void
  onTransactionFlowChange: (active: boolean) => void
}

export function WalletConnectSettings({
  onClose,
  onTransactionFlowChange
}: WalletConnectSettingsProps): React.JSX.Element {
  const [state, setState] = useState<WalletConnectState | null>(null)
  const [uri, setUri] = useState('')
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmed, setConfirmed] = useState<Set<string>>(new Set())
  const mountedRef = useRef(true)
  const refreshInFlightRef = useRef(false)
  const busyKeyRef = useRef<string | null>(null)
  busyKeyRef.current = busyKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async (): Promise<void> => {
    if (refreshInFlightRef.current) return
    refreshInFlightRef.current = true
    try {
      const next = await window.arxWalletConnect.getState()
      if (mountedRef.current) setState(next)
    } catch (nextError) {
      if (mountedRef.current) setError(cleanRemoteError(nextError))
    } finally {
      refreshInFlightRef.current = false
    }
  }, [])

  useEffect(() => {
    void refresh()
    const poll = (): void => {
      if (!busyKeyRef.current && !document.hidden) void refresh()
    }
    const timer = window.setInterval(poll, 1_000)
    const onVisibilityChange = (): void => poll()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [refresh])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busyKey) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busyKey, onClose])

  const setConfirmation = useCallback((key: string, value: boolean): void => {
    setConfirmed((current) => {
      const next = new Set(current)
      if (value) next.add(key)
      else next.delete(key)
      return next
    })
  }, [])

  const run = useCallback(
    async (
      key: string,
      action: () => Promise<WalletConnectState>
    ): Promise<boolean> => {
      if (busyKeyRef.current) return false
      busyKeyRef.current = key
      setBusyKey(key)
      setError(null)
      onTransactionFlowChange(true)
      try {
        const nextState = await action()
        if (mountedRef.current) {
          setState(nextState)
          setConfirmed((current) => {
            const next = new Set(current)
            next.delete(key)
            return next
          })
        }
        return true
      } catch (nextError) {
        if (mountedRef.current) setError(cleanRemoteError(nextError))
        return false
      } finally {
        onTransactionFlowChange(false)
        busyKeyRef.current = null
        if (mountedRef.current) setBusyKey(null)
      }
    },
    [onTransactionFlowChange]
  )

  const pair = useCallback(async (): Promise<void> => {
    const pairingUri = uri.trim()
    if (!pairingUri) return
    const ok = await run('pair', () => window.arxWalletConnect.pair(pairingUri))
    if (ok && mountedRef.current) setUri('')
  }, [run, uri])

  const runtimeLabel = useMemo(() => {
    if (!state) return 'Loading'
    if (state.runtime === 'ready') return state.relayConnected ? 'Relay connected' : 'Relay connecting'
    return state.runtime[0].toUpperCase() + state.runtime.slice(1)
  }, [state])

  return (
    <Backdrop>
      <Modal role="dialog" aria-modal="true" aria-labelledby="walletconnect-title">
        <Header>
          <HeaderIcon><Link2 size={20} strokeWidth={1.7} /></HeaderIcon>
          <HeaderCopy>
            <h2 id="walletconnect-title">WalletConnect</h2>
          </HeaderCopy>
          <CloseButton type="button" aria-label="Close WalletConnect settings" disabled={Boolean(busyKey)} onClick={onClose}>
            <X size={17} strokeWidth={1.7} />
          </CloseButton>
        </Header>
        <Scroll>
          <StatusBar>
            <StatusCell data-ok={state?.runtime === 'ready'}><span>Status</span><strong>{runtimeLabel}</strong></StatusCell>
            <StatusCell><span>Active profile</span><strong>{state?.activeProfileLabel ?? 'Loading'}</strong></StatusCell>
            <StatusCell><span>Public account</span><strong title={state?.activeAccount}>{shortAddress(state?.activeAccount)}</strong></StatusCell>
          </StatusBar>

          {(error || state?.error) && <Notice data-error="true"><AlertTriangle size={15} />{error ?? state?.error}</Notice>}

          <Section>
            <SectionHeader><h3>Pair a dApp</h3><span>Paste the WalletConnect URI from the dApp</span></SectionHeader>
            <PairForm onSubmit={(event) => { event.preventDefault(); void pair() }}>
              <Input value={uri} maxLength={4_096} spellCheck={false} autoComplete="off" placeholder="wc:…@2?relay-protocol=…" disabled={Boolean(busyKey) || state?.runtime !== 'ready'} onChange={(event) => setUri(event.target.value)} />
              <Button type="submit" disabled={Boolean(busyKey) || !uri.trim() || state?.runtime !== 'ready'}>
                {busyKey === 'pair' && <LoaderCircle size={14} data-spinning="true" />}Pair
              </Button>
            </PairForm>
          </Section>

          <Section>
            <SectionHeader><h3>Requests</h3><span>Newest first · explicit approval required</span></SectionHeader>
            {state?.requests.map((request) => {
              const transactionRequest = isTransactionRequest(request)
              const key = `request:${request.topic}:${request.id}:${transactionRequest ? request.preview?.id ?? 'no-preview' : request.kind}`
              return (
                <Card key={`${request.topic}:${request.id}`}>
                  <CardHeader>
                    <Monogram>{monogram(request.peer.name)}</Monogram>
                    <CardTitle><strong>{requestTitle(request)}</strong><span>{request.peer.name} · {request.peer.originVerified ? request.peer.origin : `Claimed origin (unverified): ${request.peer.origin}`}</span></CardTitle>
                    <Badge>{request.profileLabel} · {request.networkName}</Badge>
                  </CardHeader>
                  <RequestDetails request={request} />
                  {request.approvalBlockedReason && <Notice data-error="true"><AlertTriangle size={14} />{request.approvalBlockedReason}</Notice>}
                  <Confirmation>
                    <input type="checkbox" checked={confirmed.has(key)} disabled={Boolean(busyKey) || !request.approvalEnabled || (transactionRequest && !request.preview)} onChange={(event) => setConfirmation(key, event.target.checked)} />
                    Reviewed
                  </Confirmation>
                  <Actions>
                    <Button type="button" data-danger="true" disabled={Boolean(busyKey)} onClick={() => void run(key, () => window.arxWalletConnect.rejectRequest(request.id))}>Reject</Button>
                    <Button type="button" disabled={Boolean(busyKey) || !confirmed.has(key) || !request.approvalEnabled || (transactionRequest && !request.preview)} onClick={() => void run(key, () => window.arxWalletConnect.approveRequest(request.id, transactionRequest ? request.preview?.id : undefined))}>
                      {busyKey === key && <LoaderCircle size={14} data-spinning="true" />}Approve
                    </Button>
                  </Actions>
                </Card>
              )
            }) ?? null}
            {state && state.requests.length === 0 && <Empty>No pending signing or transaction requests.</Empty>}
          </Section>

          <Section>
            <SectionHeader><h3>Connection proposals</h3><span>Bound to the current profile when received</span></SectionHeader>
            {state?.proposals.map((proposal) => {
              const key = `proposal:${proposal.id}`
              return <ProposalCard key={proposal.id} proposal={proposal} busy={Boolean(busyKey)} confirmed={confirmed.has(key)} onConfirmed={(value) => setConfirmation(key, value)} onApprove={() => void run(key, () => window.arxWalletConnect.approveProposal(proposal.id))} onReject={() => void run(key, () => window.arxWalletConnect.rejectProposal(proposal.id))} />
            }) ?? null}
            {state && state.proposals.length === 0 && <Empty>No pending connection proposals.</Empty>}
          </Section>

          <Section>
            <SectionHeader><h3>Active sessions</h3><span>Sessions stay bound to their original public profile</span></SectionHeader>
            {state?.sessions.map((session) => (
              <Card key={session.topic}>
                <CardHeader>
                  <Monogram>{monogram(session.peer.name)}</Monogram>
                  <CardTitle><strong>{session.peer.name || 'Unknown dApp'}</strong><span>{session.peer.originVerified ? session.peer.origin : `Claimed origin (unverified): ${session.peer.origin}`}</span></CardTitle>
                  <Badge>{session.profileLabel}</Badge>
                </CardHeader>
                <MetaGrid>
                  <div><span>Accounts</span><strong>{accountSummary(session.accounts, session.account)}</strong></div>
                  <div><span>Expires</span><strong>{new Date(session.expiresAt).toLocaleString()}</strong></div>
                  <div><span>Chains</span><strong>{session.chains.join(', ')}</strong></div>
                  <div><span>Methods</span><strong>{session.methods.join(', ')}</strong></div>
                </MetaGrid>
                <Actions><Button type="button" data-secondary="true" disabled={Boolean(busyKey)} onClick={() => void run(`disconnect:${session.topic}`, () => window.arxWalletConnect.disconnectSession(session.topic))}><Unplug size={14} />Disconnect</Button></Actions>
              </Card>
            )) ?? null}
            {state && state.sessions.length === 0 && <Empty>No active WalletConnect sessions.</Empty>}
          </Section>

          {!state && <Empty><LoaderCircle size={16} data-spinning="true" /> Loading WalletConnect…</Empty>}
        </Scroll>
      </Modal>
    </Backdrop>
  )
}
