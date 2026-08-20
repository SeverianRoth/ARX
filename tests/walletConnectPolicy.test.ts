import { Interface, TypedDataEncoder } from 'ethers'
import type { ProposalTypes } from '@walletconnect/types'
import { describe, expect, it } from 'vitest'
import type { CustomEvmNetworkDefinition } from '../src/shared/assets'

import {
  findWalletConnectProposal,
  parseCaipEvmChainId,
  parseWalletConnectTypedData,
  proposalRequirements,
  parseWalletConnectTransaction
} from '../src/main/walletConnect/walletConnectService'
import { WALLETCONNECT_BUILT_IN_CHAINS } from '../src/main/walletConnect/walletConnectChains'

const FROM = '0x000000000000000000000000000000000000dEaD'
const TO = '0x2222222222222222222222222222222222222222'
const RECIPIENT = '0x3333333333333333333333333333333333333333'
const GNOSIS = Object.freeze({
  id: 'custom-evm-111111111111111111111111',
  name: 'Gnosis',
  rpcUrl: 'https://rpc.gnosischain.com',
  chainId: 100,
  nativeSymbol: 'xDAI',
  explorerUrl: 'https://gnosisscan.io',
  supportsEip1559: true,
  createdAt: '2026-08-19T00:00:00.000Z'
}) satisfies CustomEvmNetworkDefinition

describe('WalletConnect transaction admission', () => {
  it('decodes known calldata and replaces dApp nonce, gas, and fee fields', () => {
    const token = new Interface(['function transfer(address,uint256)'])
    const parsed = parseWalletConnectTransaction(
      [
        {
          from: FROM,
          to: TO,
          value: '0x0',
          data: token.encodeFunctionData('transfer', [RECIPIENT, 25n]),
          chainId: '0x1',
          nonce: '0x99',
          gas: '0xffff',
          maxFeePerGas: '0xffff'
        }
      ],
      'eip155:1'
    )

    expect(parsed.call).toMatchObject({
      to: TO,
      decodedAction: 'Unverified transfer-like contract call',
      selector: '0xa9059cbb'
    })
    expect(parsed.call.decodedDetails).toContain(`Recipient: ${RECIPIENT}`)
    expect(parsed.request.metadata.ignoredDappFields).toEqual([
      'gas limit',
      'gas price or fee caps',
      'nonce'
    ])
    expect(parsed.request.transaction).not.toHaveProperty('nonce')
    expect(parsed.request.transaction).not.toHaveProperty('gasLimit')
    expect(parsed.request.transaction).not.toHaveProperty('maxFeePerGas')
  })

  it('rejects deployments, conflicting calldata, unknown fields, and unsupported chains', () => {
    expect(() =>
      parseWalletConnectTransaction([{ from: FROM, value: '0x0' }], 'eip155:1')
    ).toThrow()
    expect(() =>
      parseWalletConnectTransaction(
        [{ from: FROM, to: TO, data: '0x12', input: '0x34' }],
        'eip155:1'
      )
    ).toThrow(/disagree/u)
    expect(() =>
      parseWalletConnectTransaction(
        [{ from: FROM, to: TO, dangerousUnknownField: true }],
        'eip155:1'
      )
    ).toThrow()
    expect(() =>
      parseWalletConnectTransaction([{ from: FROM, to: TO }], 'eip155:99999999')
    ).toThrow(/not enabled/u)
  })

  it('does not treat a four-byte selector match as verified contract identity', () => {
    const token = new Interface(['function approve(address,uint256)'])
    const parsed = parseWalletConnectTransaction(
      [
        {
          from: FROM,
          to: TO,
          data: token.encodeFunctionData('approve', [RECIPIENT, 25n])
        }
      ],
      'eip155:1'
    )

    expect(parsed.call.decodedAction).toBe(
      'Unverified approval-like contract call'
    )
    expect(parsed.call.decodedDetails[0]).toMatch(/interface is unverified/u)
  })

  it('admits a previously validated profile custom chain without accepting unknown chains', () => {
    expect(() => parseCaipEvmChainId('eip155:100')).toThrow(/not enabled/u)
    expect(parseCaipEvmChainId('eip155:100', [GNOSIS])).toMatchObject({
      chainId: 100,
      caipChainId: 'eip155:100',
      networkId: GNOSIS.id,
      networkName: 'Gnosis',
      customNetwork: GNOSIS
    })

    const parsed = parseWalletConnectTransaction(
      [{ from: FROM, to: TO, chainId: '0x64', data: '0x1234' }],
      'eip155:100',
      [GNOSIS]
    )
    expect(parsed.request.networkId).toBe(GNOSIS.id)
    expect(parsed.request.warnings).toContain(
      'Requested by a WalletConnect dApp on Gnosis.'
    )
  })
})

describe('WalletConnect typed-data review', () => {
  const types = {
    Mail: [
      { name: 'contents', type: 'string' }
    ]
  }
  const domain = {
    name: 'ARX test',
    version: '1',
    chainId: 1,
    verifyingContract: TO
  }
  const message = { contents: 'review exactly' }

  it('shows the actual EIP-712 digest and complete type definitions', () => {
    const parsed = parseWalletConnectTypedData(
      [
        FROM,
        {
          domain,
          types,
          primaryType: 'Mail',
          message
        }
      ],
      'eip155:1'
    )

    expect(parsed.presentation.payloadHash).toBe(
      TypedDataEncoder.hash(domain, types, message)
    )
    expect(parsed.presentation.types).toContain('contents')
  })

  it('rejects chainless and cross-chain typed data', () => {
    expect(() =>
      parseWalletConnectTypedData(
        [FROM, { domain: { name: 'chainless' }, types, primaryType: 'Mail', message }],
        'eip155:1'
      )
    ).toThrow(/bind the authorized session chain/u)
    expect(() =>
      parseWalletConnectTypedData(
        [FROM, { domain: { ...domain, chainId: 56 }, types, primaryType: 'Mail', message }],
        'eip155:1'
      )
    ).toThrow(/bind the authorized session chain/u)
  })

  it('binds EIP-712 review to a saved custom chain', () => {
    const gnosisDomain = { ...domain, chainId: GNOSIS.chainId }
    const parsed = parseWalletConnectTypedData(
      [
        FROM,
        {
          domain: gnosisDomain,
          types,
          primaryType: 'Mail',
          message
        }
      ],
      'eip155:100',
      [GNOSIS]
    )

    expect(parsed.presentation.payloadHash).toBe(
      TypedDataEncoder.hash(gnosisDomain, types, message)
    )
  })
})

describe('WalletConnect proposal lifecycle', () => {
  it('finds the JSON-RPC proposal ID in WalletKit getAll array results', () => {
    const proposals = [
      { id: 1_786_461_735_625 },
      { id: 1_786_461_736_004 }
    ] as unknown as ProposalTypes.Struct[]

    expect(findWalletConnectProposal(proposals, 1_786_461_736_004)).toBe(
      proposals[1]
    )
    expect(findWalletConnectProposal(proposals, 1_786_461_736_999)).toBeUndefined()
  })

  it('unions required and optional capabilities that share a namespace key', () => {
    const requirements = proposalRequirements({
      requiredNamespaces: {
        eip155: {
          chains: ['eip155:1'],
          methods: ['eth_sendTransaction'],
          events: ['accountsChanged']
        }
      },
      optionalNamespaces: {
        eip155: {
          chains: ['eip155:56'],
          methods: ['personal_sign'],
          events: ['chainChanged']
        }
      }
    } as unknown as ProposalTypes.Struct)

    expect(requirements).toMatchObject({
      chains: ['eip155:1', 'eip155:56'],
      methods: ['eth_sendTransaction', 'personal_sign'],
      events: ['accountsChanged', 'chainChanged']
    })
  })

  it('supports required custom chains only when they are saved in the bound profile', () => {
    const proposal = {
      requiredNamespaces: {
        eip155: {
          chains: ['eip155:100'],
          methods: ['eth_signTypedData_v4'],
          events: ['accountsChanged']
        }
      },
      optionalNamespaces: {}
    } as unknown as ProposalTypes.Struct

    expect(proposalRequirements(proposal).unsupportedReason).toMatch(
      /not enabled/u
    )
    expect(proposalRequirements(proposal, [GNOSIS])).toMatchObject({
      chains: ['eip155:100'],
      methods: ['eth_signTypedData_v4'],
      events: ['accountsChanged']
    })
    expect(
      proposalRequirements(proposal, [GNOSIS]).unsupportedReason
    ).toBeUndefined()
  })

  it('binds every built-in public non-EVM chain without advertising unimplemented signers', () => {
    expect(WALLETCONNECT_BUILT_IN_CHAINS.map((chain) => chain.networkId)).toEqual(
      expect.arrayContaining([
        'solana',
        'bitcoin-taproot',
        'ton-mainnet',
        'tron-mainnet',
        'sui-mainnet',
        'aptos-mainnet',
        'stellar-mainnet',
        'xrp-mainnet',
        'thorchain-mainnet',
        'mayachain-mainnet',
        'dogecoin-mainnet',
        'litecoin-mainnet',
        'bitcoin-cash-mainnet',
        'monero-mainnet',
        'zcash-mainnet'
      ])
    )
    const solana = proposalRequirements({
      requiredNamespaces: {
        solana: {
          chains: ['solana:5eykt4UsFv8NJdTREpY1vzqKqZKvdp'],
          methods: ['solana_signTransaction'],
          events: ['accountsChanged']
        }
      },
      optionalNamespaces: {}
    } as unknown as ProposalTypes.Struct)
    expect(solana.unsupportedReason).toBeUndefined()

    const unsafeTonClaim = proposalRequirements({
      requiredNamespaces: {
        ton: {
          chains: ['ton:-239'],
          methods: ['ton_sendMessage'],
          events: []
        }
      },
      optionalNamespaces: {}
    } as unknown as ProposalTypes.Struct)
    expect(unsafeTonClaim.unsupportedReason).toMatch(/not supported/u)
  })
})
