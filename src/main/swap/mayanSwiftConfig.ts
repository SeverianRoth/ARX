import type { SwapAssetOptionId } from '../../shared/wallet'

export const MAYAN_SWAP_SDK_PACKAGE_VERSION = '15.2.0'
export const MAYAN_SWAP_SDK_WIRE_VERSION = '15_2_0'

export const MAYAN_PRICE_API = 'https://price-api.mayan.finance/v3/quote'
/** Official SDK 15.2.0 gas-estimate service used when wallet state blocks RPC simulation. */
export const MAYAN_EVM_GAS_ESTIMATE_API =
  'https://gas-estimate.mayan.finance/v2/evm'
export const MAYAN_EXPLORER_API =
  'https://explorer-api.mayan.finance/v3/swap/trx'

export const MAYAN_PROGRAM_ID = 'FC4eXxkyrMPTjiYUpp4EAnkmwMbQyZ6NDCh1kfLn6vsf'
export const MAYAN_SWIFT_V2_SOLANA_PROGRAM_ID =
  'mayan34VedncxdK2XobtvWFDXQASUTBXhUVzt2kKgny'
export const MAYAN_FEE_MANAGER_PROGRAM_ID =
  '5VtQHnhs2pfVEr68qQsbTRwKh4JV5GTu9mBHgHFxpHeQ'
export const MAYAN_CPI_PROXY_PROGRAM_ID =
  'D8C8iW6zmoKg5TRr8nQ7h14TMWqQX8FiBdj2ju5MF3wa'
export const MAYAN_SWIFT_V2_EVM_DESTINATION_CONTRACT =
  '0xd78d199f8c402e7b5cc2abe278df0412400a3bae'
export const MAYAN_FORWARDER_ADDRESS =
  '0x337685fdaB40D39bd02028545a4FfA7D287cC3E2'
export const MAYAN_SOLANA_LOOKUP_TABLE =
  'Ff3yi1meWQQ19VPZMzGg6H8JQQeRudiV7QtVtyzJyoht'

export const SOLANA_USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
export const BSC_USDT_CONTRACT = '0x55d398326f99059ff775485246999027b3197955'

export const MAYAN_SWIFT_PAIR_KEY =
  'usdt-solana->usdt-bsc' as const satisfies `${SwapAssetOptionId}->${SwapAssetOptionId}`

export const MAYAN_SWIFT_SOURCE_PROGRAM_ALLOWLIST = Object.freeze([
  'ComputeBudget111111111111111111111111111111',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  MAYAN_SWIFT_V2_SOLANA_PROGRAM_ID
])
