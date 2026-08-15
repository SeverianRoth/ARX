import { styled } from '@linaria/react'
import { useId, type CSSProperties } from 'react'
import mayachainMarkUrl from '../assets/mayachain-mark.svg'
import plasmaXplMarkUrl from '../assets/plasma-xpl-mark.svg'
import thorchainMarkUrl from '../assets/thorchain-mark.svg'
import type { AssetId } from '../features/wallet/types'

const IconFrame = styled.span`
  display: inline-grid;
  place-items: center;
  flex: 0 0 auto;
  border-radius: 50%;
  filter: drop-shadow(0 8px 16px rgb(0 0 0 / 24%));
  transform: translateZ(0);

  svg {
    width: 100%;
    height: 100%;
    display: block;
    overflow: visible;
  }
`

const CustomAssetLogo = styled.img`
  width: 100%;
  height: 100%;
  display: block;
  border-radius: 50%;
  object-fit: cover;
`

const ProtocolAssetLogo = styled.img`
  width: 100%;
  height: 100%;
  display: block;
  object-fit: contain;
`

interface AssetIconProps {
  assetId: AssetId
  size?: number
  className?: string
  symbol?: string
  accent?: string
  logoDataUrl?: string
  brandIcon?: 'gram'
}

function CustomAssetIcon({
  symbol,
  accent
}: {
  symbol: string
  accent: string
}): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill={accent} />
      <text
        x="24"
        y="29.5"
        fill="white"
        fontSize={symbol.length > 1 ? 14 : 19}
        fontWeight="700"
        textAnchor="middle"
        fontFamily="Geist, sans-serif"
      >
        {symbol.slice(0, 3).toUpperCase()}
      </text>
    </svg>
  )
}

function BitcoinIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#F7931A" />
      <path
        d="M20.5 9.5v5M25.5 9.5v5M20.5 33.5v5M25.5 33.5v5"
        stroke="white"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <text
        x="24"
        y="32"
        fill="white"
        fontSize="25"
        fontWeight="700"
        textAnchor="middle"
        fontFamily="Geist, sans-serif"
      >
        B
      </text>
    </svg>
  )
}

function EthereumIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#20202B" />
      <path d="M24 7 14 24l10 5.9L34 24 24 7Z" fill="#A7A7E8" />
      <path d="m24 31.8-10-5.9L24 41l10-15.1-10 5.9Z" fill="#7474C5" />
      <path d="m24 7-10 17 10-4.7V7Z" fill="#C5C5F5" opacity=".72" />
    </svg>
  )
}

function TetherIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#26A17B" />
      <path d="M12 13h24v6h-9v3.1c6.2.3 10.8 1.5 10.8 3s-4.6 2.7-10.8 3V37h-6v-8.9c-6.2-.3-10.8-1.5-10.8-3s4.6-2.7 10.8-3V19h-9v-6Z" fill="#fff" />
      <path d="M14.3 25.1c1.6.8 5.1 1.4 9.7 1.4s8.1-.6 9.7-1.4c-1.6-.8-5.1-1.4-9.7-1.4s-8.1.6-9.7 1.4Z" fill="#26A17B" />
    </svg>
  )
}

function UsdcIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#2775CA" />
      <path d="M18.2 33.8A12 12 0 0 1 18.2 14M29.8 14a12 12 0 0 1 0 19.8" fill="none" stroke="#fff" strokeWidth="2.7" strokeLinecap="round" />
      <path d="M28.8 19.2c-1.1-1-2.6-1.6-4.5-1.6-2.6 0-4.4 1.3-4.4 3.3 0 4.8 8.5 2.3 8.5 6.6 0 1.9-1.7 3.1-4.4 3.1-2.1 0-3.8-.7-5-1.9M24 14.6v18.8" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  )
}

function DaiIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#F5AC37" />
      <path d="M15 13h10.2c6.5 0 10.8 4.4 10.8 11s-4.3 11-10.8 11H15V13Zm6 5v12h4c3.2 0 5-2.2 5-6s-1.8-6-5-6h-4Z" fill="#fff" />
      <path d="M11 21h28M11 27h28" stroke="#fff" strokeWidth="2.4" />
    </svg>
  )
}

function SolanaIcon({ gradientId }: { gradientId: string }): React.JSX.Element {
  const backgroundGradientId = `${gradientId}-background`
  const markGradientId = `${gradientId}-mark`

  return (
    <svg viewBox="0 0 40 40" aria-hidden="true">
      <defs>
        <linearGradient
          id={backgroundGradientId}
          x1="-11.559"
          y1="33.303"
          x2="33.203"
          y2="51.584"
          gradientUnits="userSpaceOnUse"
        >
          <stop stopColor="#1a1a1a" />
          <stop offset="1" stopColor="#000" />
        </linearGradient>
        <linearGradient
          id={markGradientId}
          x1="12.519"
          y1="28.482"
          x2="27.289"
          y2="11.831"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset=".08" stopColor="#9945ff" />
          <stop offset=".3" stopColor="#8752f3" />
          <stop offset=".5" stopColor="#5497d5" />
          <stop offset=".6" stopColor="#43b4ca" />
          <stop offset=".72" stopColor="#28e0b9" />
          <stop offset=".97" stopColor="#19fb9b" />
        </linearGradient>
      </defs>
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="m22 1.155 13.32 7.69a4 4 0 0 1 2 3.464v15.382a4 4 0 0 1-2 3.464L22 38.845a4 4 0 0 1-4 0l-13.32-7.69a4 4 0 0 1-2-3.464V12.309a4 4 0 0 1 2-3.464L18 1.155a4 4 0 0 1 4 0Z"
        fill={`url(#${backgroundGradientId})`}
      />
      <path
        d="m28.906 24.692-2.971 3.187a.673.673 0 0 1-.503.22H11.345a.348.348 0 0 1-.317-.209.34.34 0 0 1-.024-.196.355.355 0 0 1 .087-.178l2.968-3.186a.673.673 0 0 1 .503-.22H28.65a.342.342 0 0 1 .344.402.339.339 0 0 1-.089.179l.002.002Zm-2.971-6.417a.705.705 0 0 0-.503-.22H11.345a.349.349 0 0 0-.317.208.34.34 0 0 0-.024.196.355.355 0 0 0 .087.178l2.968 3.188a.705.705 0 0 0 .503.22H28.65a.339.339 0 0 0 .314-.208.342.342 0 0 0-.064-.372l-2.966-3.188.002-.002Zm-14.59-2.289h14.086a.67.67 0 0 0 .503-.22l2.972-3.186a.347.347 0 0 0-.064-.526.337.337 0 0 0-.19-.054H14.562a.668.668 0 0 0-.503.22l-2.968 3.186a.348.348 0 0 0 .064.525.348.348 0 0 0 .19.057v-.002Z"
        fill={`url(#${markGradientId})`}
      />
    </svg>
  )
}

function BnbIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#F3BA2F" />
      <g fill="#171717">
        <path d="m24 10 6 6-3.5 3.5L24 17l-2.5 2.5L18 16l6-6ZM15 19l3.5 3.5L16 25l2.5 2.5L15 31l-6-6 6-6ZM33 19l6 6-6 6-3.5-3.5L32 25l-2.5-2.5L33 19ZM24 33l2.5-2.5L30 34l-6 6-6-6 3.5-3.5L24 33Z" />
        <path d="m24 20 5 5-5 5-5-5 5-5Z" />
      </g>
    </svg>
  )
}

function PolygonIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="8" fill="#fff" />
      <path d="M10.6514 6.30853C10.4748 6.2023 10.2453 6.2023 10.051 6.30853L8.67356 7.123 7.73761 7.65418 6.36018 8.46868C6.18359 8.57491 5.95401 8.57491 5.75976 8.46868L4.66487 7.83126C4.48828 7.72503 4.36466 7.53026 4.36466 7.31777V6.06065C4.36466 5.84817 4.47062 5.65341 4.66487 5.54717L5.7421 4.92746C5.91869 4.82122 6.14825 4.82122 6.34252 4.92746L7.41975 5.54717C7.59633 5.65341 7.71995 5.84817 7.71995 6.06065V6.87513L8.6559 6.32624V5.51176C8.6559 5.29928 8.54996 5.10452 8.3557 4.99828L6.36018 3.82968C6.18359 3.72344 5.95401 3.72344 5.75976 3.82968L3.72892 4.99828C3.53467 5.10452 3.42871 5.29928 3.42871 5.51176V7.86667C3.42871 8.07913 3.53467 8.27391 3.72892 8.38014L5.75976 9.54874C5.93635 9.65499 6.16594 9.65499 6.36018 9.54874L7.73761 8.75196 8.67356 8.20308 10.051 7.40631C10.2276 7.30008 10.4572 7.30008 10.6514 7.40631L11.7286 8.02603C11.9053 8.13226 12.0289 8.32703 12.0289 8.5395V9.79664C12.0289 10.0091 11.9229 10.2039 11.7286 10.3101L10.6514 10.9475C10.4748 11.0538 10.2453 11.0538 10.051 10.9475L8.97379 10.3278C8.79717 10.2216 8.67356 10.0268 8.67356 9.81433V8.99986L7.73761 9.54874V10.3632C7.73761 10.5757 7.84357 10.7705 8.03784 10.8767L10.0687 12.0453C10.2453 12.1516 10.4748 12.1516 10.6691 12.0453L12.6999 10.8767C12.8765 10.7705 13.0001 10.5757 13.0001 10.3632V8.00831C13.0001 7.79585 12.8942 7.60108 12.6999 7.49485L10.6514 6.30853Z" fill="#8247E5" />
    </svg>
  )
}

function AvalancheIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="8" fill="#E84142" />
      <path fillRule="evenodd" clipRule="evenodd" d="M5.83982 11H4.32422C4.00575 11 3.84843 11 3.75252 10.9386C3.64891 10.8715 3.58561 10.7602 3.57793 10.6374C3.57217 10.5243 3.65084 10.3861 3.80815 10.1098L7.55035 3.51367C7.70959 3.23357 7.79016 3.09352 7.89184 3.04173C8.00119 2.98609 8.13165 2.98609 8.24101 3.04173C8.34268 3.09352 8.42326 3.23357 8.58249 3.51367L9.35181 4.85661C9.52772 5.16396 9.61493 5.31634 9.65301 5.47627C9.69521 5.65086 9.69521 5.83503 9.65301 6.00961C9.61464 6.17076 9.52831 6.32425 9.35372 6.62929L7.38804 10.1041C7.20983 10.4159 7.1221 10.5695 7.00051 10.6853C6.86813 10.812 6.70889 10.904 6.53431 10.9559C6.37507 11 6.19666 11 5.83982 11ZM9.66721 11H11.8389C12.1593 11 12.3204 11 12.4164 10.9368C12.52 10.8696 12.5852 10.7564 12.591 10.6337C12.5965 10.5242 12.5196 10.3914 12.3688 10.1312L11.2653 8.24318C11.1001 7.96374 11.0229 7.8332 10.9238 7.78275C10.8145 7.7271 10.6859 7.7271 10.5766 7.78275C10.4768 7.83454 10.3962 7.97076 10.237 8.2451L9.15305 10.106C8.99066 10.3863 8.91136 10.5232 8.91708 10.6355C8.92475 10.7583 8.98806 10.8715 9.09165 10.9386C9.18567 11 9.34682 11 9.66721 11Z" fill="#fff" />
    </svg>
  )
}

function HyperliquidIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 200 200" aria-hidden="true">
      <circle cx="100" cy="100" r="100" fill="#10231F" />
      <path d="M175.11589 99.27891c0 49.46366-30.3687 65.33789-46.47302 51.30413-13.11357-11.5031-17.02471-35.88989-36.81018-38.42055-25.07698-2.99085-27.37764 30.36839-43.94216 30.36839-19.3254 0-23.00642-27.83773-23.00642-42.33179 0-14.72405 4.14115-34.73961 20.47565-34.73961 19.09528 0 20.24566 28.75802 44.17226 27.14754 23.69661-1.61047 24.1567-31.51877 39.80103-44.17224 13.57335-11.27313 45.78283.69019 45.78283 50.84413Z" fill="#97FCE4" />
    </svg>
  )
}

function PlasmaIcon(): React.JSX.Element {
  return <CustomAssetLogo src={plasmaXplMarkUrl} alt="" aria-hidden="true" />
}

function MonadIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="12" fill="#836EF9" />
      <path fillRule="evenodd" clipRule="evenodd" d="M11.782 2C8.946 2 2 9.112 2 12c0 2.888 6.946 10 9.782 10 2.836 0 9.782-7.112 9.782-10 0-2.888-6.946-10-9.782-10Zm-1.53 15.718c-1.195-.332-4.41-6.059-4.084-7.277.325-1.218 5.948-4.492 7.143-4.16 1.195.332 4.41 6.059 4.084 7.277-.326 1.218-5.948 4.492-7.143 4.16Z" fill="#fff" />
    </svg>
  )
}

function TronIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#EF0027" />
      <path
        d="M21.932 9.913 7.5 7.257l7.595 19.112 10.583-12.894-3.746-3.562Zm-.232 1.17 2.208 2.099-6.038 1.093 3.83-3.192Zm-5.142 2.973-6.364-5.278 10.402 1.914-4.038 3.364Zm-.453.934-1.038 8.58L9.472 9.487l6.633 5.503Zm.96.455 6.687-1.21-7.67 9.343.983-8.133Z"
        fill="#fff"
      />
    </svg>
  )
}

function GramIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <rect width="100" height="100" rx="50" fill="#30A1F5" />
      <rect
        x=".5"
        y=".5"
        width="99"
        height="99"
        rx="49.5"
        fill="none"
        stroke="#000"
        strokeOpacity=".06"
      />
      <path
        d="M60.41 26.75H39.59c-2.772 0-4.159 0-5.413.388a8.691 8.691 0 0 0-3.028 1.653c-1.005.846-1.754 2.012-3.254 4.344L21.277 43.43c-.99 1.54-1.486 2.311-1.62 3.122-.119.715-.04 1.45.228 2.123.304.764.951 1.411 2.247 2.707l24.59 24.59c1.148 1.148 1.721 1.722 2.383 1.936.582.19 1.208.19 1.79 0 .661-.214 1.235-.788 2.382-1.935l24.591-24.591c1.296-1.296 1.943-1.943 2.247-2.707a3.982 3.982 0 0 0 .228-2.123c-.134-.81-.63-1.581-1.62-3.122l-6.618-10.295c-1.5-2.332-2.25-3.498-3.254-4.344a8.692 8.692 0 0 0-3.028-1.653c-1.255-.388-2.64-.388-5.414-.388Z"
        fill="#fff"
      />
      <path
        d="M56.469 34.871c.338-.914 1.631-.914 1.97 0l2.337 6.317c.14.38.44.679.819.82l6.317 2.337c.914.338.914 1.63 0 1.97l-6.317 2.337c-.38.14-.679.44-.82.818l-2.337 6.317c-.338.915-1.631.915-1.97 0l-2.337-6.317c-.14-.379-.44-.678-.819-.818L47 46.334c-.915-.338-.915-1.631 0-1.97l6.316-2.337c.38-.14.679-.44.82-.819l2.337-6.317Z"
        fill="#30A1F5"
      />
    </svg>
  )
}

function XrpIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#111" />
      <path
        d="M12.5 13.5h5.2c1.8 0 3.5.8 4.7 2.2l1.6 1.8 1.6-1.8a6.2 6.2 0 0 1 4.7-2.2h5.2l-7.8 8.7a5 5 0 0 1-7.4 0l-7.8-8.7Zm0 21h5.2c1.8 0 3.5-.8 4.7-2.2l1.6-1.8 1.6 1.8a6.2 6.2 0 0 0 4.7 2.2h5.2l-7.8-8.7a5 5 0 0 0-7.4 0l-7.8 8.7Z"
        fill="#fff"
      />
    </svg>
  )
}

function SuiIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#6FBCF0" />
      <path
        d="M24 8.5c-3.2 4.2-10.2 11.8-10.2 19.2A10.2 10.2 0 0 0 24 37.9a10.2 10.2 0 0 0 10.2-10.2C34.2 20.3 27.2 12.7 24 8.5Z"
        fill="none"
        stroke="#fff"
        strokeWidth="3"
        strokeLinejoin="round"
      />
      <path d="M18.3 29.4c2.6 2.2 6.6 2.2 9.2-.1" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  )
}

function StellarIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#111" />
      <path d="M10.5 28.9 37 16.3M11 34.5l26.5-12.6" stroke="#fff" strokeWidth="3.2" strokeLinecap="round" />
      <path d="M33.2 15.5A12.8 12.8 0 0 0 12.8 27M14.8 33.1a12.8 12.8 0 0 0 20.4-11.5" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  )
}

function AptosIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#111" />
      <g fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round">
        <path d="M12 16h7.3c1.7 0 2.5-2 4.7-2s3 2 4.7 2H36" />
        <path d="M10.5 21h10c1.4 0 2-1.7 3.5-1.7s2.1 1.7 3.5 1.7h10" />
        <path d="M10.5 26h10c1.4 0 2-1.7 3.5-1.7s2.1 1.7 3.5 1.7h10" />
        <path d="M12 31h7.3c1.7 0 2.5 2 4.7 2s3-2 4.7-2H36" />
      </g>
    </svg>
  )
}

function DogecoinIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#C2A633" />
      <path
        d="M17 12h8.1C32 12 36 16.4 36 24s-4 12-10.9 12H17V12Zm6 5v14h2c3.3 0 5-2.3 5-7s-1.7-7-5-7h-2Z"
        fill="#fff"
      />
      <path d="M13 22h13v4H13z" fill="#fff" />
    </svg>
  )
}

function LitecoinIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#345D9D" />
      <path
        d="m27.3 9.5-3.6 13.1-5.3 2.1-1 4 5.2-2-1.5 5.5h14.2L34 37H13.8l2.2-8.3-3 1.2 1-3.9 3.1-1.2 4.1-15.3h6.1Z"
        fill="#fff"
      />
    </svg>
  )
}

function BitcoinCashIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#0AC18E" />
      <g transform="rotate(-15 24 24)">
        <path
          d="M20.5 9.5v5M25.5 9.5v5M20.5 33.5v5M25.5 33.5v5"
          stroke="#fff"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <text
          x="24"
          y="32"
          fill="#fff"
          fontSize="25"
          fontWeight="700"
          textAnchor="middle"
          fontFamily="Geist, sans-serif"
        >
          B
        </text>
      </g>
    </svg>
  )
}

function MoneroIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#FF6600" />
      <path
        d="M9 31V15.5h5.2L24 25.3l9.8-9.8H39V31h-6.2v-7.2L24 32.6l-8.8-8.8V31H9Z"
        fill="#fff"
      />
      <path d="M9 33h8.2L24 39.8l6.8-6.8H39v6H9v-6Z" fill="#4C4C4C" />
    </svg>
  )
}

function ZcashIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="23" fill="#F4B728" />
      <path d="M17 14h14v5L21.6 29H31v5H17v-5l9.4-10H17v-5Z" fill="#171717" />
      <path d="M24 9v5M24 34v5" stroke="#171717" strokeWidth="3" strokeLinecap="round" />
    </svg>
  )
}

export function AssetIcon({
  assetId,
  size = 44,
  className,
  symbol = '?',
  accent = '#414141',
  logoDataUrl,
  brandIcon
}: AssetIconProps): React.JSX.Element {
  const gradientId = `solana-${useId().replaceAll(':', '')}`
  const style = { width: size, height: size } as CSSProperties

  return (
    <IconFrame className={className} style={style}>
      {assetId === 'btc' && <BitcoinIcon />}
      {assetId === 'eth' && <EthereumIcon />}
      {assetId === 'usdt' && <TetherIcon />}
      {assetId === 'usdc' && <UsdcIcon />}
      {assetId === 'dai' && <DaiIcon />}
      {assetId === 'sol' && <SolanaIcon gradientId={gradientId} />}
      {assetId === 'bnb' && <BnbIcon />}
      {assetId === 'pol' && <PolygonIcon />}
      {assetId === 'avax' && <AvalancheIcon />}
      {assetId === 'hype' && <HyperliquidIcon />}
      {assetId === 'xpl' && <PlasmaIcon />}
      {assetId === 'mon' && <MonadIcon />}
      {assetId === 'trx' && <TronIcon />}
      {assetId === 'ton' && <GramIcon />}
      {assetId === 'xrp' && <XrpIcon />}
      {assetId === 'sui' && <SuiIcon />}
      {assetId === 'xlm' && <StellarIcon />}
      {assetId === 'apt' && <AptosIcon />}
      {assetId === 'rune' && (
        <ProtocolAssetLogo src={thorchainMarkUrl} alt="" aria-hidden="true" />
      )}
      {assetId === 'cacao' && (
        <ProtocolAssetLogo src={mayachainMarkUrl} alt="" aria-hidden="true" />
      )}
      {assetId === 'doge' && <DogecoinIcon />}
      {assetId === 'ltc' && <LitecoinIcon />}
      {assetId === 'bch' && <BitcoinCashIcon />}
      {assetId === 'xmr' && <MoneroIcon />}
      {(assetId === 'zec' || assetId === 'zec-unshielded') && <ZcashIcon />}
      {assetId.startsWith('custom-') && brandIcon === 'gram' && <GramIcon />}
      {assetId.startsWith('custom-') && brandIcon !== 'gram' && logoDataUrl && (
        <CustomAssetLogo src={logoDataUrl} alt="" aria-hidden="true" />
      )}
      {assetId.startsWith('custom-') && brandIcon !== 'gram' && !logoDataUrl && (
        <CustomAssetIcon symbol={symbol} accent={accent} />
      )}
    </IconFrame>
  )
}
