import type { TLSSocket } from 'node:tls'

import {
  encoding,
  serializeLayout,
  toChainId
} from '@wormhole-foundation/sdk-base'
import { relayInstructionsLayout } from '@wormhole-foundation/sdk-definitions'
import { describe, expect, it } from 'vitest'

import type { NetworkTransport } from '../src/main/network/transport'
import { getWormholeSdkRuntime } from '../src/main/swap/wormholeSdkRuntime'

const directReadOnlyTransport: NetworkTransport = {
  fetch: (input, init) => fetch(input, init),
  getEthersUrl: async () => {
    throw new Error('The live CCTP endpoint gate does not use EVM RPC')
  },
  connectTls: async (): Promise<TLSSocket> => {
    throw new Error('The live CCTP endpoint gate does not open raw sockets')
  }
}

describe.skipIf(process.env.ARX_CCTP_LIVE !== '1')(
  'Circle CCTP Executor mainnet read-only conformance',
  () => {
    it('admits Base to Solana and returns a signed execution quote', async () => {
      const runtime = await getWormholeSdkRuntime(directReadOnlyTransport)
      const capabilities = await runtime.getExecutorCapabilities()
      expect(capabilities[toChainId('Base')]?.requestPrefixes).toContain('ERC2')
      expect(capabilities[toChainId('Solana')]?.requestPrefixes).toContain(
        'ERC2'
      )
      const relayInstructions = serializeLayout(relayInstructionsLayout, {
        requests: [
          {
            request: {
              type: 'GasInstruction',
              gasLimit: 250_000n,
              msgValue: 0n
            }
          }
        ]
      })
      const quote = await runtime.getExecutorQuote(
        'Base',
        'Solana',
        encoding.hex.encode(relayInstructions, true)
      )
      expect(quote.signedQuote).toMatch(/^0x(?:[a-fA-F0-9]{2})+$/u)
      expect(BigInt(quote.estimatedCost)).toBeGreaterThan(0n)
    }, 30_000)
  }
)
