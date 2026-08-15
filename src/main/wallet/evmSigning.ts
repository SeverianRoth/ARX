import {
  hexlify,
  Wallet,
  type BytesLike,
  type TransactionRequest
} from 'ethers'

export interface EvmSigningNetwork {
  readonly chainId: number
  readonly name: string
}

export function assertEvmTransactionChainId(
  network: EvmSigningNetwork,
  transaction: TransactionRequest
): void {
  if (transaction.chainId === null || transaction.chainId === undefined) {
    throw new Error('EVM transactions must include an explicit chain ID')
  }

  let chainId: bigint
  try {
    chainId = BigInt(transaction.chainId)
  } catch {
    throw new Error('The EVM transaction contains an invalid chain ID')
  }

  if (chainId !== BigInt(network.chainId)) {
    throw new Error(
      `EVM transaction chain ID does not match ${network.name}`
    )
  }
}

export async function signEvmTransaction(
  network: EvmSigningNetwork,
  transaction: TransactionRequest,
  privateKey: BytesLike
): Promise<string> {
  assertEvmTransactionChainId(network, transaction)
  const signer = new Wallet(hexlify(privateKey))
  return signer.signTransaction(transaction)
}
