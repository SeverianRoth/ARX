import {
  Address,
  beginCell,
  Cell,
  contractAddress,
  loadMessage,
  storeMessage,
  storeStateInit,
  type Message,
  type StateInit
} from '@ton/core'

import { ChainAdapterError } from '../foundation/errors'

import {
  TON_BASE_WORKCHAIN,
  TON_JETTON_INTERNAL_TRANSFER_OPCODE,
  TON_JETTON_TRANSFER_NOTIFICATION_OPCODE,
  TON_JETTON_TRANSFER_OPCODE,
  TON_MAX_COMMENT_BYTES,
  TON_WALLET_ID_V4R2,
  TON_WALLET_V4R2_CODE_BOC
} from './constants'

const UINT32_MAX = 0xffff_ffff
const UINT64_MAX = 0xffff_ffff_ffff_ffffn
const MAX_COINS = (1n << 120n) - 1n

export interface TonWalletV4R2State {
  address: Address
  stateInit: StateInit
  stateInitCell: Cell
  code: Cell
  data: Cell
  stateInitBoc: string
  codeBoc: string
  dataBoc: string
}

export interface ParsedJettonTransfer {
  queryId: bigint
  amountAtomic: bigint
  destination: Address
  responseDestination: Address
  forwardTonAtomic: bigint
  forwardPayloadHash: string
  comment?: string
}

export interface ParsedJettonInternalTransfer {
  queryId: bigint
  amountAtomic: bigint
  from: Address
  responseAddress: Address
  forwardTonAtomic: bigint
  forwardPayloadHash: string
  comment?: string
}

export interface ParsedJettonNotification {
  queryId: bigint
  amountAtomic: bigint
  sender: Address
  forwardPayloadHash: string
  comment?: string
}

function bocBase64(cell: Cell): string {
  return cell.toBoc({ idx: false, crc32: true }).toString('base64')
}

function assertUint32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
    throw new ChainAdapterError('invalid_request', `${label} must fit uint32`)
  }
}

function assertCoins(value: bigint, label: string): void {
  if (value < 0n || value > MAX_COINS) {
    throw new ChainAdapterError(
      'invalid_amount',
      `${label} exceeds TON's VarUInteger 16 range`
    )
  }
}

export function publicKeyFromHex(publicKeyHex: string): Buffer {
  if (!/^[0-9a-f]{64}$/u.test(publicKeyHex)) {
    throw new ChainAdapterError(
      'verification_failed',
      'TON requires a 32-byte Ed25519 public key'
    )
  }
  return Buffer.from(publicKeyHex, 'hex')
}

export function buildTonWalletV4R2State(
  publicKey: Uint8Array,
  walletId = TON_WALLET_ID_V4R2
): TonWalletV4R2State {
  if (!(publicKey instanceof Uint8Array) || publicKey.byteLength !== 32) {
    throw new ChainAdapterError(
      'verification_failed',
      'TON requires a 32-byte Ed25519 public key'
    )
  }
  assertUint32(walletId, 'Wallet ID')
  const code = Cell.fromBase64(TON_WALLET_V4R2_CODE_BOC)
  const data = beginCell()
    .storeUint(0, 32)
    .storeUint(walletId, 32)
    .storeBuffer(Buffer.from(publicKey))
    .storeBit(false)
    .endCell()
  const stateInit: StateInit = { code, data }
  const stateInitCell = beginCell().store(storeStateInit(stateInit)).endCell()
  return {
    address: contractAddress(TON_BASE_WORKCHAIN, stateInit),
    stateInit,
    stateInitCell,
    code,
    data,
    stateInitBoc: bocBase64(stateInitCell),
    codeBoc: bocBase64(code),
    dataBoc: bocBase64(data)
  }
}

export function createTonCommentCell(comment: string | undefined): Cell | null {
  if (comment === undefined || comment.length === 0) return null
  const encoded = Buffer.from(comment, 'utf8')
  if (encoded.byteLength > TON_MAX_COMMENT_BYTES) {
    throw new ChainAdapterError(
      'invalid_request',
      `TON comments are limited to ${TON_MAX_COMMENT_BYTES} UTF-8 bytes`
    )
  }
  return beginCell().storeUint(0, 32).storeBuffer(encoded).endCell()
}

export function createTonInternalTransfer(options: {
  destination: Address
  valueAtomic: bigint
  bounce: boolean
  body?: Cell | null
}): Cell {
  assertCoins(options.valueAtomic, 'Gram transfer amount')
  const builder = beginCell()
    .storeBit(false)
    .storeBit(true)
    .storeBit(options.bounce)
    .storeBit(false)
    .storeAddress(null)
    .storeAddress(options.destination)
    .storeCoins(options.valueAtomic)
    .storeBit(false)
    .storeCoins(0)
    .storeCoins(0)
    .storeUint(0, 64)
    .storeUint(0, 32)
    .storeBit(false)
  // Wallet Core V4R2 commits even an empty payload as a referenced cell. Keep
  // this representation stable so independent preimage/signature vectors match.
  builder.storeBit(true).storeRef(options.body ?? Cell.EMPTY)
  return builder.endCell()
}

export function createJettonTransferBody(options: {
  queryId: bigint
  amountAtomic: bigint
  destinationOwner: Address
  responseDestination: Address
  forwardTonAtomic: bigint
  comment?: string
}): Cell {
  if (options.queryId < 0n || options.queryId > UINT64_MAX) {
    throw new ChainAdapterError('invalid_request', 'Jetton query ID must fit uint64')
  }
  assertCoins(options.amountAtomic, 'Jetton transfer amount')
  assertCoins(options.forwardTonAtomic, 'Jetton forward amount')
  if (options.forwardTonAtomic < 1n) {
    throw new ChainAdapterError(
      'invalid_request',
      'Jetton transfers require at least one nanoton for transfer notification'
    )
  }
  const forwardPayload = createTonCommentCell(options.comment)
  const builder = beginCell()
    .storeUint(TON_JETTON_TRANSFER_OPCODE, 32)
    .storeUint(options.queryId, 64)
    .storeCoins(options.amountAtomic)
    .storeAddress(options.destinationOwner)
    .storeAddress(options.responseDestination)
    .storeBit(false)
    .storeCoins(options.forwardTonAtomic)
  if (forwardPayload) builder.storeBit(true).storeRef(forwardPayload)
  else builder.storeBit(false)
  return builder.endCell()
}

export function createTonWalletV4R2UnsignedBody(options: {
  walletId?: number
  validUntil: number
  seqno: number
  sendMode: number
  internalMessage: Cell
}): Cell {
  const walletId = options.walletId ?? TON_WALLET_ID_V4R2
  assertUint32(walletId, 'Wallet ID')
  assertUint32(options.validUntil, 'Message expiration')
  assertUint32(options.seqno, 'Wallet seqno')
  if (
    !Number.isInteger(options.sendMode) ||
    options.sendMode < 0 ||
    options.sendMode > 0xff
  ) {
    throw new ChainAdapterError('invalid_request', 'TON send mode must fit uint8')
  }
  return beginCell()
    .storeUint(walletId, 32)
    .storeUint(options.validUntil, 32)
    .storeUint(options.seqno, 32)
    .storeUint(0, 8)
    .storeUint(options.sendMode, 8)
    .storeRef(options.internalMessage)
    .endCell()
}

export function createTonSignedBody(
  unsignedBody: Cell,
  signature: Uint8Array
): Cell {
  if (!(signature instanceof Uint8Array) || signature.byteLength !== 64) {
    throw new ChainAdapterError(
      'signing_failed',
      'TON V4R2 requires a 64-byte Ed25519 signature'
    )
  }
  return beginCell()
    .storeBuffer(Buffer.from(signature))
    .storeSlice(unsignedBody.beginParse())
    .endCell()
}

export function createTonExternalMessage(options: {
  destination: Address
  signedBody: Cell
  stateInit?: StateInit | null
}): Cell {
  const message: Message = {
    info: {
      type: 'external-in',
      src: null,
      dest: options.destination,
      importFee: 0n
    },
    init: options.stateInit ?? null,
    body: options.signedBody
  }
  return beginCell().store(storeMessage(message, { forceRef: true })).endCell()
}

export function createTonFeeEstimationBody(unsignedBody: Cell): Cell {
  return createTonSignedBody(unsignedBody, new Uint8Array(64))
}

export function tonCellFromBase64(value: string, label: string): Cell {
  if (!value || value.length > 24 * 1024 * 1024) {
    throw new ChainAdapterError('verification_failed', `${label} BoC is invalid`)
  }
  try {
    const roots = Cell.fromBoc(Buffer.from(value, 'base64'))
    if (roots.length !== 1 || roots[0].isExotic) {
      throw new Error('Expected one ordinary root cell')
    }
    return roots[0]
  } catch (error) {
    throw new ChainAdapterError('verification_failed', `${label} BoC is invalid`, {
      cause: error
    })
  }
}

export function addressToStackSliceBoc(address: Address): string {
  return bocBase64(beginCell().storeAddress(address).endCell())
}

export function addressFromStackCell(cell: Cell): Address {
  try {
    const slice = cell.beginParse()
    const address = slice.loadAddress()
    if (slice.remainingBits !== 0 || slice.remainingRefs !== 0) {
      throw new Error('Unexpected trailing address data')
    }
    return address
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'The TON node returned an invalid address stack value',
      { cause: error }
    )
  }
}

export function parseTonCommentCell(cell: Cell): string | undefined {
  try {
    const slice = cell.beginParse()
    if (slice.remainingBits < 32 || slice.loadUint(32) !== 0) return undefined
    return slice.loadStringTail()
  } catch {
    return undefined
  }
}

function loadEitherPayload(slice: ReturnType<Cell['beginParse']>): Cell {
  if (slice.remainingBits < 1) {
    throw new Error('Missing Either payload discriminator')
  }
  if (slice.loadBit()) {
    const payload = slice.loadRef()
    if (slice.remainingBits !== 0 || slice.remainingRefs !== 0) {
      throw new Error('Unexpected trailing referenced payload data')
    }
    return payload
  }
  return beginCell().storeSlice(slice).endCell()
}

export function parseJettonTransferBody(cell: Cell): ParsedJettonTransfer | null {
  try {
    const slice = cell.beginParse()
    if (
      slice.remainingBits < 32 ||
      slice.loadUint(32) !== TON_JETTON_TRANSFER_OPCODE
    ) {
      return null
    }
    const queryId = slice.loadUintBig(64)
    const amountAtomic = slice.loadCoins()
    const destination = slice.loadAddress()
    const responseDestination = slice.loadAddress()
    slice.loadMaybeRef()
    const forwardTonAtomic = slice.loadCoins()
    const forwardPayload = loadEitherPayload(slice)
    return {
      queryId,
      amountAtomic,
      destination,
      responseDestination,
      forwardTonAtomic,
      forwardPayloadHash: forwardPayload.hash().toString('hex'),
      comment: parseTonCommentCell(forwardPayload)
    }
  } catch {
    return null
  }
}

export function parseJettonInternalTransferBody(
  cell: Cell
): ParsedJettonInternalTransfer | null {
  try {
    const slice = cell.beginParse()
    if (
      slice.remainingBits < 32 ||
      slice.loadUint(32) !== TON_JETTON_INTERNAL_TRANSFER_OPCODE
    ) {
      return null
    }
    const queryId = slice.loadUintBig(64)
    const amountAtomic = slice.loadCoins()
    const from = slice.loadAddress()
    const responseAddress = slice.loadAddress()
    const forwardTonAtomic = slice.loadCoins()
    const forwardPayload = loadEitherPayload(slice)
    return {
      queryId,
      amountAtomic,
      from,
      responseAddress,
      forwardTonAtomic,
      forwardPayloadHash: forwardPayload.hash().toString('hex'),
      comment: parseTonCommentCell(forwardPayload)
    }
  } catch {
    return null
  }
}

export function parseJettonNotificationBody(
  cell: Cell
): ParsedJettonNotification | null {
  try {
    const slice = cell.beginParse()
    if (
      slice.remainingBits < 32 ||
      slice.loadUint(32) !== TON_JETTON_TRANSFER_NOTIFICATION_OPCODE
    ) {
      return null
    }
    const queryId = slice.loadUintBig(64)
    const amountAtomic = slice.loadCoins()
    const sender = slice.loadAddress()
    const forwardPayload = loadEitherPayload(slice)
    return {
      queryId,
      amountAtomic,
      sender,
      forwardPayloadHash: forwardPayload.hash().toString('hex'),
      comment: parseTonCommentCell(forwardPayload)
    }
  } catch {
    return null
  }
}

export function inspectTonExternalMessage(cell: Cell): ReturnType<typeof loadMessage> {
  try {
    return loadMessage(cell.beginParse())
  } catch (error) {
    throw new ChainAdapterError(
      'verification_failed',
      'The signed TON external message is malformed',
      { cause: error }
    )
  }
}

export function tonCellToBase64(cell: Cell): string {
  return bocBase64(cell)
}
