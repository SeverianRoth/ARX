import { styled } from '@linaria/react'
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Coins,
  LoaderCircle,
  Network,
  Plus,
  X
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import type {
  AddCustomAssetRequest,
  CustomAssetBuiltinNetworkId,
  CustomAssetDefinition,
  CustomEvmNetworkDefinition,
  CustomEvmNetworkId,
  CustomEvmNetworkInput,
  WalletAssetCatalog
} from '../../../shared/assets'
import type { EvmWalletNetworkId } from '../../../shared/wallet'
import { stripIpcErrorPrefix } from '../features/ipcError'
import type { AssetId, WalletAsset } from '../features/wallet/types'
import { AssetIcon } from './AssetIcon'

const Backdrop = styled.div`
  position: fixed;
  inset: 0;
  z-index: 220;
  display: grid;
  place-items: center;
  padding: 32px;
  background: #000;
  -webkit-app-region: no-drag;
  animation: backdrop-in 150ms ease;
`

const Panel = styled.section`
  position: relative;
  width: min(640px, 100%);
  max-height: min(780px, calc(100vh - 64px));
  display: flex;
  flex-direction: column;
  padding: 30px;
  border: 1px solid #191919;
  border-radius: 22px;
  background: #000;
  box-shadow: 0 30px 100px rgb(0 0 0 / 75%);
  animation: modal-in 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
`

const CloseButton = styled.button`
  position: absolute;
  top: 15px;
  right: 15px;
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

const Header = styled.header`
  display: grid;
  justify-items: center;
  gap: 11px;
  margin: 2px 44px 25px;
  text-align: center;
`

const HeaderIcon = styled.span`
  width: 50px;
  height: 50px;
  display: grid;
  place-items: center;
  border: 1px solid #303030;
  border-radius: 15px;
  color: #ededed;
  background: #000;
`

const Title = styled.h1`
  margin: 0;
  color: #ededed;
  font-size: 23px;
  font-weight: 610;
  letter-spacing: -0.035em;
`

const Subtitle = styled.p`
  max-width: 480px;
  margin: -3px 0 0;
  color: #a1a1a1;
  font-size: 13px;
  line-height: 1.5;
`

const ScrollArea = styled.div`
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 1px 3px 3px;
`

const ChainGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 9px;
`

const ChainButton = styled.button`
  min-height: 62px;
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr) 18px;
  align-items: center;
  gap: 11px;
  padding: 10px 12px;
  border: 1px solid #191919;
  border-radius: 12px;
  color: #a1a1a1;
  background: #000;
  text-align: left;
  transition:
    border-color 140ms ease,
    color 140ms ease,
    transform 140ms ease;

  &:hover {
    color: #ededed;
    border-color: #414141;
  }

  &:active {
    transform: scale(0.994);
  }

  &:focus-visible {
    outline: 2px solid #006efe;
    outline-offset: 2px;
  }
`

const AddChainMark = styled.span`
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border: 1px solid #303030;
  border-radius: 10px;
  color: var(--chain-accent, #ededed);
  font-size: 12px;
  font-weight: 680;
`

const ChainCopy = styled.span`
  min-width: 0;
  display: grid;
  gap: 3px;
`

const ChainName = styled.strong`
  overflow: hidden;
  color: inherit;
  font-size: 13px;
  font-weight: 570;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const ChainMeta = styled.span`
  overflow: hidden;
  color: var(--text-secondary);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const CustomNetworkButton = styled(ChainButton)`
  width: 100%;
  margin-top: 9px;
  border-color: #303030;
`

const Form = styled.form`
  display: grid;
  gap: 16px;
`

const FormHeader = styled.div`
  display: flex;
  align-items: center;
  gap: 11px;
  padding-bottom: 15px;
  border-bottom: 1px solid #191919;
`

const BackButton = styled.button`
  width: 36px;
  height: 36px;
  display: grid;
  place-items: center;
  border: 1px solid #303030;
  border-radius: 10px;
  color: #a1a1a1;
  background: #000;

  &:hover {
    color: #ededed;
    border-color: #414141;
  }
`

const FormContext = styled.div`
  min-width: 0;
  display: grid;
  gap: 3px;

  strong {
    color: #ededed;
    font-size: 14px;
    font-weight: 580;
  }

  span {
    color: #a1a1a1;
    font-size: 11px;
  }
`

const FieldGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
`

const Field = styled.label`
  display: grid;
  gap: 8px;
  color: #a1a1a1;
  font-size: 12px;
  font-weight: 540;

  &[data-wide='true'] {
    grid-column: 1 / -1;
  }
`

const Input = styled.input`
  width: 100%;
  height: 44px;
  padding: 0 13px;
  border: 1px solid #303030;
  border-radius: 11px;
  outline: 0;
  color: #ededed;
  background: #000;
  font: 13px "Geist Mono Variable", monospace;
  transition: border-color 140ms ease;

  &:focus {
    border-color: #006efe;
  }

  &::placeholder {
    color: #5d5d5d;
  }
`

const Select = styled.select`
  width: 100%;
  height: 44px;
  padding: 0 13px;
  border: 1px solid #303030;
  border-radius: 11px;
  outline: 0;
  color: #ededed;
  background: #000;
  font-size: 13px;

  &:focus {
    border-color: #006efe;
  }
`

const Note = styled.p`
  margin: -3px 0 0;
  color: var(--text-secondary);
  font-size: 11px;
  line-height: 1.5;
`

const ErrorBox = styled.div`
  padding: 11px 13px;
  border: 1px solid rgb(241 51 66 / 42%);
  border-radius: 10px;
  color: #f16772;
  font-size: 12px;
  line-height: 1.45;
`

const SubmitButton = styled.button`
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  border: 1px solid #303030;
  border-radius: 11px;
  color: #ededed;
  background: #000;
  font-size: 13px;
  font-weight: 590;
  transition:
    border-color 140ms ease,
    transform 140ms ease;

  &:not(:disabled):hover {
    border-color: #ededed;
  }

  &:not(:disabled):active {
    transform: scale(0.995);
  }

  &:disabled {
    cursor: default;
    opacity: 0.48;
  }

  svg[data-spinning='true'] {
    animation: spin 800ms linear infinite;
  }
`

const Success = styled.div`
  min-height: 270px;
  display: grid;
  align-content: center;
  justify-items: center;
  gap: 13px;
  text-align: center;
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
`

type ChainFamily = 'evm' | 'solana' | 'tron' | 'ton' | 'sui' | 'aptos' | 'stellar' | 'xrp'

interface ChainChoice {
  id: string
  family: ChainFamily
  networkId: CustomAssetBuiltinNetworkId | CustomEvmNetworkId
  name: string
  environment: string
  nativeAssetId: AssetId
  nativeSymbol: string
  accent: string
  logoDataUrl?: string
  customNetwork?: CustomEvmNetworkDefinition
}

const CHAINS: readonly ChainChoice[] = [
  { id: 'ethereum', family: 'evm', networkId: 'ethereum', name: 'Ethereum', environment: 'Mainnet · ERC-20', nativeAssetId: 'eth', nativeSymbol: 'ETH', accent: '#8c8cdb' },
  { id: 'bsc', family: 'evm', networkId: 'bsc', name: 'BNB Smart Chain', environment: 'Mainnet · BEP-20', nativeAssetId: 'bnb', nativeSymbol: 'BNB', accent: '#f3ba2f' },
  { id: 'base', family: 'evm', networkId: 'base', name: 'Base', environment: 'Mainnet · ERC-20', nativeAssetId: 'eth', nativeSymbol: 'ETH', accent: '#8c8cdb' },
  { id: 'arbitrum', family: 'evm', networkId: 'arbitrum', name: 'Arbitrum One', environment: 'Mainnet · ERC-20', nativeAssetId: 'eth', nativeSymbol: 'ETH', accent: '#8c8cdb' },
  { id: 'polygon', family: 'evm', networkId: 'polygon', name: 'Polygon PoS', environment: 'Mainnet · ERC-20', nativeAssetId: 'pol', nativeSymbol: 'POL', accent: '#8247e5' },
  { id: 'avalanche', family: 'evm', networkId: 'avalanche', name: 'Avalanche C-Chain', environment: 'Mainnet · ERC-20', nativeAssetId: 'avax', nativeSymbol: 'AVAX', accent: '#e84142' },
  { id: 'optimism', family: 'evm', networkId: 'optimism', name: 'OP Mainnet', environment: 'Mainnet · ERC-20', nativeAssetId: 'eth', nativeSymbol: 'ETH', accent: '#8c8cdb' },
  { id: 'hyperevm', family: 'evm', networkId: 'hyperevm', name: 'HyperEVM', environment: 'Mainnet · ERC-20', nativeAssetId: 'hype', nativeSymbol: 'HYPE', accent: '#97fce4' },
  { id: 'plasma', family: 'evm', networkId: 'plasma', name: 'Plasma', environment: 'Mainnet Beta · ERC-20', nativeAssetId: 'xpl', nativeSymbol: 'XPL', accent: '#569f8c' },
  { id: 'monad', family: 'evm', networkId: 'monad', name: 'Monad', environment: 'Mainnet · ERC-20', nativeAssetId: 'mon', nativeSymbol: 'MON', accent: '#836ef9' },
  { id: 'solana', family: 'solana', networkId: 'solana', name: 'Solana', environment: 'Mainnet · SPL Token', nativeAssetId: 'sol', nativeSymbol: 'SOL', accent: '#14f195' },
  { id: 'tron-mainnet', family: 'tron', networkId: 'tron-mainnet', name: 'TRON', environment: 'Mainnet · TRC-20', nativeAssetId: 'trx', nativeSymbol: 'TRX', accent: '#ef0027' },
  { id: 'ton-mainnet', family: 'ton', networkId: 'ton-mainnet', name: 'TON', environment: 'Mainnet · Jetton', nativeAssetId: 'ton', nativeSymbol: 'TON', accent: '#0098ea' },
  { id: 'sui-mainnet', family: 'sui', networkId: 'sui-mainnet', name: 'Sui', environment: 'Mainnet · Move coin', nativeAssetId: 'sui', nativeSymbol: 'SUI', accent: '#6fbcf0' },
  { id: 'aptos-mainnet', family: 'aptos', networkId: 'aptos-mainnet', name: 'Aptos', environment: 'Mainnet · Coin / FA', nativeAssetId: 'apt', nativeSymbol: 'APT', accent: '#ededed' },
  { id: 'stellar-mainnet', family: 'stellar', networkId: 'stellar-mainnet', name: 'Stellar', environment: 'Public network · issued asset', nativeAssetId: 'xlm', nativeSymbol: 'XLM', accent: '#ededed' },
  { id: 'xrp-mainnet', family: 'xrp', networkId: 'xrp-mainnet', name: 'XRP Ledger', environment: 'Mainnet · issued asset', nativeAssetId: 'xrp', nativeSymbol: 'XRP', accent: '#ededed' },
]

type Step = 'chain' | 'custom-network' | 'asset' | 'success'

function errorMessage(error: unknown): string {
  return stripIpcErrorPrefix(error, 'Unable to add this asset')
}

function findAddedCustomAsset(
  catalog: WalletAssetCatalog,
  payload: AddCustomAssetRequest
): CustomAssetDefinition | undefined {
  const primaryNeedle = (() => {
    switch (payload.protocol) {
      case 'evm-erc20':
      case 'tron-trc20':
        return payload.contractAddress.trim().toLowerCase()
      case 'solana-spl':
        return payload.mintAddress.trim().toLowerCase()
      case 'ton-jetton':
        return payload.masterAddress.trim().toLowerCase()
      case 'sui-coin':
      case 'aptos-coin':
        return payload.coinType.trim().toLowerCase()
      case 'aptos-fa':
        return payload.metadataAddress.trim().toLowerCase()
      case 'stellar-issued':
      case 'xrp-issued':
        return payload.issuer.trim().toLowerCase()
    }
  })()
  const secondaryNeedle =
    payload.protocol === 'stellar-issued'
      ? payload.assetCode.trim().toLowerCase()
      : payload.protocol === 'xrp-issued'
        ? payload.currencyCode.trim().toLowerCase()
        : null
  const matched = catalog.customAssets.find((asset) => {
    if (asset.protocol !== payload.protocol) return false
    const values = [
      asset.adapterAssetId,
      ...Object.values(asset.metadata)
    ].map((value) => value.toLowerCase())
    if (!primaryNeedle || !values.some((value) => value.includes(primaryNeedle))) {
      return false
    }
    if (secondaryNeedle) {
      return (
        asset.symbol.toLowerCase() === secondaryNeedle ||
        values.some((value) => value.includes(secondaryNeedle))
      )
    }
    return true
  })
  return matched ?? catalog.customAssets.at(-1)
}

interface AddCoinModalProps {
  assets: readonly WalletAsset[]
  customEvmNetworks: readonly CustomEvmNetworkDefinition[]
  onClose: () => void
  onCatalog: (catalog: WalletAssetCatalog) => void
}

export function AddCoinModal({ assets, customEvmNetworks, onClose, onCatalog }: AddCoinModalProps): React.JSX.Element {
  const [step, setStep] = useState<Step>('chain')
  const [choice, setChoice] = useState<ChainChoice | null>(null)
  const [customNetwork, setCustomNetwork] = useState<CustomEvmNetworkInput>({
    name: '',
    rpcUrl: '',
    chainId: 1,
    nativeSymbol: 'ETH',
    explorerUrl: ''
  })
  const [fields, setFields] = useState<Record<string, string>>({ standard: 'coin' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [addedSymbol, setAddedSymbol] = useState('')
  const mountedRef = useRef(true)
  const submittingRef = useRef(false)
  const closeTimerRef = useRef<number | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
    }
  }, [])

  const availableChains = useMemo<readonly ChainChoice[]>(
    () => [
      ...CHAINS,
      ...customEvmNetworks.map((network): ChainChoice => {
        const nativeAsset = assets
          .flatMap((asset) => [
            ...(asset.custom ? [asset.custom] : []),
            ...asset.networks.flatMap((candidate) =>
              candidate.customAsset ? [candidate.customAsset] : []
            )
          ])
          .find(
            (asset) =>
              asset.protocol === 'evm-native' &&
              asset.networkId === network.id &&
              asset.adapterAssetId === `evm:native:${network.chainId}`
          )
        return {
          id: network.id,
          family: 'evm',
          networkId: network.id,
          name: network.name,
          environment: `Custom chain · ERC-20 · ID ${network.chainId}`,
          nativeAssetId:
            nativeAsset?.id ?? (`custom-network-${network.id}` as AssetId),
          nativeSymbol: nativeAsset?.symbol ?? network.nativeSymbol,
          accent: nativeAsset?.accent ?? '#006efe',
          ...(nativeAsset?.logoDataUrl
            ? { logoDataUrl: nativeAsset.logoDataUrl }
            : {}),
          customNetwork: network
        }
      })
    ],
    [assets, customEvmNetworks]
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onClose])

  const updateField = (key: string, value: string): void => {
    setFields((current) => ({ ...current, [key]: value }))
    setError(null)
  }

  const chooseChain = (next: ChainChoice): void => {
    setChoice(next)
    setFields({ standard: 'coin' })
    setError(null)
    setStep('asset')
  }

  const formTitle = choice
    ? `${choice.name} asset`
    : step === 'custom-network'
      ? 'Custom EVM network'
      : 'Add coin'

  const formSubtitle = choice?.environment ?? 'Verify the network before entering a token address.'

  const request = useMemo<AddCustomAssetRequest | null>(() => {
    if (!choice) return null
    switch (choice.family) {
      case 'evm':
        return {
          protocol: 'evm-erc20',
          network: choice.customNetwork
            ? {
                kind: 'custom',
                definition: {
                  name: choice.customNetwork.name,
                  rpcUrl: choice.customNetwork.rpcUrl,
                  chainId: choice.customNetwork.chainId,
                  nativeSymbol: choice.customNetwork.nativeSymbol,
                  explorerUrl: choice.customNetwork.explorerUrl
                }
              }
            : {
                kind: 'builtin',
                networkId: choice.networkId as EvmWalletNetworkId
              },
          contractAddress: fields.address ?? ''
        }
      case 'solana':
        return {
          protocol: 'solana-spl',
          networkId: choice.networkId as 'solana',
          mintAddress: fields.address ?? '',
          name: fields.name ?? '',
          symbol: fields.symbol ?? ''
        }
      case 'tron':
        return {
          protocol: 'tron-trc20',
          networkId: choice.networkId as 'tron-mainnet',
          contractAddress: fields.address ?? ''
        }
      case 'ton':
        return {
          protocol: 'ton-jetton',
          networkId: choice.networkId as 'ton-mainnet',
          masterAddress: fields.address ?? '',
          name: fields.name ?? '',
          symbol: fields.symbol ?? '',
          decimals: Number.parseInt(fields.decimals ?? '', 10)
        }
      case 'sui':
        return {
          protocol: 'sui-coin',
          networkId: choice.networkId as 'sui-mainnet',
          coinType: fields.address ?? ''
        }
      case 'aptos':
        return fields.standard === 'fa'
          ? {
              protocol: 'aptos-fa',
              networkId: choice.networkId as 'aptos-mainnet',
              metadataAddress: fields.address ?? ''
            }
          : {
              protocol: 'aptos-coin',
              networkId: choice.networkId as 'aptos-mainnet',
              coinType: fields.address ?? ''
            }
      case 'stellar':
        return {
          protocol: 'stellar-issued',
          networkId: choice.networkId as 'stellar-mainnet',
          assetCode: fields.code ?? '',
          issuer: fields.issuer ?? ''
        }
      case 'xrp':
        return {
          protocol: 'xrp-issued',
          networkId: choice.networkId as 'xrp-mainnet',
          currencyCode: fields.code ?? '',
          issuer: fields.issuer ?? ''
        }
    }
  }, [choice, fields])

  const submitAsset = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy || submittingRef.current) return
    const payload = request
    if (!payload) return
    submittingRef.current = true
    setBusy(true)
    setError(null)
    try {
      const catalog = await window.arxWallet.addCustomAsset(payload)
      if (!mountedRef.current) return
      const added = findAddedCustomAsset(catalog, payload)
      setAddedSymbol(added?.symbol ?? 'Asset')
      onCatalog(catalog)
      setStep('success')
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current)
      }
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null
        if (mountedRef.current) onClose()
      }, 850)
    } catch (caught) {
      if (mountedRef.current) setError(errorMessage(caught))
    } finally {
      submittingRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const submitCustomNetwork = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy || submittingRef.current) return
    submittingRef.current = true
    setBusy(true)
    setError(null)
    try {
      const catalog = await window.arxWallet.addCustomEvmNetwork(customNetwork)
      if (!mountedRef.current) return
      setAddedSymbol(customNetwork.nativeSymbol.trim().toUpperCase())
      onCatalog(catalog)
      setStep('success')
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current)
      }
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null
        if (mountedRef.current) onClose()
      }, 850)
    } catch (caught) {
      if (mountedRef.current) setError(errorMessage(caught))
    } finally {
      submittingRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const goBack = (): void => {
    setError(null)
    setChoice(null)
    setStep('chain')
  }

  const assetFields = (): React.JSX.Element => {
    if (!choice) return <></>
    if (choice.family === 'stellar' || choice.family === 'xrp') {
      return (
        <>
          <Field>
            {choice.family === 'stellar' ? 'Asset code' : 'Currency code'}
            <Input value={fields.code ?? ''} placeholder={choice.family === 'stellar' ? 'USDC' : 'USD or 40-hex code'} onChange={(event) => updateField('code', event.target.value)} autoFocus />
          </Field>
          <Field>
            Issuer address
            <Input value={fields.issuer ?? ''} placeholder={choice.family === 'stellar' ? 'G…' : 'r…'} onChange={(event) => updateField('issuer', event.target.value)} />
          </Field>
        </>
      )
    }
    return (
      <>
        {choice.family === 'aptos' && (
          <Field data-wide="true">
            Asset standard
            <Select value={fields.standard ?? 'coin'} onChange={(event) => updateField('standard', event.target.value)}>
              <option value="coin">Legacy Coin type</option>
              <option value="fa">Fungible Asset metadata</option>
            </Select>
          </Field>
        )}
        <Field data-wide="true">
          {choice.family === 'evm'
            ? 'Token contract address'
            : choice.family === 'solana'
              ? 'SPL mint address'
              : choice.family === 'tron'
                ? 'TRC-20 contract address'
                : choice.family === 'ton'
                  ? 'Jetton master address'
                  : choice.family === 'sui'
                    ? 'Move coin type'
                    : fields.standard === 'fa'
                      ? 'Fungible Asset metadata address'
                      : 'Legacy Coin type'}
          <Input value={fields.address ?? ''} placeholder={choice.family === 'evm' ? '0x…' : choice.family === 'sui' || (choice.family === 'aptos' && fields.standard !== 'fa') ? '0x…::module::Coin' : 'Paste identifier'} onChange={(event) => updateField('address', event.target.value)} autoFocus />
        </Field>
        {(choice.family === 'solana' || choice.family === 'ton') && (
          <>
            <Field>
              Token name
              <Input value={fields.name ?? ''} placeholder="Token name" onChange={(event) => updateField('name', event.target.value)} />
            </Field>
            <Field>
              Symbol
              <Input value={fields.symbol ?? ''} placeholder="TOKEN" onChange={(event) => updateField('symbol', event.target.value)} />
            </Field>
          </>
        )}
        {choice.family === 'ton' && (
          <Field data-wide="true">
            Decimals
            <Input value={fields.decimals ?? ''} inputMode="numeric" placeholder="9" onChange={(event) => updateField('decimals', event.target.value.replace(/\D/gu, ''))} />
          </Field>
        )}
      </>
    )
  }

  return (
    <Backdrop role="presentation" data-add-coin-modal="true">
      <Panel role="dialog" aria-modal="true" aria-labelledby="add-coin-title">
        <CloseButton type="button" aria-label="Close" disabled={busy} onClick={onClose}>
          <X size={17} strokeWidth={1.8} />
        </CloseButton>

        {step === 'chain' && (
          <>
            <Header>
              <HeaderIcon><Coins size={23} strokeWidth={1.6} /></HeaderIcon>
              <Title id="add-coin-title">Add coin</Title>
              <Subtitle>Choose the network first. ARX will then ask for that network’s canonical token identifier.</Subtitle>
            </Header>
            <ScrollArea>
              <ChainGrid>
                {availableChains.map((chain) => (
                  <ChainButton key={chain.id} type="button" data-add-coin-chain={chain.networkId} onClick={() => chooseChain(chain)}>
                    <AssetIcon
                      assetId={chain.nativeAssetId}
                      size={34}
                      symbol={chain.nativeSymbol}
                      accent={chain.accent}
                      logoDataUrl={chain.logoDataUrl}
                    />
                    <ChainCopy><ChainName>{chain.name}</ChainName><ChainMeta>{chain.environment}</ChainMeta></ChainCopy>
                    <ChevronRight size={16} strokeWidth={1.7} />
                  </ChainButton>
                ))}
              </ChainGrid>
              <CustomNetworkButton type="button" data-add-custom-evm="true" onClick={() => { setChoice(null); setError(null); setStep('custom-network') }}>
                <AddChainMark style={{ '--chain-accent': '#006efe' } as React.CSSProperties}><Plus size={16} /></AddChainMark>
                <ChainCopy><ChainName>Add custom EVM chain</ChainName><ChainMeta>Credential-free HTTPS RPC and explorer</ChainMeta></ChainCopy>
                <ChevronRight size={16} strokeWidth={1.7} />
              </CustomNetworkButton>
            </ScrollArea>
          </>
        )}

        {step === 'custom-network' && (
          <>
            <Header>
              <HeaderIcon><Network size={23} strokeWidth={1.6} /></HeaderIcon>
              <Title id="add-coin-title">Custom EVM chain</Title>
              <Subtitle>ARX checks the RPC-reported chain ID before saving the network.</Subtitle>
            </Header>
            <Form onSubmit={(event) => void submitCustomNetwork(event)}>
              <FormHeader><BackButton type="button" disabled={busy} onClick={() => setStep('chain')}><ArrowLeft size={17} /></BackButton><FormContext><strong>Network details</strong><span>Stored only in this wallet profile</span></FormContext></FormHeader>
              <FieldGrid>
                <Field><span>Network name</span><Input value={customNetwork.name} placeholder="Network name" onChange={(event) => setCustomNetwork((current) => ({ ...current, name: event.target.value }))} autoFocus /></Field>
                <Field><span>Native symbol</span><Input value={customNetwork.nativeSymbol} placeholder="ETH" onChange={(event) => setCustomNetwork((current) => ({ ...current, nativeSymbol: event.target.value }))} /></Field>
                <Field><span>Chain ID</span><Input value={String(customNetwork.chainId || '')} inputMode="numeric" placeholder="1" onChange={(event) => setCustomNetwork((current) => ({ ...current, chainId: Number.parseInt(event.target.value.replace(/\D/gu, ''), 10) || 0 }))} /></Field>
                <Field data-wide="true"><span>RPC URL</span><Input value={customNetwork.rpcUrl} placeholder="https://…" onChange={(event) => setCustomNetwork((current) => ({ ...current, rpcUrl: event.target.value }))} /></Field>
                <Field data-wide="true"><span>Explorer URL</span><Input value={customNetwork.explorerUrl} placeholder="https://…" onChange={(event) => setCustomNetwork((current) => ({ ...current, explorerUrl: event.target.value }))} /></Field>
              </FieldGrid>
              <Note>Only root HTTPS origins are accepted. Continue verifies and saves the chain, adds its native coin, and makes this network available here for adding ERC-20 tokens later.</Note>
              {error && <ErrorBox role="alert">{error}</ErrorBox>}
              <SubmitButton type="submit" disabled={busy || !customNetwork.name.trim() || !customNetwork.rpcUrl.trim() || !customNetwork.explorerUrl.trim() || customNetwork.chainId <= 0 || !customNetwork.nativeSymbol.trim()}>
                {busy ? <><LoaderCircle size={16} data-spinning="true" />Checking network…</> : 'Continue'}
              </SubmitButton>
            </Form>
          </>
        )}

        {step === 'asset' && (
          <>
            <Header>
              <HeaderIcon><Coins size={23} strokeWidth={1.6} /></HeaderIcon>
              <Title id="add-coin-title">{formTitle}</Title>
              <Subtitle>{formSubtitle}</Subtitle>
            </Header>
            <Form onSubmit={(event) => void submitAsset(event)}>
              <FormHeader><BackButton type="button" disabled={busy} onClick={goBack}><ArrowLeft size={17} /></BackButton><FormContext><strong>{choice?.name ?? customNetwork.name}</strong><span>{choice?.environment ?? `Chain ID ${customNetwork.chainId} · ERC-20`}</span></FormContext></FormHeader>
              <FieldGrid>{assetFields()}</FieldGrid>
              <Note>{choice?.family === 'solana' ? 'SPL mints contain decimals but not trustworthy display metadata, so name and symbol are entered explicitly. Token-2022 is not enabled yet.' : choice?.family === 'ton' ? 'TON jetton identity is the master address. Name, symbol, and decimals are display metadata and are kept visibly custom.' : 'ARX validates the identifier and available on-chain metadata through the configured proxy before adding it.'}</Note>
              {error && <ErrorBox role="alert">{error}</ErrorBox>}
              <SubmitButton type="submit" data-add-coin-submit="true" disabled={busy}>
                {busy ? <><LoaderCircle size={16} data-spinning="true" />Checking on chain…</> : 'Verify and add coin'}
              </SubmitButton>
            </Form>
          </>
        )}

        {step === 'success' && (
          <Success>
            <SuccessIcon><Check size={27} strokeWidth={2} /></SuccessIcon>
            <Title>{addedSymbol} added</Title>
            <Subtitle>The coin and network are now available in this wallet profile.</Subtitle>
          </Success>
        )}
      </Panel>
    </Backdrop>
  )
}
