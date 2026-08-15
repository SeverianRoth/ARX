import type {
  UtxoAddressType,
  UtxoSighashMode
} from '../../../src/main/chains/utxo/types'

export interface SigningVector {
  name: string
  chainId: string
  networkId: string
  transactionVersion: number
  sighashMode: UtxoSighashMode
  sighashType: number
  privateKeyHex: string
  derivationPath: string
  input: {
    txid: string
    vout: number
    valueAtomic: string
    scriptPubKeyHex: string
    addressType: UtxoAddressType
    sequence: number
  }
  outputs: readonly {
    valueAtomic: string
    scriptPubKeyHex: string
  }[]
  expectedSignedHex: string
  expectedTxid: string
}

/**
 * Deterministic, never-funded test keys and fictitious outpoints. Expected
 * bytes are generated independently by reference/generate_vectors.py using
 * manual serialization/hash preimages and libsecp256k1 via coincurve.
 */
export const SIGNING_VECTORS: readonly SigningVector[] = Object.freeze([
  {
    name: 'dogecoin-legacy-never-funded',
    chainId: 'dogecoin',
    networkId: 'dogecoin-mainnet',
    transactionVersion: 1,
    sighashMode: 'legacy',
    sighashType: 1,
    privateKeyHex:
      'bb7a75e5c107d92c5e7676f71d1ae60a94c5a8f0eae7732a489e7a89a07b8bfa',
    derivationPath: "m/44'/3'/0'/0/0",
    input: {
      txid: 'dd646a2c215f2d9cfa45d3da816b6571c83ba0bb9006b1523e3a8fbb7d03ef13',
      vout: 7,
      valueAtomic: '5000000000',
      scriptPubKeyHex: '76a9144e88a9e70d0377ddf4fbe2a1a1d50d14d7a5530b88ac',
      addressType: 'legacy',
      sequence: 0xffff_ffff
    },
    outputs: [
      {
        valueAtomic: '1250000000',
        scriptPubKeyHex: '76a914bcf3a6d5ed14bfc89c733f83c9aade73a36ec5d588ac'
      },
      {
        valueAtomic: '3749000000',
        scriptPubKeyHex: '76a9146ba794a140af70124908836041e06f1c3ab6f29788ac'
      }
    ],
    expectedSignedHex:
      '010000000113ef037dbb8f3a3e52b10690bba03bc871656b81dad345fa9c2d5f212c6a64dd070000006b4830450221008066f5dfc890f877ca206d261785bf2eedbbcc13db98520baad41dca2a48ed530220739cb77da0a8da0ddad46dc2a79a753b776ee87c7a734cc8cbc5ea08d72317c30121021db4c7a2e8ad8abaf3832308fc94775ec065b313347516930907cf07ceafa7d0ffffffff02807c814a000000001976a914bcf3a6d5ed14bfc89c733f83c9aade73a36ec5d588ac403375df000000001976a9146ba794a140af70124908836041e06f1c3ab6f29788ac00000000',
    expectedTxid: '531bbc15d5c26d639433f34ab7ea0b9e2bdeaae7e588b479b77657479d4ac1f0'
  },
  {
    name: 'litecoin-legacy-never-funded',
    chainId: 'litecoin',
    networkId: 'litecoin-mainnet',
    transactionVersion: 1,
    sighashMode: 'legacy',
    sighashType: 1,
    privateKeyHex:
      'be524d399df827a3b47ef9f98594ae110ef253b19b040c9a25504b2a1e80058b',
    derivationPath: "m/44'/2'/0'/0/0",
    input: {
      txid: 'b44ac13adfce1120fe0748454bea7306873c316fe9251184756c953e82c05234',
      vout: 7,
      valueAtomic: '8000000',
      scriptPubKeyHex: '76a9141c8824ce6541ffa439aa2513d462c7bb01e537e188ac',
      addressType: 'legacy',
      sequence: 0xffff_fffe
    },
    outputs: [
      {
        valueAtomic: '3000000',
        scriptPubKeyHex: '76a9144d1a5afbf067763f0183f64c3f545a2dae2d24ec88ac'
      },
      {
        valueAtomic: '4997000',
        scriptPubKeyHex: '76a914dbb7eb9f8beb97dfc230cde4069ae249fdcbc95d88ac'
      }
    ],
    expectedSignedHex:
      '01000000013452c0823e956c75841125e96f313c870673ea4b454807fe2011cedf3ac14ab4070000006a47304402207fbbca685729653baea8a2a43b78b6b0a148b324468afb7cde9392173824355b0220133ae70d02e14e19eb997f2ba79f20a5065fceefe73a78f135a59962bddfa080012103a82f4c42750f638c26b6c4f8c52e2c1e4035afdfaea640395525fa8095ff966ffeffffff02c0c62d00000000001976a9144d1a5afbf067763f0183f64c3f545a2dae2d24ec88ac883f4c00000000001976a914dbb7eb9f8beb97dfc230cde4069ae249fdcbc95d88ac00000000',
    expectedTxid: 'c644bfaf0e83b2a687ff4a14f4f288b33c7a8993583a5d03b7737a73f0806a9e'
  },
  {
    name: 'litecoin-nested-segwit-rbf-never-funded',
    chainId: 'litecoin',
    networkId: 'litecoin-mainnet',
    transactionVersion: 1,
    sighashMode: 'legacy',
    sighashType: 1,
    privateKeyHex:
      'e8aabe62c4283f50df9a7c47e23532dd7146dae2e023fe3cb1781aef1eb55da7',
    derivationPath: "m/49'/2'/0'/0/0",
    input: {
      txid: 'e8b438a5655cec8b3e5965d15ecc80230a456c9a5ddd761f774763d0eac9105f',
      vout: 7,
      valueAtomic: '9000000',
      scriptPubKeyHex: 'a91449045e259716993c07f181402a380c6f8186fda987',
      addressType: 'nested-segwit',
      sequence: 0xffff_fffd
    },
    outputs: [
      {
        valueAtomic: '4000000',
        scriptPubKeyHex: '76a9146e75930c8c9a82da1f7b0ec4a95d404d8b267a2188ac'
      },
      {
        valueAtomic: '4997500',
        scriptPubKeyHex: '76a9141ff6b486f25ab6a0800bcb0f0bdd7880a269be7188ac'
      }
    ],
    expectedSignedHex:
      '010000000001015f10c9ead06347771f76dd5d9a6c450a2380cc5ed165593e8bec5c65a538b4e8070000001716001484d5a4383efcb7f1cd536478e9a6087e4f608bb9fdffffff0200093d00000000001976a9146e75930c8c9a82da1f7b0ec4a95d404d8b267a2188ac7c414c00000000001976a9141ff6b486f25ab6a0800bcb0f0bdd7880a269be7188ac02483045022100a007626658e94c74869b79bd4053007ce3402ed92af72c9438e329c0dc9755ab02202cfd8818e2818f6b76524740530c52a9af45283bdbef17597f523069f3e8215601210258e3e3c3b99e6d221415f67708a10d316fbbcb0e0d5edcd167da1f98c7707d2b00000000',
    expectedTxid: 'e6ae03261a45e27357ecb3ba5689a644ad7afa8eb323a625981dbeb561953f15'
  },
  {
    name: 'litecoin-native-segwit-never-funded',
    chainId: 'litecoin',
    networkId: 'litecoin-mainnet',
    transactionVersion: 1,
    sighashMode: 'legacy',
    sighashType: 1,
    privateKeyHex:
      '88609f75d8b891590709b22e729b1be841b41b8ed55b1349c8fb43e2daa21b0a',
    derivationPath: "m/84'/2'/0'/0/0",
    input: {
      txid: '4774aca2ebd29c8b3226a3257b8915bc3ea16779ab850841d5f11c9c63ac010f',
      vout: 7,
      valueAtomic: '10000000',
      scriptPubKeyHex: '0014cd1381644abbec95b1c513ecf3259f89dc80d400',
      addressType: 'native-segwit',
      sequence: 0xffff_fffe
    },
    outputs: [
      {
        valueAtomic: '5000000',
        scriptPubKeyHex: '00145e1e738d13e1df2599a050e0c381b54e69318926'
      },
      {
        valueAtomic: '4998000',
        scriptPubKeyHex: '0014d20f3bd3fc27e2e427876d2ec6991997a20f14e5'
      }
    ],
    expectedSignedHex:
      '010000000001010f01ac639c1cf1d5410885ab7967a13ebc15897b25a326328b9cd2eba2ac74470700000000feffffff02404b4c00000000001600145e1e738d13e1df2599a050e0c381b54e6931892670434c0000000000160014d20f3bd3fc27e2e427876d2ec6991997a20f14e502473044022037329a40f29730a2f55673cf0c637b6a21761b58177ca3805dba7d20c420659e02203f979d89d2a6c4e85292620b64f02c50da8c281ef6eaef130e4f25d9a40de52e012103b7070b86f57a15cb565f06faf5b1f9d41c0748680b5bfebd50f850f91f574c6e00000000',
    expectedTxid: 'e06d1de07f0a9163fc0cca1f4e7ad73a4036a791a6be13533208956b80ae1c7b'
  },
  {
    name: 'bitcoin-cash-forkid-never-funded',
    chainId: 'bitcoin-cash',
    networkId: 'bitcoin-cash-mainnet',
    transactionVersion: 1,
    sighashMode: 'forkid',
    sighashType: 0x41,
    privateKeyHex:
      '2730079f2a908691284221fbebe56495bb3e0634f4918b56127352b19e197b6f',
    derivationPath: "m/44'/145'/0'/0/0",
    input: {
      txid: 'fee7938a2d593146237641153692990408f569b4290b667ddbb19fc98deca8c3',
      vout: 7,
      valueAtomic: '7000000',
      scriptPubKeyHex: '76a91419cb35a845158b3cef387e93c4124db27e7ef7fc88ac',
      addressType: 'legacy',
      sequence: 0xffff_ffff
    },
    outputs: [
      {
        valueAtomic: '2000000',
        scriptPubKeyHex: '76a914667ca00b1a484096c6595e302acc698bd4b14b4988ac'
      },
      {
        valueAtomic: '4999000',
        scriptPubKeyHex: '76a9148da21a64d48499263e6588aaa3d165341bcf491188ac'
      }
    ],
    expectedSignedHex:
      '0100000001c3a8ec8dc99fb1db7d660b29b469f50804999236154176234631592d8a93e7fe070000006b483045022100abf7808a2093572b9c95adb8c2df4a59778e1dee0e229faad3d28631789c6eb002202fa1be9ce616150450c3fe7873ee546a66db9cfabbf0b0ded0176065e16d5573412103171c9ff88afb6055fa1386d9b961685b2149cfe2a5f3f0546521c0373732681affffffff0280841e00000000001976a914667ca00b1a484096c6595e302acc698bd4b14b4988ac58474c00000000001976a9148da21a64d48499263e6588aaa3d165341bcf491188ac00000000',
    expectedTxid: '261861366d743c4d27a2efa0f4048b79ced148ac4e75adedfedc08cfd4bff025'
  }
])
