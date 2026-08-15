declare module '@stargatefinance/stg-evm-sdk-v2/deployed' {
  import type { InterfaceAbi } from 'ethers'

  interface StargateDeployedContract {
    readonly addresses: Readonly<Record<string, string | undefined>>
    readonly abis: Readonly<Record<string, InterfaceAbi | undefined>>
    readonly transactionHashes: Readonly<Record<string, string | undefined>>
  }

  export const contracts: Readonly<
    Record<string, StargateDeployedContract | undefined>
  >
  export const names: readonly string[]
}
