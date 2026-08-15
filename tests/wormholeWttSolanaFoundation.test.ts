import {
  AddressLookupTableAccount,
  Connection,
  MessageV0,
  PublicKey,
  VersionedTransaction
} from '@solana/web3.js'
import { TOKEN_PROGRAM_ID } from '@solana/spl-token'
import { contracts } from '@wormhole-foundation/sdk-base'
import { SolanaExecutorTokenBridge } from '@wormhole-foundation/sdk-solana-tokenbridge'
import { describe, expect, it } from 'vitest'

import { validateWttSolanaTransaction } from '../src/main/swap/wormholeWttSolanaTransaction'
import type { WormholeAutomaticAsset } from '../src/main/swap/wormholeAutomaticConfig'

const MESSAGE_BASE64 =
  'gAIAAQidqt/Kj2mxReK+c4NwDIWzZ89QNz0KqXQn1M9qLRlYN5gFXGvDZ7wOg4Q0l0THpM2d7bON+7L0YKzNf5AI9ioGzgEOYK/tsicXvWMZL1QUWj+WWjO7gtLHAp6yzh4ggmTxKMv4iQ8cGuhnjjb1pToGRr00Ux2uSzRSGPAAvU7NY8uMvH5jNSv/0rWmSnhvQdLyRGnREzlzbJ3tt571mw0ijh8Iw9ZYnHWdzwEdklceNtfvNOwHNTgjv9qp9WjPfF351unGJfaHk1s43fGYRmkSYuubJJkQIW8MR+PF/ZxI/Q04BchorVBT/V6D68GLvToInjgRxSPzGaa6nnenu8VWPHDXpDf0fem0pw10+oAFQ/L4+nwcsGMV+db8+GVVIQABBxcACwIDBAwFDQ4IAQ8JCgYQERITFBUWF80CRmU8fVvaOsxAQg8AAAAAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAKiWnz+Nl7PtidTi7Bm2sM/VBLISAAAAAAAAAAAAAAAAqJafP42Xs+2J1OLsGbawz9UEshL0ZvwAAAAAAKUAAABFUTAxpUAIAXlB7OloYjoN2O6QfisTNZb51unGJfaHk1s43fGYRmkSYuubJJkQIW8MR+PF/ZxI/QABAAIAAAAAanILRAAAAAAIHE7nAAAAAAqVgH8AAACrG3QVAAAAEP3D7yUAChS6fqlARykRKnKZ8bW1n8FiuAELCBXuJqvEzyGpKiMIhtFMsT7TP5BK+wwxfTXLs+6HD55Glt6gdg/wui6IehwhAAAAAQAAAAAAAAAAAAAAAAAJ6xAAAAAAAAAAAAAAAAAAAAAAATS6a1jH1AZpFFPojqjVORFMW+NXbaCDNzt8KIJII/AoAwsJDA0BBAUGCBANCgMPExES'

const LUT_ADDRESSES = [
  'tbr7Qje6qBzPwfM52csL5KFi8ps5c5vDyiVVBLYVdRf',
  'EBKa2jSJ8AZc7BRTRCi8NQCg3AyTppwNDuTv35Adiv5L',
  'A2b7xKeXvkCS2zQ29hZthXQwBCVd6GR1GtNwaPri5yNa',
  'wormDTUJ6AWPNvk59vGQbDvGJmqbDTdgWgAqcLBCgUb',
  'DapiQYH3BGonhN8cngWcXQ6SrqSm3cwysoznoHr6Sbsx',
  '7oPa2PHQdZmjSPqvpZN7MQxnC7Dcf3uL4oLqknGLk2S3',
  'GugU1tP7doLeTw9hQP51xRJyS8Da1fWxuiy2rVrnMD2m',
  'BCD75RNBHrJJpW4dXVagL5mPjzRLnVZq4YirJdjEYMV7',
  'Gv1KWf8DT1jKv5pKBmGaTmVszqa56Xn8YGx2Pg7i7qAk',
  'GF2ghkjwsR9CHkGk1RvuZrApPZGBZynxMm817VNi51Nf',
  'worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth',
  '2yVjuQwpsvdsrywzsJJVs9Ueh4zayyo5DYJbBNc3DDpn',
  '9bFNrXNb2WTx8fMHXCheaZqkLZ3YCCaiqTftHxeintHy',
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  '11111111111111111111111111111111',
  'SysvarC1ock11111111111111111111111111111111',
  'SysvarRent111111111111111111111111111111111',
  'execXUrAsMnqMmTHj5m7N1YQgsDz3cwGLYCYyuDRciV'
].map((address) => new PublicKey(address))

const lookupTable = new AddressLookupTableAccount({
  key: new PublicKey('4Yq5669xDsG2xeD45kA8p85wS9EaghrheAFtB1DectHM'),
  state: {
    deactivationSlot: 18_446_744_073_709_551_615n,
    lastExtendedSlot: 0,
    lastExtendedSlotStartIndex: 0,
    authority: undefined,
    addresses: LUT_ADDRESSES
  }
})

const sourceAsset = {
  optionId: 'usdt-solana',
  networkId: 'solana',
  chain: 'Solana',
  symbol: 'USDT',
  decimals: 6,
  token: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  native: false,
  canonicality: 'issuer-native'
} as const satisfies WormholeAutomaticAsset

const destinationAsset = {
  optionId: 'usdt-ethereum',
  networkId: 'ethereum',
  chain: 'Ethereum',
  symbol: 'USDT',
  decimals: 6,
  token: '0x1CDD2EaB61112697626F7b4bB0e23Da4FeBF7B7C',
  native: false,
  canonicality: 'third-party-bridge'
} as const satisfies WormholeAutomaticAsset

function fixture(): {
  transaction: VersionedTransaction
  connection: Connection
  protocol: SolanaExecutorTokenBridge<'Mainnet', 'Solana'>
} {
  const transaction = new VersionedTransaction(
    MessageV0.deserialize(Buffer.from(MESSAGE_BASE64, 'base64'))
  )
  const connection = new Connection('http://127.0.0.1:8899')
  connection.getAddressLookupTable = async () => ({
    context: { slot: 1 },
    value: lookupTable
  })
  connection.getAccountInfo = async () => ({
    data: Buffer.alloc(82),
    executable: false,
    lamports: 1,
    owner: TOKEN_PROGRAM_ID,
    rentEpoch: 0
  })
  const protocol = new SolanaExecutorTokenBridge(
    'Mainnet',
    'Solana',
    connection,
    {
      executorTokenBridge: contracts.executorTokenBridge.get('Mainnet', 'Solana'),
      executor: contracts.executor.get('Mainnet', 'Solana'),
      coreBridge: contracts.coreBridge.get('Mainnet', 'Solana'),
      tokenBridge: contracts.tokenBridge.get('Mainnet', 'Solana')
    } as never
  )
  protocol.getAddressLookupTable = async () => lookupTable
  return { transaction, connection, protocol }
}

const validation = {
  sourceAsset,
  destinationAsset,
  sourceAddress: 'BcU8a9ctXbLz6bsq2nK8EioyF8FmbzcF64p2cKpDrban',
  destinationAddress: '0x0000000000000000000000000000000000000001',
  amountInAtomic: 1_000_000n,
  quoteDeadline: '2026-08-04T15:54:44.000Z',
  auxiliarySigners: [
    new PublicKey('BERiG4HnzQDoexUJBYJ1d68tgVX2q8y3ioSesxQwHFgy')
  ]
} as const

describe('Wormhole WTT Solana source foundation', () => {
  it('accepts an official SDK-built exact Solana source fixture', async () => {
    const built = fixture()
    const result = await validateWttSolanaTransaction({
      ...validation,
      ...built
    })
    expect(result.protocolFeeLamports).toBeGreaterThan(0n)
    expect(result.sourceTokenAccount.toBase58()).toBe(
      'HEPLVP5a92zGEkknwG5UxAsYogB1LqSM7QxmeeQYbEhY'
    )
    expect(result.providerQuoteId).toMatch(/^0x[a-f0-9]{64}$/u)
  })

  it('rejects source-amount and destination-recipient tampering', async () => {
    const amountTamper = fixture()
    amountTamper.transaction.message.compiledInstructions[0].data[8] ^= 1
    await expect(
      validateWttSolanaTransaction({ ...validation, ...amountTamper })
    ).rejects.toThrow(/source intent/u)

    const recipientTamper = fixture()
    recipientTamper.transaction.message.compiledInstructions[0].data[51] ^= 1
    await expect(
      validateWttSolanaTransaction({ ...validation, ...recipientTamper })
    ).rejects.toThrow(/source intent/u)
  })
})
