import bs58 from 'bs58'
import { describe, expect, it } from 'vitest'

import type { WalletNetworkId } from '../src/shared/wallet'
import { getTransactionExplorerUrl } from '../src/main/wallet/explorers'

const HEX_ID = `0x${'ab'.repeat(32)}`
const SOLANA_SIGNATURE = bs58.encode(Uint8Array.from({ length: 64 }, () => 7))
const SUI_DIGEST = bs58.encode(Uint8Array.from({ length: 32 }, () => 11))
const TON_HASH = 'A'.repeat(43)
const EXPLORER_CASES = {
  'bitcoin-taproot': [HEX_ID, `https://mempool.space/tx/${'ab'.repeat(32)}`],
  'bitcoin-native-segwit': [
    HEX_ID,
    `https://mempool.space/tx/${'ab'.repeat(32)}`
  ],
  'bitcoin-nested-segwit': [
    HEX_ID,
    `https://mempool.space/tx/${'ab'.repeat(32)}`
  ],
  'bitcoin-legacy': [HEX_ID, `https://mempool.space/tx/${'ab'.repeat(32)}`],
  'dogecoin-mainnet': [
    HEX_ID,
    `https://blockchair.com/dogecoin/transaction/${'ab'.repeat(32)}`
  ],
  'litecoin-mainnet': [
    HEX_ID,
    `https://litecoinspace.org/tx/${'ab'.repeat(32)}`
  ],
  'bitcoin-cash-mainnet': [
    HEX_ID,
    `https://blockexplorer.one/bitcoin-cash/mainnet/tx/${'ab'.repeat(32)}`
  ],
  'monero-mainnet': [
    HEX_ID,
    `https://xmrchain.net/tx/${'ab'.repeat(32)}`
  ],
  'zcash-mainnet': [
    HEX_ID,
    `https://mainnet.zcashexplorer.app/transactions/${'ab'.repeat(32)}`
  ],
  ethereum: [HEX_ID, `https://etherscan.io/tx/${HEX_ID}`],
  bsc: [HEX_ID, `https://bscscan.com/tx/${HEX_ID}`],
  base: [HEX_ID, `https://basescan.org/tx/${HEX_ID}`],
  arbitrum: [HEX_ID, `https://arbiscan.io/tx/${HEX_ID}`],
  polygon: [HEX_ID, `https://polygonscan.com/tx/${HEX_ID}`],
  avalanche: [
    HEX_ID,
    `https://subnets.avax.network/c-chain/tx/${HEX_ID}`
  ],
  optimism: [HEX_ID, `https://explorer.optimism.io/tx/${HEX_ID}`],
  hyperevm: [HEX_ID, `https://hyperevmscan.io/tx/${HEX_ID}`],
  plasma: [HEX_ID, `https://plasmascan.to/tx/${HEX_ID}`],
  monad: [HEX_ID, `https://monadvision.com/tx/${HEX_ID}`],
  solana: [SOLANA_SIGNATURE, `https://solscan.io/tx/${SOLANA_SIGNATURE}`],
  'tron-mainnet': [
    HEX_ID,
    `https://tronscan.org/#/transaction/${'ab'.repeat(32)}`
  ],
  'ton-mainnet': [TON_HASH, `https://tonviewer.com/transaction/${TON_HASH}`],
  'xrp-mainnet': [
    HEX_ID,
    `https://livenet.xrpl.org/transactions/${'AB'.repeat(32)}`
  ],
  'sui-mainnet': [
    SUI_DIGEST,
    `https://suiscan.xyz/mainnet/tx/${SUI_DIGEST}`
  ],
  'stellar-mainnet': [
    HEX_ID,
    `https://stellar.expert/explorer/public/tx/${'ab'.repeat(32)}`
  ],
  'aptos-mainnet': [
    HEX_ID,
    `https://explorer.aptoslabs.com/txn/${HEX_ID}?network=mainnet`
  ],
} as const satisfies Record<WalletNetworkId, readonly [string, string]>

const explorerCases = Object.entries(EXPLORER_CASES) as Array<
  [WalletNetworkId, readonly [string, string]]
>

describe('trusted transaction explorer links', () => {
  it.each(explorerCases)(
    'builds the %s transaction URL in the main-process allowlist',
    (networkId, [txid, expected]) => {
      expect(getTransactionExplorerUrl(networkId, txid)).toBe(expected)
    }
  )

  it('rejects malformed IDs instead of opening a renderer-selected URL', () => {
    expect(() => getTransactionExplorerUrl('ethereum', 'https://evil.invalid')).toThrow(
      /not valid/u
    )
    expect(() => getTransactionExplorerUrl('solana', '1111')).toThrow(
      /not valid/u
    )
  })

  it('normalizes TON Center standard base64 hashes to canonical base64url', () => {
    const bytes = Uint8Array.from({ length: 32 }, (_, index) => index + 128)
    const standard = Buffer.from(bytes).toString('base64')
    const canonical = Buffer.from(bytes).toString('base64url')
    expect(getTransactionExplorerUrl('ton-mainnet', standard)).toBe(
      `https://tonviewer.com/transaction/${canonical}`
    )
  })
})
