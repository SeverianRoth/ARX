import { styled } from '@linaria/react'
import {
  ChevronRight,
  CircleHelp,
  LoaderCircle,
  ShieldCheck,
  WalletCards
} from 'lucide-react'
import { useState } from 'react'

import type { WalletExperienceMode } from '../../../shared/wallet'

const Backdrop = styled.div`
  position: fixed;
  inset: 0;
  z-index: 210;
  display: grid;
  place-items: center;
  padding: 32px;
  background: #000;
  -webkit-app-region: no-drag;
  animation: backdrop-in 150ms ease;
`

const Panel = styled.section`
  width: min(590px, 100%);
  padding: 34px;
  border: 1px solid #1f1f1f;
  border-radius: 22px;
  background: #090909;
  box-shadow: 0 30px 100px rgb(0 0 0 / 75%);
  animation: modal-in 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const Header = styled.div`
  display: grid;
  justify-items: center;
  gap: 13px;
  margin-bottom: 25px;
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
  max-width: 475px;
  margin: -4px 0 0;
  color: #a1a1a1;
  font-size: 13px;
  line-height: 1.55;
`

const Options = styled.div`
  display: grid;
  gap: 11px;
`

const OptionCard = styled.div<{ primary?: boolean }>`
  overflow: hidden;
  border: 1px solid ${({ primary }) => (primary ? '#145bb5' : '#303030')};
  border-radius: 14px;
  background: ${({ primary }) =>
    primary ? 'rgb(0 110 254 / 10%)' : '#0d0d0d'};
  transition: border-color 140ms ease;

  &:hover {
    border-color: ${({ primary }) => (primary ? '#2580f5' : '#4a4a4a')};
  }
`

const ChoiceButton = styled.button`
  width: 100%;
  min-height: 83px;
  display: grid;
  grid-template-columns: 40px minmax(0, 1fr) 18px;
  align-items: center;
  gap: 13px;
  padding: 14px 15px 11px;
  border: 0;
  color: #ededed;
  background: transparent;
  text-align: left;

  &:disabled {
    cursor: default;
    opacity: 0.62;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: -2px;
  }
`

const ChoiceIcon = styled.span`
  width: 38px;
  height: 38px;
  display: grid;
  place-items: center;
  border: 1px solid #2c2c2c;
  border-radius: 11px;
  background: #111;
`

const ChoiceCopy = styled.span`
  display: grid;
  gap: 5px;

  strong {
    font-size: 14px;
    font-weight: 610;
  }

  small {
    color: #8b8b8b;
    font-size: 11px;
    line-height: 1.45;
  }
`

const InfoToggle = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0 14px 12px 67px;
  padding: 2px 0;
  border: 0;
  color: #777;
  background: transparent;
  font-size: 11px;
  text-align: left;

  &:hover,
  &[aria-expanded='true'] {
    color: #b3b3b3;
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 3px;
  }
`

const Explanation = styled.div`
  margin: -1px 14px 14px 67px;
  padding: 10px 12px;
  border: 1px solid #242424;
  border-radius: 10px;
  color: #969696;
  background: rgb(0 0 0 / 24%);
  font-size: 11px;
  line-height: 1.55;
  animation: detail-in 150ms ease;
`

const ErrorText = styled.div`
  margin-top: 13px;
  padding: 11px 13px;
  border: 1px solid rgb(241 51 66 / 42%);
  border-radius: 10px;
  color: #f16772;
  font-size: 12px;
  line-height: 1.45;
`

const Spinner = styled(LoaderCircle)`
  animation: spin 800ms linear infinite;
`

interface WalletExperienceSetupProps {
  onSelect: (mode: WalletExperienceMode) => Promise<void>
}

function cleanError(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(
        /^Error invoking remote method '[^']+': Error: /u,
        ''
      )
    : 'Unable to configure the ARX experience'
}

export function WalletExperienceSetup({
  onSelect
}: WalletExperienceSetupProps): React.JSX.Element {
  const [expanded, setExpanded] = useState<WalletExperienceMode | null>(null)
  const [pending, setPending] = useState<WalletExperienceMode | null>(null)
  const [error, setError] = useState<string | null>(null)

  const choose = async (mode: WalletExperienceMode): Promise<void> => {
    if (pending) return
    setPending(mode)
    setError(null)
    try {
      await onSelect(mode)
    } catch (nextError) {
      setError(cleanError(nextError))
      setPending(null)
    }
  }

  const toggle = (mode: WalletExperienceMode): void => {
    setExpanded((current) => (current === mode ? null : mode))
  }

  return (
    <Backdrop role="dialog" aria-modal="true" aria-labelledby="experience-title">
      <Panel>
        <Header>
          <HeaderIcon aria-hidden="true">
            <WalletCards size={25} strokeWidth={1.65} />
          </HeaderIcon>
          <Title id="experience-title">Choose your ARX experience</Title>
          <Subtitle>
            Start with a minimal everyday wallet or enable ARX&apos;s private
            wallet features from the beginning. Assets can always be shown or
            hidden later.
          </Subtitle>
        </Header>

        <Options>
          <OptionCard primary>
            <ChoiceButton
              type="button"
              disabled={pending !== null}
              onClick={() => void choose('simple')}
            >
              <ChoiceIcon aria-hidden="true">
                <WalletCards size={19} strokeWidth={1.75} />
              </ChoiceIcon>
              <ChoiceCopy>
                <strong>Simple</strong>
                <small>Six essential assets, swaps, and no private-wallet setup.</small>
              </ChoiceCopy>
              {pending === 'simple' ? (
                <Spinner size={17} strokeWidth={1.8} aria-label="Configuring" />
              ) : (
                <ChevronRight size={17} strokeWidth={1.8} aria-hidden="true" />
              )}
            </ChoiceButton>
            <InfoToggle
              type="button"
              aria-expanded={expanded === 'simple'}
              onClick={() => toggle('simple')}
            >
              <CircleHelp size={14} strokeWidth={1.8} aria-hidden="true" />
              What does Simple include?
            </InfoToggle>
            {expanded === 'simple' && (
              <Explanation>
                Creates only your standard Main wallet. Anonymous and 0zk
                wallets are not created. ARX initially shows Bitcoin, Ethereum,
                Tether, USD Coin, Solana, and BNB. You can create Anonymous and
                0zk wallets later in Settings.
              </Explanation>
            )}
          </OptionCard>

          <OptionCard>
            <ChoiceButton
              type="button"
              disabled={pending !== null}
              onClick={() => void choose('privacy')}
            >
              <ChoiceIcon aria-hidden="true">
                <ShieldCheck size={19} strokeWidth={1.75} />
              </ChoiceIcon>
              <ChoiceCopy>
                <strong>Privacy focused</strong>
                <small>Private wallets and privacy assets ready from the start.</small>
              </ChoiceCopy>
              {pending === 'privacy' ? (
                <Spinner size={17} strokeWidth={1.8} aria-label="Configuring" />
              ) : (
                <ChevronRight size={17} strokeWidth={1.8} aria-hidden="true" />
              )}
            </ChoiceButton>
            <InfoToggle
              type="button"
              aria-expanded={expanded === 'privacy'}
              onClick={() => toggle('privacy')}
            >
              <CircleHelp size={14} strokeWidth={1.8} aria-hidden="true" />
              What does Privacy focused include?
            </InfoToggle>
            {expanded === 'privacy' && (
              <Explanation>
                Creates the Anonymous public wallet and its permanent 0zk
                identity now. It adds 0zk USDT, 0zk ETH, DAI, Monero, and both
                shielded and unshielded Zcash to the Simple asset set. Connection
                privacy setup comes next. The Anonymous wallet can be hidden or
                changed later without replacing its 0zk identity.
              </Explanation>
            )}
          </OptionCard>
        </Options>

        {error && <ErrorText role="alert">{error}</ErrorText>}
      </Panel>
    </Backdrop>
  )
}
