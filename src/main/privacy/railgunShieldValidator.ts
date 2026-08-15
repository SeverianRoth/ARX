import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { getAddress, Interface, ZeroHash } from 'ethers'

import {
  RAILGUN_ETHEREUM_CHAIN_ID,
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  type RailgunPreparedShield
} from './railgunProtocol'
import { validateRailgunRuntimeDirectory } from './railgunRuntime'
import {
  ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
  ARX_RAILGUN_TREASURY_ADDRESS,
  proportionalFeeAtomic
} from '../../shared/arxFees'

interface DecodedTuple {
  readonly [key: string]: unknown
  readonly [index: number]: unknown
  readonly length: number
}

function tuple(value: unknown, name: string): DecodedTuple {
  if (!value || typeof value !== 'object' || typeof Reflect.get(value, 'length') !== 'number') {
    throw new Error(`RAILGUN shield ${name} tuple is invalid`)
  }
  return value as DecodedTuple
}

function member(value: DecodedTuple, name: string, index: number): unknown {
  return Reflect.get(value, name) ?? value[index]
}

function assertNonzeroBytes32(value: unknown, label: string): void {
  if (
    typeof value !== 'string' ||
    !/^0x[a-fA-F0-9]{64}$/u.test(value) ||
    value.toLowerCase() === ZeroHash
  ) {
    throw new Error(`RAILGUN shield ${label} is invalid`)
  }
}

export interface VerifiedRailgunShield {
  readonly functionName: 'shield'
  readonly contract: string
  readonly tokenAddress: string
  readonly amountAtomic: string
  readonly requestCount: 2
  readonly automaticUnshield: false
}

interface OfficialRailgunShieldVerifier {
  readonly ByteUtils: {
    hexToBytes(value: string): Uint8Array
  }
  readonly RailgunEngine: {
    decodeAddress(value: string): {
      readonly masterPublicKey: bigint
      readonly viewingPublicKey: Uint8Array
    }
  }
  readonly ShieldNote: {
    getShieldPrivateKeySignatureMessage(): string
    decryptRandom(
      encryptedBundle: readonly [string, string, string],
      sharedKey: Uint8Array
    ): string
    getNotePublicKey(masterPublicKey: bigint, random: string): bigint
  }
  readonly getPublicViewingKey: (privateKey: Uint8Array) => Promise<Uint8Array>
  readonly getSharedSymmetricKey: (
    privateKey: Uint8Array,
    publicKey: Uint8Array
  ) => Promise<Uint8Array | undefined>
}

export class RailgunShieldValidator {
  readonly #interface: Interface
  readonly #official: OfficialRailgunShieldVerifier

  private constructor(
    contractInterface: Interface,
    official: OfficialRailgunShieldVerifier
  ) {
    this.#interface = contractInterface
    this.#official = official
  }

  static async create(runtimeDirectory: string): Promise<RailgunShieldValidator> {
    const runtime = await validateRailgunRuntimeDirectory(runtimeDirectory)
    const abiPath = join(
      runtime.directory,
      'node_modules',
      '@railgun-community',
      'engine',
      'dist',
      'abi',
      'V2.1',
      'RailgunSmartWallet.json'
    )
    const abi = JSON.parse(await readFile(abiPath, 'utf8')) as unknown
    if (!Array.isArray(abi)) throw new Error('Official RAILGUN V2 ABI is invalid')
    const engine = runtime.require('@railgun-community/engine') as Omit<
      OfficialRailgunShieldVerifier,
      'getSharedSymmetricKey'
    >
    const keyUtilities = runtime.require(
      join(
        runtime.directory,
        'node_modules',
        '@railgun-community',
        'engine',
        'dist',
        'utils',
        'keys-utils.js'
      )
    ) as Pick<OfficialRailgunShieldVerifier, 'getSharedSymmetricKey'>
    return new RailgunShieldValidator(new Interface(abi), {
      ...engine,
      getSharedSymmetricKey: keyUtilities.getSharedSymmetricKey
    })
  }

  async validate(
    prepared: RailgunPreparedShield,
    expected: {
      readonly amountAtomic: string
      readonly asset?: '0zk-usdt' | '0zk-weth'
      readonly railgunAddress: string
      readonly shieldPrivateKey: string
    }
  ): Promise<VerifiedRailgunShield> {
    const transaction = prepared.transaction
    if (transaction.chainId !== RAILGUN_ETHEREUM_CHAIN_ID) {
      throw new Error('RAILGUN shield transaction is on the wrong chain')
    }
    if (
      getAddress(transaction.to) !== getAddress(RAILGUN_ETHEREUM_PROXY_ADDRESS)
    ) {
      throw new Error('RAILGUN shield transaction targets the wrong contract')
    }
    if (BigInt(transaction.value) !== 0n) {
      throw new Error('ERC-20 shield transaction must not transfer native ETH value')
    }
    const expectedToken = expected.asset === '0zk-weth'
      ? RAILGUN_ETHEREUM_WETH_ADDRESS
      : RAILGUN_ETHEREUM_USDT_ADDRESS
    const totalAmount = BigInt(expected.amountAtomic)
    const treasuryAmount = proportionalFeeAtomic(
      totalAmount,
      ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS
    )
    const userAmount = totalAmount - treasuryAmount
    if (
      prepared.recipientRailgunAddress !== expected.railgunAddress ||
      prepared.treasuryRailgunAddress !== ARX_RAILGUN_TREASURY_ADDRESS ||
      getAddress(prepared.tokenAddress) !== getAddress(expectedToken) ||
      prepared.amountAtomic !== expected.amountAtomic ||
      BigInt(prepared.userAmountAtomic) !== userAmount ||
      BigInt(prepared.treasuryAmountAtomic) !== treasuryAmount
    ) {
      throw new Error('RAILGUN shield preparation metadata does not match intent')
    }
    const parsed = this.#interface.parseTransaction({
      data: transaction.data,
      value: transaction.value
    })
    if (!parsed || parsed.name !== 'shield') {
      throw new Error('RAILGUN transaction is not an isolated shield call')
    }
    const requests = tuple(parsed.args[0], 'requests')
    if (requests.length !== 2) {
      throw new Error('RAILGUN ERC-20 shield must contain exactly two requests')
    }
    const expectedRequests = [
      { railgunAddress: expected.railgunAddress, amount: userAmount },
      {
        railgunAddress: ARX_RAILGUN_TREASURY_ADDRESS,
        amount: treasuryAmount
      }
    ] as const
    for (let index = 0; index < expectedRequests.length; index += 1) {
      const expectedRequest = expectedRequests[index]
      const request = tuple(requests[index], `request ${index + 1}`)
      const preimage = tuple(member(request, 'preimage', 0), 'preimage')
      const token = tuple(member(preimage, 'token', 1), 'token')
      if (BigInt(String(member(token, 'tokenType', 0))) !== 0n) {
        throw new Error('RAILGUN shield request is not ERC-20')
      }
      if (
        getAddress(String(member(token, 'tokenAddress', 1))) !==
        getAddress(expectedToken)
      ) {
        throw new Error('RAILGUN shield request token differs from review')
      }
      if (BigInt(String(member(token, 'tokenSubID', 2))) !== 0n) {
        throw new Error('RAILGUN ERC-20 shield has a nonzero token sub-ID')
      }
      if (
        BigInt(String(member(preimage, 'value', 2))) !==
        expectedRequest.amount
      ) {
        throw new Error('RAILGUN shield request amount does not match intent')
      }
      assertNonzeroBytes32(member(preimage, 'npk', 0), 'note public key')
      const ciphertext = tuple(member(request, 'ciphertext', 1), 'ciphertext')
      const encryptedBundle = tuple(
        member(ciphertext, 'encryptedBundle', 0),
        'encrypted bundle'
      )
      if (encryptedBundle.length !== 3) {
        throw new Error('RAILGUN shield encrypted bundle is incomplete')
      }
      const encryptedBundleValues: [string, string, string] = [
        String(encryptedBundle[0]),
        String(encryptedBundle[1]),
        String(encryptedBundle[2])
      ]
      for (const value of encryptedBundleValues) {
        assertNonzeroBytes32(value, 'encrypted bundle item')
      }
      const shieldKey = String(member(ciphertext, 'shieldKey', 1))
      assertNonzeroBytes32(shieldKey, 'shield key')
      await this.#assertRecipientBinding({
        railgunAddress: expectedRequest.railgunAddress,
        shieldPrivateKey: expected.shieldPrivateKey,
        encryptedBundle: encryptedBundleValues,
        shieldKey,
        notePublicKey: String(member(preimage, 'npk', 0))
      })
    }
    return {
      functionName: 'shield',
      contract: getAddress(transaction.to),
      tokenAddress: getAddress(expectedToken),
      amountAtomic: BigInt(expected.amountAtomic).toString(),
      requestCount: 2,
      automaticUnshield: false
    }
  }

  assertShieldSignatureMessage(message: string): void {
    if (message !== this.#official.ShieldNote.getShieldPrivateKeySignatureMessage()) {
      throw new Error('RAILGUN shield authorization message is invalid')
    }
  }

  async #assertRecipientBinding(input: {
    readonly railgunAddress: string
    readonly shieldPrivateKey: string
    readonly encryptedBundle: readonly [string, string, string]
    readonly shieldKey: string
    readonly notePublicKey: string
  }): Promise<void> {
    if (!/^0x[a-fA-F0-9]{64}$/u.test(input.shieldPrivateKey)) {
      throw new Error('RAILGUN shield private key is invalid')
    }
    const privateKey = this.#official.ByteUtils.hexToBytes(
      input.shieldPrivateKey
    )
    let sharedKey: Uint8Array | undefined
    try {
      const address = this.#official.RailgunEngine.decodeAddress(
        input.railgunAddress
      )
      const expectedShieldKey = await this.#official.getPublicViewingKey(
        privateKey
      )
      if (
        Buffer.from(expectedShieldKey).toString('hex') !==
        input.shieldKey.slice(2).toLowerCase()
      ) {
        throw new Error('RAILGUN shield key does not match its authorization')
      }
      sharedKey = await this.#official.getSharedSymmetricKey(
        privateKey,
        address.viewingPublicKey
      )
      if (!sharedKey) {
        throw new Error('RAILGUN shield recipient could not be authenticated')
      }
      const random = this.#official.ShieldNote.decryptRandom(
        input.encryptedBundle,
        sharedKey
      )
      const expectedNotePublicKey = this.#official.ShieldNote.getNotePublicKey(
        address.masterPublicKey,
        random
      )
      if (BigInt(input.notePublicKey) !== expectedNotePublicKey) {
        throw new Error('RAILGUN shield note is addressed to another wallet')
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith('RAILGUN shield')
      ) {
        throw error
      }
      throw new Error('RAILGUN shield recipient binding is invalid')
    } finally {
      privateKey.fill(0)
      sharedKey?.fill(0)
    }
  }
}
