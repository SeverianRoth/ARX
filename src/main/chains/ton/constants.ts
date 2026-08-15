export const TON_CHAIN_ID = 'ton' as const
export const TON_MAINNET_ID = 'ton-mainnet' as const

export const TON_NETWORK_IDS = [TON_MAINNET_ID] as const

export const TON_COIN_TYPE = 607
export const TON_WALLET_CORE_PUBLIC_KEY_TYPE_ED25519 = 4
export const TON_DECIMALS = 9
export const TON_NATIVE_ASSET_ID = 'ton:native'
export const GRAM_SYMBOL = 'GRAM' as const
export const TON_WALLET_VERSION = 'v4r2' as const
export const TON_WALLET_ID_V4R2 = 0x29a9a317
export const TON_BASE_WORKCHAIN = 0
export const TON_MAX_COMMENT_BYTES = 123
export const TON_DEFAULT_VALID_FOR_SECONDS = 300
export const TON_MAX_VALID_FOR_SECONDS = 600
export const TON_DEFAULT_FEE_SAFETY_BPS = 12_000
export const TON_DEFAULT_JETTON_ATTACHED_AMOUNT = 100_000_000n
export const TON_DEFAULT_JETTON_FORWARD_AMOUNT = 1n

export const TON_SEND_MODE_STANDARD = 3
export const TON_SEND_MODE_SWEEP = 130

export const TON_JETTON_TRANSFER_OPCODE = 0x0f8a7ea5
export const TON_JETTON_INTERNAL_TRANSFER_OPCODE = 0x178d4519
export const TON_JETTON_TRANSFER_NOTIFICATION_OPCODE = 0x7362d09c

export const TON_SIGNING_FORMAT = 'ton-wallet-v4r2-cell-hash'
export const TON_SIGNED_FORMAT = 'ton-external-message-boc'

/**
 * Official Wallet V4R2 code BoC used by the pinned Wallet Core snapshot and
 * the maintained TON TypeScript wallet implementation. This is code only;
 * state data is built locally from seqno, wallet ID, and the public key.
 */
export const TON_WALLET_V4R2_CODE_BOC =
  'te6cckECFAEAAtQAART/APSkE/S88sgLAQIBIAIDAgFIBAUE+PKDCNcYINMf0x/THwL4I7vyZO1E0NMf0x/T//QE0VFDuvKhUVG68qIF+QFUEGT5EPKj+AAkpMjLH1JAyx9SMMv/UhD0AMntVPgPAdMHIcAAn2xRkyDXSpbTB9QC+wDoMOAhwAHjACHAAuMAAcADkTDjDQOkyMsfEssfy/8QERITAubQAdDTAyFxsJJfBOAi10nBIJJfBOAC0x8hghBwbHVnvSKCEGRzdHK9sJJfBeAD+kAwIPpEAcjKB8v/ydDtRNCBAUDXIfQEMFyBAQj0Cm+hMbOSXwfgBdM/yCWCEHBsdWe6kjgw4w0DghBkc3RyupJfBuMNBgcCASAICQB4AfoA9AQw+CdvIjBQCqEhvvLgUIIQcGx1Z4MesXCAGFAEywUmzxZY+gIZ9ADLaRfLH1Jgyz8gyYBA+wAGAIpQBIEBCPRZMO1E0IEBQNcgyAHPFvQAye1UAXKwjiOCEGRzdHKDHrFwgBhQBcsFUAPPFiP6AhPLassfyz/JgED7AJJfA+ICASAKCwBZvSQrb2omhAgKBrkPoCGEcNQICEekk30pkQzmkD6f+YN4EoAbeBAUiYcVnzGEAgFYDA0AEbjJftRNDXCx+AA9sp37UTQgQFA1yH0BDACyMoHy//J0AGBAQj0Cm+hMYAIBIA4PABmtznaiaEAga5Drhf/AABmvHfaiaEAQa5DrhY/AAG7SB/oA1NQi+QAFyMoHFcv/ydB3dIAYyMsFywIizxZQBfoCFMtrEszMyXP7AMhAFIEBCPRR8qcCAHCBAQjXGPoA0z/IVCBHgQEI9FHyp4IQbm90ZXB0gBjIywXLAlAGzxZQBPoCFMtqEssfyz/Jc/sAAgBsgQEI1xj6ANM/MFIkgQEI9Fnyp4IQZHN0cnB0gBjIywXLAlAFzxZQA/oCE8tqyx8Syz/Jc/sAAAr0AMntVGliJeU='

export const TON_USDT_MAINNET_MASTER =
  'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs'
export const TON_USDT_ASSET_ID =
  'ton:jetton:0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe'

export function tonDerivationPath(
  networkId: (typeof TON_NETWORK_IDS)[number],
  accountIndex: number
): string {
  void networkId
  return `m/44'/${TON_COIN_TYPE}'/${accountIndex}'`
}
