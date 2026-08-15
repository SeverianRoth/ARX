import { getAddress } from 'ethers'

/**
 * Minimal generated port of LayerZero Labs' official lz-address-book registry.
 *
 * Upstream: https://github.com/LayerZero-Labs/lz-address-book
 * Commit: 7c800d680072ae6cc50edf95711fa601974a4a70
 * Source: src/generated/LZWorkers.sol
 * License: MIT
 *
 * Only the three DVN operators used by Stargate V2 TokenMessaging on ARX's
 * supported EVM pool mesh are bundled. Unknown or newly configured DVNs fail
 * closed until this pinned registry is deliberately refreshed.
 */
const DVNS = Object.freeze({
  30101: Object.freeze({
    Canary: '0xa4fE5A5B9A846458a70Cd0748228aED3bF65c2cd',
    'LayerZero Labs': '0x589dEDbD617e0CBcB916A9223F4d1300c294236b',
    Nethermind: '0xa59BA433ac34D2927232918Ef5B2eaAfcF130BA5'
  }),
  30102: Object.freeze({
    Canary: '0xfA9bA83C102283958B997Adc8B44ED3A3CdB5dDa',
    'LayerZero Labs': '0xfD6865c841c2d64565562fCc7e05e619A30615f0',
    Nethermind: '0x31F748a368a893Bdb5aBB67ec95F232507601A73'
  }),
  30106: Object.freeze({
    Canary: '0xcC49E6fca014c77E1Eb604351cc1E08C84511760',
    'LayerZero Labs': '0x962F502A63F5FBeB44DC9ab932122648E8352959',
    Nethermind: '0xa59BA433ac34D2927232918Ef5B2eaAfcF130BA5'
  }),
  30109: Object.freeze({
    Canary: '0x13feb7234Ff60A97af04477d6421415766753Ba3',
    'LayerZero Labs': '0x23DE2FE932d9043291f870324B74F820e11dc81A',
    Nethermind: '0x31F748a368a893Bdb5aBB67ec95F232507601A73'
  }),
  30110: Object.freeze({
    Canary: '0xf2E380c90e6c09721297526dbC74f870e114dfCb',
    'LayerZero Labs': '0x2f55C492897526677C5B68fb199ea31E2c126416',
    Nethermind: '0xa7b5189bcA84Cd304D8553977c7C614329750d99'
  }),
  30111: Object.freeze({
    Canary: '0x5b6735c66d97479cCD18294fc96B3084EcB2fa3f',
    'LayerZero Labs': '0x6A02D83e8d433304bba74EF1c427913958187142',
    Nethermind: '0xa7b5189bcA84Cd304D8553977c7C614329750d99'
  }),
  30184: Object.freeze({
    Canary: '0x554833698Ae0FB22ECC90B01222903fD62CA4B47',
    'LayerZero Labs': '0x9e059a54699a285714207b43B055483E78FAac25',
    Nethermind: '0xcd37CA043f8479064e10635020c65FfC005d36f6'
  })
} as const)

export type StargateV2DvnProvider =
  | 'Canary'
  | 'LayerZero Labs'
  | 'Nethermind'

export const STARGATE_V2_DVN_REGISTRY_REVISION =
  '7c800d680072ae6cc50edf95711fa601974a4a70' as const

export function resolveStargateV2DvnProviders(
  endpointId: number,
  addresses: readonly string[]
): readonly StargateV2DvnProvider[] {
  const registry = DVNS[endpointId as keyof typeof DVNS]
  if (!registry) {
    throw new Error('LayerZero DVN registry has no pinned entry for this endpoint')
  }
  const reverse = new Map<string, StargateV2DvnProvider>(
    Object.entries(registry).map(([provider, address]) => [
      getAddress(address).toLowerCase(),
      provider as StargateV2DvnProvider
    ])
  )
  const providers = addresses.map((address) => {
    const provider = reverse.get(getAddress(address).toLowerCase())
    if (!provider) {
      throw new Error(
        'Stargate V2 uses a DVN absent from the pinned official registry'
      )
    }
    return provider
  })
  if (new Set(providers).size !== providers.length) {
    throw new Error('Stargate V2 DVN policy repeats the same operator')
  }
  return Object.freeze(providers)
}
