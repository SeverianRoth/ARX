export const TRON_VECTOR_NOW = 1_539_295_479_000

export const TRON_SOURCE = Object.freeze({
  base58: 'TJRyWwFs9wTFGZg3JbrVriFbNfCug5tDeC',
  hex: '415cd0fb0ab3ce40f3051414c604b27756e69e43db',
  publicKey:
    '041f3ea174cafbe4e8f21893d0c4604ff79e2539c91fd2419e0b347a61a5020a06ff413d68cf6705b4ecfd1a9db131cff54bb614f8cbf6367f46c250267e541b49'
})

export const TRON_RECIPIENT = Object.freeze({
  base58: 'THRF3GuPnvvPzKoaT8pJex5XHmo8NNbCb3',
  hex: '4151b5659b685047f35498f763dce619c4720d2aa7',
  publicKey:
    '048ba5be3a7b61e47a4d26427e053d71991cd6dac589d5026e6002823aaaf06d49b71ac747111ddd4964165571ae34a8a92a9af8c5d84610492cf9cb29f62c45c0'
})

export const TRON_THIRD_ADDRESS = Object.freeze({
  base58: 'TQLCsShbQNXMTVCjprY64qZmEA4rBarpQp',
  hex: '419d8a62f656a8d1615c1294fd71e9cfb3e4855a4f',
  publicKey:
    '044bc2a31265153f07e70e0bab08724e6b85e217f8cd628ceb62974247bb493382ce28cab79ad7119ee1ad3ebcdb98a16805211530ecc6cfefa1b88e6dff99232a'
})

export const TRON_USDT = Object.freeze({
  base58: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  hex: '41a614f803b6fd780986a42c78ec9c7f77e6ded13c'
})

export const TRON_TRANSACTION_RECIPIENT = Object.freeze({
  base58: 'THTR75o8xXAgCTQqpiot2AFRAjvW1tSbVV',
  hex: '41521ea197907927725ef36d70f25f850d1659c7c7'
})

export const TRX_TRANSACTION_ID =
  'dc6f6d9325ee44ab3c00528472be16e1572ab076aa161ccd12515029869d0451'

export const TRX_RAW_DATA_HEX =
  '0a027b3b2208b21ace8d6ac20e7e40d8abb9bae62c5a67080112630a2d747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e5472616e73666572436f6e747261637412320a15415cd0fb0ab3ce40f3051414c604b27756e69e43db121541521ea197907927725ef36d70f25f850d1659c7c71880897a70d889a4a9e62c'

export const TRX_SIGNATURE =
  'ede769f6df28aefe6a846be169958c155e23e7e5c9621d2e8dce1719b4d952b63e8a8bf9f00e41204ac1bf69b1a663dacdf764367e48e4a5afcd6b055a747fb200'

export const TRX_RAW_DATA = Object.freeze({
  contract: [
    {
      parameter: {
        type_url: 'type.googleapis.com/protocol.TransferContract',
        value: {
          amount: 2_000_000,
          owner_address: TRON_SOURCE.hex,
          to_address: TRON_TRANSACTION_RECIPIENT.hex
        }
      },
      type: 'TransferContract'
    }
  ],
  expiration: 1_539_331_479_000,
  ref_block_bytes: '7b3b',
  ref_block_hash: 'b21ace8d6ac20e7e',
  timestamp: TRON_VECTOR_NOW
})

export function unsignedTrxTransaction(): Record<string, unknown> {
  return {
    raw_data: structuredClone(TRX_RAW_DATA),
    raw_data_hex: TRX_RAW_DATA_HEX,
    txID: TRX_TRANSACTION_ID,
    visible: false
  }
}

export function signedTrxTransaction(): Record<string, unknown> {
  return {
    raw_data: structuredClone(TRX_RAW_DATA),
    raw_data_hex: TRX_RAW_DATA_HEX,
    signature: [TRX_SIGNATURE],
    txID: TRX_TRANSACTION_ID
  }
}

export function jsonResponse(value: unknown): {
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
} {
  return {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value)
  }
}
