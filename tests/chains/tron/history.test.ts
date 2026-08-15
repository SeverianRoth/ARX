import { describe, expect, it } from 'vitest'

import {
  parseTronHistoryBlock,
  TRC20_TRANSFER_TOPIC
} from '../../../src/main/chains/tron/history'
import type { TronTokenDefinition } from '../../../src/main/chains/tron/types'
import {
  TRON_RECIPIENT,
  TRON_SOURCE,
  TRON_VECTOR_NOW
} from './fixtures'

const TOKEN: TronTokenDefinition = {
  assetId: 'tron:trc20:test-usd',
  contractAddress: TRON_RECIPIENT.base58,
  name: 'Test USD',
  symbol: 'TUSD',
  decimals: 6,
  metadataPolicy: 'exact',
  issuer: 'test'
}

const TOKEN_RECIPIENT_HEX = '41dbd7c53729b3310e1843083000fa84abad996961'

function topic(addressHex: string): string {
  return addressHex.slice(2).padStart(64, '0')
}

describe('TRON Solidity-node block history parser', () => {
  it('parses TRX status and TRC-20 logs from an array-shaped receipt response', () => {
    const trxId = 'a'.repeat(64)
    const tokenId = 'b'.repeat(64)
    const block = {
      block_header: {
        raw_data: { number: '12345678901234567', timestamp: TRON_VECTOR_NOW }
      },
      transactions: [
        {
          txID: trxId,
          ret: [{ contractRet: 'SUCCESS' }],
          raw_data: {
            contract: [
              {
                type: 'TransferContract',
                parameter: {
                  value: {
                    owner_address: TRON_SOURCE.hex,
                    to_address: TRON_RECIPIENT.hex,
                    amount: '2000000'
                  }
                }
              }
            ]
          }
        },
        {
          txID: tokenId,
          ret: [{ contractRet: 'SUCCESS' }],
          raw_data: {
            contract: [
              {
                type: 'TriggerSmartContract',
                parameter: { value: {} }
              }
            ]
          }
        }
      ]
    }
    const receipts = [
      { id: trxId, result: 'FAILED' },
      {
        id: tokenId,
        result: 'SUCCESS',
        log: [
          {
            address: TRON_RECIPIENT.hex.slice(2),
            topics: [
              TRC20_TRANSFER_TOPIC,
              topic(TRON_SOURCE.hex),
              topic(TOKEN_RECIPIENT_HEX)
            ],
            data: '3e8'.padStart(64, '0')
          }
        ]
      }
    ]

    expect(
      parseTronHistoryBlock({
        block,
        receipts,
        accountAddress: TRON_SOURCE.base58,
        includeTrx: true,
        tokens: [TOKEN]
      })
    ).toEqual([
      expect.objectContaining({
        transactionId: trxId,
        status: 'failed',
        direction: 'sent',
        assetId: 'tron:trx',
        amountAtomic: '2000000',
        counterparty: TRON_RECIPIENT.base58,
        blockReference: '12345678901234567'
      }),
      expect.objectContaining({
        transactionId: tokenId,
        status: 'confirmed',
        direction: 'sent',
        assetId: TOKEN.assetId,
        amountAtomic: '1000',
        metadata: {
          contractAddress: TOKEN.contractAddress,
          logIndex: '0'
        }
      })
    ])
  })

  it('retains a failed TRC-20 call even when no Transfer log was emitted', () => {
    const transactionId = 'c'.repeat(64)
    const data = `a9059cbb${TOKEN_RECIPIENT_HEX.padStart(64, '0')}${'2a'.padStart(64, '0')}`
    const items = parseTronHistoryBlock({
      block: {
        block_header: {
          raw_data: { number: 9, timestamp: TRON_VECTOR_NOW }
        },
        transactions: [
          {
            txID: transactionId,
            ret: [{ contractRet: 'REVERT' }],
            raw_data: {
              contract: [
                {
                  type: 'TriggerSmartContract',
                  parameter: {
                    value: {
                      owner_address: TRON_SOURCE.hex,
                      contract_address: TRON_RECIPIENT.hex,
                      data
                    }
                  }
                }
              ]
            }
          }
        ]
      },
      receipts: { transactionInfo: [{ id: transactionId, result: 'FAILED' }] },
      accountAddress: TRON_SOURCE.base58,
      includeTrx: false,
      tokens: [TOKEN]
    })
    expect(items).toEqual([
      expect.objectContaining({
        id: `${transactionId}:failed-call`,
        status: 'failed',
        assetId: TOKEN.assetId,
        amountAtomic: '42'
      })
    ])
  })
})
