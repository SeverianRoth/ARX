import type { Connection } from '@solana/web3.js'
import type { TokenTransferFeeOpts } from '@chainlink/ccip-sdk/dist/chain.js'
import { EVMChain } from '@chainlink/ccip-sdk/dist/evm/index.js'
import USDCTokenPoolProxyV2Abi from '@chainlink/ccip-sdk/dist/evm/abi/USDCTokenPoolProxy_2_0.js'
import { encodeFinality } from '@chainlink/ccip-sdk/dist/extra-args.js'
import { networkInfo } from '@chainlink/ccip-sdk/dist/networks.js'
import { SolanaChain } from '@chainlink/ccip-sdk/dist/solana/index.js'
import { getAddress, Interface, toBeHex, type JsonRpcProvider } from 'ethers'

import type { NetworkTransport } from '../network/transport'
import { EVM_NETWORKS } from '../wallet/networkConfig'
import {
  getChainlinkCcipNetwork,
  type ChainlinkCcipNetworkId
} from './chainlinkCcipConfig'

const silentLogger = Object.freeze({
  debug: (..._args: unknown[]) => undefined,
  info: (..._args: unknown[]) => undefined,
  warn: (..._args: unknown[]) => undefined,
  error: (..._args: unknown[]) => undefined
})

const USDC_TOKEN_POOL_PROXY_V2 = new Interface(USDCTokenPoolProxyV2Abi)

type EvmTokenPoolConfig = Awaited<
  ReturnType<EVMChain['getTokenPoolConfig']>
>

/**
 * Compatibility wrapper for an upstream SDK 1.10.3 defect: current USDC v2
 * proxies can point at a CCV pool that intentionally has no typeAndVersion().
 * The official SDK reads the otherwise-unused metadata and rejects the whole
 * current-pool config. Read the same current proxy ABI directly and omit only
 * that unavailable historical metadata.
 */
class ArxChainlinkEvmChain extends EVMChain {
  override async getTokenPoolConfig(
    tokenPool: string,
    feeOpts?: TokenTransferFeeOpts
  ): Promise<EvmTokenPoolConfig> {
    const [, , typeAndVersion] = await this.typeAndVersion(tokenPool)
    if (typeAndVersion !== 'USDCTokenPoolProxy 2.0.0') {
      return await super.getTokenPoolConfig(tokenPool, feeOpts)
    }

    const staticResult = USDC_TOKEN_POOL_PROXY_V2.decodeFunctionResult(
      'getStaticConfig',
      await this.provider.call({
        to: getAddress(tokenPool),
        data: USDC_TOKEN_POOL_PROXY_V2.encodeFunctionData('getStaticConfig')
      })
    )
    const token = getAddress(String(staticResult.token ?? staticResult[0]))
    const router = getAddress(String(staticResult.router ?? staticResult[1]))
    let tokenTransferFeeConfig:
      | EvmTokenPoolConfig['tokenTransferFeeConfig']
      | undefined
    if (feeOpts) {
      const transferResult = USDC_TOKEN_POOL_PROXY_V2.decodeFunctionResult(
        'getTokenTransferFeeConfig',
        await this.provider.call({
          to: getAddress(tokenPool),
          data: USDC_TOKEN_POOL_PROXY_V2.encodeFunctionData(
            'getTokenTransferFeeConfig',
            [
              token,
              feeOpts.destChainSelector,
              toBeHex(encodeFinality(feeOpts.finality), 4),
              feeOpts.tokenArgs
            ]
          )
        })
      )[0]
      tokenTransferFeeConfig = {
        destGasOverhead: Number(transferResult.destGasOverhead),
        destBytesOverhead: Number(transferResult.destBytesOverhead),
        finalityFeeUSDCents: Number(transferResult.finalityFeeUSDCents),
        fastFinalityFeeUSDCents: Number(
          transferResult.fastFinalityFeeUSDCents
        ),
        finalityTransferFeeBps: Number(
          transferResult.finalityTransferFeeBps
        ),
        fastFinalityTransferFeeBps: Number(
          transferResult.fastFinalityTransferFeeBps
        ),
        isEnabled: Boolean(transferResult.isEnabled)
      }
    }
    return {
      token,
      router,
      typeAndVersion,
      ...(tokenTransferFeeConfig ? { tokenTransferFeeConfig } : {})
    }
  }
}

function context(transport: NetworkTransport) {
  return {
    apiClient: null as null,
    fetch: transport.fetch.bind(transport) as typeof fetch,
    logger: silentLogger
  }
}

export function createChainlinkCcipEvmChain(
  provider: JsonRpcProvider,
  networkId: Exclude<ChainlinkCcipNetworkId, 'solana'>,
  transport: NetworkTransport
): EVMChain {
  const configured = getChainlinkCcipNetwork(networkId)
  const network = networkInfo(EVM_NETWORKS[networkId].chainId)
  if (
    !configured ||
    configured.family !== 'evm' ||
    network.family !== 'EVM' ||
    network.chainSelector !== configured.chainSelector ||
    network.name !== configured.ccipNetworkName
  ) {
    throw new Error(`The CCIP SDK disagrees with the pinned ${networkId} directory`)
  }
  return new ArxChainlinkEvmChain(provider, network, context(transport))
}

export function createChainlinkCcipSolanaChain(
  connection: Connection,
  transport: NetworkTransport
): SolanaChain {
  const configured = getChainlinkCcipNetwork('solana')!
  const network = networkInfo(configured.ccipNetworkName)
  if (
    network.family !== 'SVM' ||
    network.chainSelector !== configured.chainSelector
  ) {
    throw new Error('The CCIP SDK disagrees with the pinned Solana directory')
  }
  return new SolanaChain(connection, network, context(transport))
}
