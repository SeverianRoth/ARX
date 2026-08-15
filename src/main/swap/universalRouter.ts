import {
  AbiCoder,
  getAddress,
  Interface,
  verifyTypedData,
  type JsonRpcProvider,
  type Wallet
} from 'ethers'

import {
  ETHEREUM_SWAP_DEPLOYMENT,
  ETHEREUM_ZERO_ADDRESS,
  type PinnedEthereumContract,
  UNIVERSAL_ROUTER_ADDRESS_THIS
} from './ethereumSwapConfig'
import type {
  EthereumVenueRoute,
  UniswapV4PoolKey
} from './ethereumSwapTypes'

const coder = AbiCoder.defaultAbiCoder()

export const UNIVERSAL_ROUTER_INTERFACE = new Interface([
  'function execute(bytes commands,bytes[] inputs,uint256 deadline) payable'
])

export const PERMIT2_INTERFACE = new Interface([
  'function allowance(address owner,address token,address spender) view returns (uint160 amount,uint48 expiration,uint48 nonce)'
])

const COMMAND = Object.freeze({
  V3_SWAP_EXACT_IN: 0x00,
  SWEEP: 0x04,
  PAY_PORTION: 0x06,
  V2_SWAP_EXACT_IN: 0x08,
  PERMIT2_PERMIT: 0x0a,
  WRAP_ETH: 0x0b,
  UNWRAP_WETH: 0x0c,
  V4_SWAP: 0x10
})

const V4_ACTION = Object.freeze({
  SWAP_EXACT_IN: 0x07,
  SETTLE: 0x0b,
  TAKE: 0x0e
})

const PERMIT_SINGLE_TYPE =
  'tuple(tuple(address token,uint160 amount,uint48 expiration,uint48 nonce) details,address spender,uint256 sigDeadline)'
const V4_POOL_KEY_TYPE =
  'tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)'
const V4_PATH_KEY_TYPE =
  'tuple(address intermediateCurrency,uint256 fee,int24 tickSpacing,address hooks,bytes hookData)'
const V4_EXACT_INPUT_TYPE =
  `tuple(address currencyIn,${V4_PATH_KEY_TYPE}[] path,uint128 amountIn,uint128 amountOutMinimum)`

const PERMIT2_TYPES = Object.freeze({
  PermitDetails: [
    { name: 'token', type: 'address' },
    { name: 'amount', type: 'uint160' },
    { name: 'expiration', type: 'uint48' },
    { name: 'nonce', type: 'uint48' }
  ],
  PermitSingle: [
    { name: 'details', type: 'PermitDetails' },
    { name: 'spender', type: 'address' },
    { name: 'sigDeadline', type: 'uint256' }
  ]
})

export interface Permit2Authorization {
  readonly permit: {
    readonly details: {
      readonly token: string
      readonly amount: bigint
      readonly expiration: number
      readonly nonce: number
    }
    readonly spender: string
    readonly sigDeadline: bigint
  }
  readonly signature: string
}

const PERMIT2_FEE_ESTIMATE_SIGNATURE =
  '0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f4041'

export interface UniversalRouterDeployment {
  readonly chainId: number
  readonly permit2: PinnedEthereumContract
  readonly universalRouter: PinnedEthereumContract
}

export interface UniversalRouterBuildRequest {
  readonly route: EthereumVenueRoute
  readonly owner: string
  readonly amountIn: bigint
  readonly amountOutMinimum: bigint
  readonly deadline: number
  readonly inputIsNative: boolean
  readonly outputIsNative: boolean
  /** Optional output-side integrator fee collected from the router balance. */
  readonly outputFee?: {
    readonly basisPoints: number
    readonly recipient: string
  }
  readonly permit2?: Permit2Authorization
  /**
   * Relay Adapt can establish exact Permit2 allowances in earlier calls of the
   * same atomic multicall. This flag omits only the signature command; it does
   * not change the router's Permit2 payer semantics.
   */
  readonly preauthorizedInput?: boolean
  readonly deployment?: UniversalRouterDeployment
}

async function createPermit2Permit(
  provider: JsonRpcProvider,
  ownerInput: string,
  token: string,
  amount: bigint,
  deadline: number,
  deployment: UniversalRouterDeployment = ETHEREUM_SWAP_DEPLOYMENT
): Promise<Permit2Authorization['permit']> {
  if (amount <= 0n || amount > (1n << 160n) - 1n) {
    throw new Error('The exact Permit2 amount is outside uint160')
  }
  if (!Number.isSafeInteger(deadline) || deadline <= 0) {
    throw new Error('The Permit2 deadline is invalid')
  }

  const owner = getAddress(ownerInput)
  const normalizedToken = getAddress(token)
  const data = PERMIT2_INTERFACE.encodeFunctionData('allowance', [
    owner,
    normalizedToken,
    deployment.universalRouter.address
  ])
  const response = await provider.call({
    to: deployment.permit2.address,
    data
  })
  const decoded = PERMIT2_INTERFACE.decodeFunctionResult('allowance', response)
  const nonce = Number(decoded[2] as bigint)
  if (!Number.isSafeInteger(nonce) || nonce < 0 || nonce > 0xffffffffffff) {
    throw new Error('Permit2 returned an invalid nonce')
  }

  return {
    details: {
      token: normalizedToken,
      amount,
      expiration: deadline,
      nonce
    },
    spender: deployment.universalRouter.address,
    sigDeadline: BigInt(deadline)
  } as const
}

export async function createPermit2Authorization(
  provider: JsonRpcProvider,
  signer: Wallet,
  token: string,
  amount: bigint,
  deadline: number,
  deployment: UniversalRouterDeployment = ETHEREUM_SWAP_DEPLOYMENT
): Promise<Permit2Authorization> {
  const owner = getAddress(signer.address)
  const permit = await createPermit2Permit(
    provider,
    owner,
    token,
    amount,
    deadline,
    deployment
  )
  const domain = {
    name: 'Permit2',
    chainId: deployment.chainId,
    verifyingContract: deployment.permit2.address
  } as const
  const signature = await signer.signTypedData(domain, PERMIT2_TYPES, permit)
  const recovered = verifyTypedData(domain, PERMIT2_TYPES, permit, signature)
  if (getAddress(recovered) !== owner) {
    throw new Error('The Permit2 signature recovered the wrong wallet')
  }
  return { permit, signature }
}

/**
 * Builds an equal-length Permit2 payload for rollup data-fee estimation.
 * The placeholder is never simulated, signed, persisted, or submitted. Its
 * 65 non-repeating bytes model the incompressible size of the later ECDSA
 * signature while the nonce and every other permit field come from Permit2.
 */
export async function createPermit2FeeEstimateAuthorization(
  provider: JsonRpcProvider,
  owner: string,
  token: string,
  amount: bigint,
  deadline: number,
  deployment: UniversalRouterDeployment = ETHEREUM_SWAP_DEPLOYMENT
): Promise<Permit2Authorization> {
  return {
    permit: await createPermit2Permit(
      provider,
      owner,
      token,
      amount,
      deadline,
      deployment
    ),
    signature: PERMIT2_FEE_ESTIMATE_SIGNATURE
  }
}

function encodeCommandBytes(commands: readonly number[]): string {
  if (commands.some((command) => !Number.isInteger(command) || command < 0 || command > 0x7f)) {
    throw new Error('Universal Router command is outside the admitted range')
  }
  return `0x${commands.map((command) => command.toString(16).padStart(2, '0')).join('')}`
}

function encodeV4PoolKey(poolKey: UniswapV4PoolKey): readonly unknown[] {
  return [
    getAddress(poolKey.currency0),
    getAddress(poolKey.currency1),
    poolKey.fee,
    poolKey.tickSpacing,
    getAddress(poolKey.hooks)
  ]
}

function addPermitCommand(
  commands: number[],
  inputs: string[],
  authorization: Permit2Authorization | undefined,
  inputIsNative: boolean,
  preauthorizedInput: boolean
): void {
  if (inputIsNative) {
    if (authorization || preauthorizedInput) {
      throw new Error('A native-input swap cannot contain Permit2 authorization')
    }
    return
  }
  if (preauthorizedInput) {
    if (authorization) {
      throw new Error('A pre-authorized swap cannot also contain a Permit2 signature')
    }
    return
  }
  if (!authorization) {
    throw new Error('An ERC-20 Universal Router swap needs exact Permit2 authorization')
  }
  commands.push(COMMAND.PERMIT2_PERMIT)
  inputs.push(
    coder.encode(
      [PERMIT_SINGLE_TYPE, 'bytes'],
      [authorization.permit, authorization.signature]
    )
  )
}

export function buildUniversalRouterTransaction(
  request: UniversalRouterBuildRequest
): { to: string; data: string; value: bigint } {
  const deployment = request.deployment ?? ETHEREUM_SWAP_DEPLOYMENT
  const owner = getAddress(request.owner)
  const outputFee = request.outputFee
    ? {
        basisPoints: request.outputFee.basisPoints,
        recipient: getAddress(request.outputFee.recipient)
      }
    : undefined
  if (request.amountIn <= 0n || request.amountOutMinimum <= 0n) {
    throw new Error('Universal Router amounts must be positive')
  }
  if (!Number.isSafeInteger(request.deadline) || request.deadline <= 0) {
    throw new Error('Universal Router deadline is invalid')
  }
  if (
    outputFee &&
    (!Number.isInteger(outputFee.basisPoints) ||
      outputFee.basisPoints <= 0 ||
      outputFee.basisPoints >= 10_000)
  ) {
    throw new Error('Universal Router output fee is outside the admitted range')
  }

  const netMinimum = outputFee
    ? request.amountOutMinimum -
      (request.amountOutMinimum * BigInt(outputFee.basisPoints)) / 10_000n
    : request.amountOutMinimum
  if (netMinimum <= 0n) {
    throw new Error('Universal Router net output minimum must be positive')
  }

  const commands: number[] = []
  const inputs: string[] = []
  addPermitCommand(
    commands,
    inputs,
    request.permit2,
    request.inputIsNative,
    request.preauthorizedInput ?? false
  )

  if (request.route.kind === 'uniswap-v2') {
    if (request.inputIsNative) {
      commands.push(COMMAND.WRAP_ETH)
      inputs.push(
        coder.encode(
          ['address', 'uint256'],
          [UNIVERSAL_ROUTER_ADDRESS_THIS, request.amountIn]
        )
      )
    }
    commands.push(COMMAND.V2_SWAP_EXACT_IN)
    inputs.push(
      coder.encode(
        ['address', 'uint256', 'uint256', 'address[]', 'bool'],
        [
          request.outputIsNative || outputFee
            ? UNIVERSAL_ROUTER_ADDRESS_THIS
            : owner,
          request.amountIn,
          request.amountOutMinimum,
          request.route.assets.map((asset) => asset.address),
          !request.inputIsNative
        ]
      )
    )
    if (outputFee) {
      const outputToken = request.route.assets.at(-1)!.address
      commands.push(COMMAND.PAY_PORTION)
      inputs.push(
        coder.encode(
          ['address', 'address', 'uint256'],
          [outputToken, outputFee.recipient, outputFee.basisPoints]
        )
      )
    }
    if (request.outputIsNative) {
      commands.push(COMMAND.UNWRAP_WETH)
      inputs.push(
        coder.encode(
          ['address', 'uint256'],
          [owner, netMinimum]
        )
      )
    } else if (outputFee) {
      commands.push(COMMAND.SWEEP)
      inputs.push(
        coder.encode(
          ['address', 'address', 'uint256'],
          [request.route.assets.at(-1)!.address, owner, netMinimum]
        )
      )
    }
  } else if (request.route.kind === 'uniswap-v3') {
    if (request.inputIsNative) {
      commands.push(COMMAND.WRAP_ETH)
      inputs.push(
        coder.encode(
          ['address', 'uint256'],
          [UNIVERSAL_ROUTER_ADDRESS_THIS, request.amountIn]
        )
      )
    }
    commands.push(COMMAND.V3_SWAP_EXACT_IN)
    inputs.push(
      coder.encode(
        ['address', 'uint256', 'uint256', 'bytes', 'bool'],
        [
          request.outputIsNative || outputFee
            ? UNIVERSAL_ROUTER_ADDRESS_THIS
            : owner,
          request.amountIn,
          request.amountOutMinimum,
          request.route.path,
          !request.inputIsNative
        ]
      )
    )
    if (outputFee) {
      const outputToken = request.route.assets.at(-1)!.address
      commands.push(COMMAND.PAY_PORTION)
      inputs.push(
        coder.encode(
          ['address', 'address', 'uint256'],
          [outputToken, outputFee.recipient, outputFee.basisPoints]
        )
      )
    }
    if (request.outputIsNative) {
      commands.push(COMMAND.UNWRAP_WETH)
      inputs.push(
        coder.encode(
          ['address', 'uint256'],
          [owner, netMinimum]
        )
      )
    } else if (outputFee) {
      commands.push(COMMAND.SWEEP)
      inputs.push(
        coder.encode(
          ['address', 'address', 'uint256'],
          [request.route.assets.at(-1)!.address, owner, netMinimum]
        )
      )
    }
  } else if (request.route.kind === 'uniswap-v4') {
    const route = request.route
    const inputCurrency = request.inputIsNative
      ? ETHEREUM_ZERO_ADDRESS
      : route.assets[0].address
    const outputCurrency = request.outputIsNative
      ? ETHEREUM_ZERO_ADDRESS
      : route.assets.at(-1)!.address
    const actions: number[] = []
    const actionInputs: string[] = []

    // This is the exact action model used by the pinned official
    // @uniswap/v4-sdk 1.25.6 V4Planner: exact-input routes always use the
    // path form, including a one-pool route, then settle the full open debt
    // from the initiating user and take the full open credit to the reviewed
    // recipient. Keeping the one-hop case on this same upstream model avoids
    // maintaining an independently encoded native-currency special case.
    const path = route.poolKeys.map((poolKey, index) => {
      const nextAsset = route.assets[index + 1]
      const intermediateCurrency = nextAsset.native
        ? ETHEREUM_ZERO_ADDRESS
        : nextAsset.address
      return [
        intermediateCurrency,
        poolKey.fee,
        poolKey.tickSpacing,
        poolKey.hooks,
        '0x'
      ]
    })
    actions.push(V4_ACTION.SWAP_EXACT_IN)
    actionInputs.push(
      coder.encode(
        [V4_EXACT_INPUT_TYPE],
        [[inputCurrency, path, request.amountIn, request.amountOutMinimum]]
      )
    )
    actions.push(V4_ACTION.SETTLE)
    actionInputs.push(
      coder.encode(
        ['address', 'uint256', 'bool'],
        [inputCurrency, 0n, true]
      )
    )
    actions.push(V4_ACTION.TAKE)
    actionInputs.push(
      coder.encode(
        ['address', 'address', 'uint256'],
        [outputCurrency, outputFee ? UNIVERSAL_ROUTER_ADDRESS_THIS : owner, 0n]
      )
    )

    commands.push(COMMAND.V4_SWAP)
    inputs.push(
      coder.encode(
        ['bytes', 'bytes[]'],
        [encodeCommandBytes(actions), actionInputs]
      )
    )
    if (outputFee) {
      commands.push(COMMAND.PAY_PORTION)
      inputs.push(
        coder.encode(
          ['address', 'address', 'uint256'],
          [outputCurrency, outputFee.recipient, outputFee.basisPoints]
        )
      )
      commands.push(COMMAND.SWEEP)
      inputs.push(
        coder.encode(
          ['address', 'address', 'uint256'],
          [outputCurrency, owner, netMinimum]
        )
      )
    }
  } else {
    throw new Error('Unsupported routes cannot be encoded by Universal Router')
  }

  return {
    to: deployment.universalRouter.address,
    data: UNIVERSAL_ROUTER_INTERFACE.encodeFunctionData('execute', [
      encodeCommandBytes(commands),
      inputs,
      request.deadline
    ]),
    value: request.inputIsNative ? request.amountIn : 0n
  }
}
