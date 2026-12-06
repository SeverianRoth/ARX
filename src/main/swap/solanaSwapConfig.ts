import { PublicKey } from '@solana/web3.js'

import type {
  SwapAssetOptionId,
  WalletAssetId
} from '../../shared/wallet'
import { getSolanaTokenConfig } from '../wallet/networkConfig'

export interface SolanaSwapAsset {
  readonly optionId: Extract<
    SwapAssetOptionId,
    'sol-solana' | 'usdt-solana' | 'usdc-solana'
  >
  readonly assetId: Extract<WalletAssetId, 'sol' | 'usdt' | 'usdc'>
  readonly symbol: 'SOL' | 'USDT' | 'USDC'
  readonly decimals: number
  /** Native SOL is represented by canonical wrapped SOL in venue state. */
  readonly mint: PublicKey
  readonly native: boolean
}

const WRAPPED_SOL_MINT = new PublicKey(
  'So11111111111111111111111111111111111111112'
)

function configuredToken(
  assetId: Extract<WalletAssetId, 'usdt' | 'usdc'>,
  optionId: Extract<SwapAssetOptionId, 'usdt-solana' | 'usdc-solana'>
): SolanaSwapAsset {
  const token = getSolanaTokenConfig('solana', assetId)
  if (!token) throw new Error(`${assetId.toUpperCase()} is not configured on Solana`)
  return Object.freeze({
    optionId,
    assetId,
    symbol: assetId.toUpperCase() as 'USDT' | 'USDC',
    decimals: token.decimals,
    mint: new PublicKey(token.mint),
    native: false
  })
}

export const SOLANA_SWAP_ASSETS: readonly SolanaSwapAsset[] = Object.freeze([
  Object.freeze({
    optionId: 'sol-solana' as const,
    assetId: 'sol' as const,
    symbol: 'SOL' as const,
    decimals: 9,
    mint: WRAPPED_SOL_MINT,
    native: true
  }),
  configuredToken('usdt', 'usdt-solana'),
  configuredToken('usdc', 'usdc-solana')
])

export function getSolanaSwapAsset(
  optionId: SwapAssetOptionId
): SolanaSwapAsset | undefined {
  return SOLANA_SWAP_ASSETS.find((asset) => asset.optionId === optionId)
}

