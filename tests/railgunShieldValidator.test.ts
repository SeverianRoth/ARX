import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { Interface } from 'ethers'
import { beforeAll, describe, expect, it } from 'vitest'

import {
  ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS,
  ARX_RAILGUN_TREASURY_ADDRESS,
  splitProportionalFeeAtomic
} from '../src/shared/arxFees'
import {
  RAILGUN_ETHEREUM_CHAIN_ID,
  RAILGUN_ETHEREUM_PROXY_ADDRESS,
  RAILGUN_ETHEREUM_USDT_ADDRESS,
  RAILGUN_ETHEREUM_WETH_ADDRESS,
  type RailgunPreparedShield
} from '../src/main/privacy/railgunProtocol'
import { validateRailgunRuntimeDirectory } from '../src/main/privacy/railgunRuntime'
import { RailgunShieldValidator } from '../src/main/privacy/railgunShieldValidator'

const MOCK_RAILGUN_ADDRESS =
  '0zk1q8hxknrs97q8pjxaagwthzc0df99rzmhl2xnlxmgv9akv32sua0kfrv7j6fe3z53llhxknrs97q8pjxaagwthzc0df99rzmhl2xnlxmgv9akv32sua0kg0zpzts'
const SHIELD_PRIVATE_KEY = `0x${'41'.repeat(32)}`
const AMOUNT_ATOMIC = 10_000_000n
const { feeAmount: TREASURY_AMOUNT, netAmount: USER_AMOUNT } =
  splitProportionalFeeAtomic(
    AMOUNT_ATOMIC,
    ARX_RAILGUN_SHIELD_FEE_BASIS_POINTS
  )

interface ShieldRequest {
  readonly preimage: {
    readonly npk: string
    readonly token: {
      readonly tokenType: number
      readonly tokenAddress: string
      readonly tokenSubID: string
    }
    readonly value: bigint
  }
  readonly ciphertext: {
    readonly encryptedBundle: readonly [string, string, string]
    readonly shieldKey: string
  }
}

interface OfficialEngine {
  readonly ByteUtils: {
    hexToBytes(value: string): Uint8Array
  }
  readonly RailgunEngine: {
    decodeAddress(value: string): {
      readonly masterPublicKey: bigint
      readonly viewingPublicKey: Uint8Array
    }
  }
  readonly ShieldNoteERC20: new (
    masterPublicKey: bigint,
    random: string,
    value: bigint,
    tokenAddress: string
  ) => {
    serialize(
      shieldPrivateKey: Uint8Array,
      viewingPublicKey: Uint8Array
    ): Promise<ShieldRequest>
  }
}

let validator: RailgunShieldValidator
let contractInterface: Interface
let engine: OfficialEngine

async function shieldRequest(
  railgunAddress: string,
  amount: bigint,
  tokenAddress = RAILGUN_ETHEREUM_USDT_ADDRESS,
  random = '19'.repeat(16)
): Promise<ShieldRequest> {
  const recipient = engine.RailgunEngine.decodeAddress(railgunAddress)
  const note = new engine.ShieldNoteERC20(
    recipient.masterPublicKey,
    random,
    amount,
    tokenAddress
  )
  const privateKey = engine.ByteUtils.hexToBytes(SHIELD_PRIVATE_KEY)
  try {
    return await note.serialize(privateKey, recipient.viewingPublicKey)
  } finally {
    privateKey.fill(0)
  }
}

function prepared(
  requests: readonly ShieldRequest[],
  overrides: Partial<RailgunPreparedShield['transaction']> = {}
): RailgunPreparedShield {
  return {
    transaction: {
      to: RAILGUN_ETHEREUM_PROXY_ADDRESS,
      data: contractInterface.encodeFunctionData('shield', [requests]),
      value: '0',
      chainId: RAILGUN_ETHEREUM_CHAIN_ID,
      ...overrides
    },
    gasEstimate: '250000',
    recipientRailgunAddress: MOCK_RAILGUN_ADDRESS,
    treasuryRailgunAddress: ARX_RAILGUN_TREASURY_ADDRESS,
    tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
    amountAtomic: AMOUNT_ATOMIC.toString(),
    userAmountAtomic: USER_AMOUNT.toString(),
    treasuryAmountAtomic: TREASURY_AMOUNT.toString(),
    userProtocolDeductionAtomic: ((USER_AMOUNT * 25n) / 10_000n).toString(),
    treasuryProtocolDeductionAtomic: (
      (TREASURY_AMOUNT * 25n) /
      10_000n
    ).toString()
  }
}

async function validRequests(): Promise<readonly ShieldRequest[]> {
  return [
    await shieldRequest(MOCK_RAILGUN_ADDRESS, USER_AMOUNT),
    await shieldRequest(
      ARX_RAILGUN_TREASURY_ADDRESS,
      TREASURY_AMOUNT,
      RAILGUN_ETHEREUM_USDT_ADDRESS,
      '29'.repeat(16)
    )
  ]
}

const expected = {
  amountAtomic: AMOUNT_ATOMIC.toString(),
  railgunAddress: MOCK_RAILGUN_ADDRESS,
  shieldPrivateKey: SHIELD_PRIVATE_KEY
}

beforeAll(async () => {
  const runtime = await validateRailgunRuntimeDirectory(
    resolve('resources', 'railgun-runtime')
  )
  const abi = JSON.parse(
    await readFile(
      join(
        runtime.directory,
        'node_modules',
        '@railgun-community',
        'engine',
        'dist',
        'abi',
        'V2.1',
        'RailgunSmartWallet.json'
      ),
      'utf8'
    )
  ) as unknown[]
  contractInterface = new Interface(abi)
  engine = runtime.require('@railgun-community/engine') as OfficialEngine
  validator = await RailgunShieldValidator.create(runtime.directory)
})

describe('independent Anonymous RAILGUN shield validation', () => {
  it('rejects a worker-supplied authorization message that differs from official engine', () => {
    expect(() =>
      validator.assertShieldSignatureMessage('not-the-official-message')
    ).toThrow('authorization message is invalid')
  })

  it('accepts official user and fixed-treasury canonical-USDT notes', async () => {
    const verified = await validator.validate(
      prepared(await validRequests()),
      expected
    )

    expect(verified).toEqual({
      functionName: 'shield',
      contract: expect.stringMatching(/^0x/u),
      tokenAddress: RAILGUN_ETHEREUM_USDT_ADDRESS,
      amountAtomic: AMOUNT_ATOMIC.toString(),
      requestCount: 2,
      automaticUnshield: false
    })
  })

  it('rejects redirection, token substitution, batching, and native value', async () => {
    const [request, treasuryRequest] = await validRequests()
    const redirected: ShieldRequest = {
      ...request,
      preimage: {
        ...request.preimage,
        npk: `0x${'ff'.repeat(32)}`
      }
    }

    await expect(
      validator.validate(prepared([redirected, treasuryRequest]), expected)
    ).rejects.toThrow('another wallet')
    await expect(
      validator.validate(
        prepared([
          await shieldRequest(
            MOCK_RAILGUN_ADDRESS,
            USER_AMOUNT,
            RAILGUN_ETHEREUM_WETH_ADDRESS
          ),
          treasuryRequest
        ]),
        expected
      )
    ).rejects.toThrow('token differs from review')
    await expect(
      validator.validate(prepared([request, treasuryRequest, request]), expected)
    ).rejects.toThrow('exactly two requests')
    await expect(
      validator.validate(
        prepared([request, treasuryRequest], { value: '1' }),
        expected
      )
    ).rejects.toThrow('must not transfer native ETH')
  })

  it('rejects the wrong contract, amount, chain, or shield authorization', async () => {
    const requests = await validRequests()
    await expect(
      validator.validate(
        prepared(requests, { to: '0x0000000000000000000000000000000000000001' }),
        expected
      )
    ).rejects.toThrow('wrong contract')
    await expect(
      validator.validate(prepared(requests), {
        ...expected,
        amountAtomic: '9999999'
      })
    ).rejects.toThrow('metadata does not match intent')
    await expect(
      validator.validate(prepared(requests, { chainId: 137 }), expected)
    ).rejects.toThrow('wrong chain')
    await expect(
      validator.validate(prepared(requests), {
        ...expected,
        shieldPrivateKey: `0x${'42'.repeat(32)}`
      })
    ).rejects.toThrow('authorization')
  })
})
