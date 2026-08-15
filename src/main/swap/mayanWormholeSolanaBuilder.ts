import {
  addresses as mayanAddresses,
  createApproveInstruction,
  createAssociatedTokenAccountInstruction,
  createSyncNativeInstruction,
  getAmountOfFractionalAmount,
  getAssociatedTokenAddress,
  getGasDecimalsInSolana,
  getWormholeChainIdByName,
  hexToUint8Array,
  nativeAddressToHexString,
  type Quote
} from '@mayanfinance/swap-sdk'
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  TransactionInstruction,
  type AccountMeta,
  type Connection
} from '@solana/web3.js'
import { ZeroAddress } from 'ethers'
import { z } from 'zod'

import type { NetworkTransport } from '../network/transport'
import { ARX_PUBLIC_TREASURY_ADDRESSES } from '../../shared/arxFees'

const STATE_SIZE = 420
const REQUEST_TIMEOUT_MS = 15_000
const SWAP_DATA_SIZE = 96

const activeRelayerSchema = z
  .object({
    suggested: z.string().min(32).max(64)
  })
  .passthrough()

function writeU64(data: Buffer, offset: number, value: bigint): void {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new Error('Mayan Wormhole field exceeds unsigned 64-bit bounds')
  }
  data.writeBigUInt64LE(value, offset)
}

async function activeRelayer(
  transport: NetworkTransport
): Promise<PublicKey> {
  const url = new URL(`${mayanAddresses.RELAYER_URL}/active-relayers`)
  url.searchParams.set('solanaProgram', mayanAddresses.MAYAN_PROGRAM_ID)
  const response = await transport.fetch(url.toString(), {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  if (!response.ok) {
    throw new Error('Mayan active-relayer lookup is unavailable')
  }
  const relayer = new PublicKey(
    activeRelayerSchema.parse(await response.json()).suggested
  )
  if (relayer.equals(SystemProgram.programId)) {
    throw new Error('Mayan returned an invalid active relayer')
  }
  return relayer
}

/**
 * Minimal port of @mayanfinance/swap-sdk 15.2.0 solanaSwap.ts WH branch.
 * The sole project-owned change is dependency injection for the active-relayer
 * fetch so every network request crosses ARX's mandatory proxy transport.
 */
export async function createMayanWormholeSolanaInstructions(input: {
  readonly quote: Quote
  readonly sourceAddress: string
  readonly destinationAddress: string
  readonly connection: Connection
  readonly transport: NetworkTransport
}): Promise<{
  instructions: TransactionInstruction[]
  signers: Keypair[]
  lookupTables: []
  swapMessageV0Params: null
}> {
  const { quote, connection } = input
  if (quote.type !== 'WH' || quote.fromChain !== 'solana') {
    throw new Error('The pinned Wormhole Solana builder received the wrong route')
  }
  const mayanProgram = new PublicKey(mayanAddresses.MAYAN_PROGRAM_ID)
  const tokenProgram = new PublicKey(mayanAddresses.TOKEN_PROGRAM_ID)
  const swapper = new PublicKey(input.sourceAddress)
  const auction = new PublicKey(mayanAddresses.AUCTION_PROGRAM_ID)
  const instructions: TransactionInstruction[] = []
  if (quote.suggestedPriorityFee > 0) {
    instructions.push(
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: quote.suggestedPriorityFee
      })
    )
  }
  const referrer = new PublicKey(ARX_PUBLIC_TREASURY_ADDRESSES.solana)
  const [mayanFee, mayanFeeNonce] = PublicKey.findProgramAddressSync(
    [Buffer.from('MAYANFEE')],
    mayanProgram
  )
  const [referrerFee, referrerFeeNonce] = PublicKey.findProgramAddressSync(
    [Buffer.from('REFERRERFEE'), referrer.toBuffer()],
    mayanProgram
  )
  const msg1 = Keypair.generate()
  const msg2 = Keypair.generate()
  const delegate = Keypair.generate()
  try {
    const [state, stateNonce] = PublicKey.findProgramAddressSync(
      [Buffer.from('V2STATE'), msg1.publicKey.toBuffer(), msg2.publicKey.toBuffer()],
      mayanProgram
    )
    const fromMint = new PublicKey(quote.fromToken.mint)
    const toMint = new PublicKey(quote.toToken.mint)
    const fromAccount = getAssociatedTokenAddress(fromMint, swapper)
    const stateTokenAccount = getAssociatedTokenAddress(fromMint, state, true)
    const [[fromAccountData, stateTokenAccountData], stateRent, relayer] =
      await Promise.all([
        connection.getMultipleAccountsInfo(
          [fromAccount, stateTokenAccount],
          'confirmed'
        ),
        connection.getMinimumBalanceForRentExemption(STATE_SIZE),
        activeRelayer(input.transport)
      ])
    if (!fromAccountData || fromAccountData.data.length === 0) {
      instructions.push(
        createAssociatedTokenAccountInstruction(
          swapper,
          fromAccount,
          swapper,
          fromMint
        )
      )
    }
    if (!stateTokenAccountData || stateTokenAccountData.data.length === 0) {
      instructions.push(
        createAssociatedTokenAccountInstruction(
          swapper,
          stateTokenAccount,
          state,
          fromMint
        )
      )
    }
    if (quote.fromToken.contract === ZeroAddress) {
      instructions.push(
        SystemProgram.transfer({
          fromPubkey: swapper,
          toPubkey: fromAccount,
          lamports: BigInt(quote.effectiveAmountIn64)
        }),
        createSyncNativeInstruction(fromAccount)
      )
    }
    const amount = BigInt(quote.effectiveAmountIn64)
    instructions.push(
      createApproveInstruction(
        fromAccount,
        delegate.publicKey,
        swapper,
        amount
      ),
      SystemProgram.transfer({
        fromPubkey: swapper,
        toPubkey: delegate.publicKey,
        lamports: stateRent
      })
    )
    const keys: AccountMeta[] = [
      { pubkey: delegate.publicKey, isWritable: false, isSigner: true },
      { pubkey: msg1.publicKey, isWritable: false, isSigner: true },
      { pubkey: msg2.publicKey, isWritable: false, isSigner: true },
      { pubkey: state, isWritable: true, isSigner: false },
      { pubkey: fromAccount, isWritable: true, isSigner: false },
      { pubkey: swapper, isWritable: false, isSigner: false },
      { pubkey: stateTokenAccount, isWritable: true, isSigner: false },
      { pubkey: fromMint, isWritable: false, isSigner: false },
      { pubkey: toMint, isWritable: false, isSigner: false },
      { pubkey: auction, isWritable: false, isSigner: false },
      { pubkey: referrer, isWritable: false, isSigner: false },
      { pubkey: mayanFee, isWritable: false, isSigner: false },
      { pubkey: referrerFee, isWritable: false, isSigner: false },
      { pubkey: delegate.publicKey, isWritable: true, isSigner: true },
      { pubkey: relayer, isWritable: false, isSigner: false },
      { pubkey: SYSVAR_CLOCK_PUBKEY, isWritable: false, isSigner: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isWritable: false, isSigner: false },
      { pubkey: tokenProgram, isWritable: false, isSigner: false },
      { pubkey: SystemProgram.programId, isWritable: false, isSigner: false }
    ]
    const destinationChain = getWormholeChainIdByName(quote.toChain)
    const destination = Buffer.from(
      hexToUint8Array(
        nativeAddressToHexString(input.destinationAddress, destinationChain)
      )
    )
    if (destination.length !== 32 || !quote.mintDecimals) {
      throw new Error('Mayan Wormhole quote has invalid destination encoding')
    }
    const minAmountOut = getAmountOfFractionalAmount(
      quote.minAmountOut,
      quote.mintDecimals.to
    )
    const swapFee = getAmountOfFractionalAmount(
      quote.swapRelayerFee,
      quote.mintDecimals.from
    )
    const returnFee = getAmountOfFractionalAmount(
      quote.redeemRelayerFee,
      quote.mintDecimals.to
    )
    const cancelFee = getAmountOfFractionalAmount(
      quote.refundRelayerFee,
      quote.mintDecimals.from
    )
    const gasDrop = getAmountOfFractionalAmount(
      quote.gasDrop,
      getGasDecimalsInSolana(quote.toChain)
    )
    const deadline = BigInt(quote.deadline64)
    if (deadline <= 0n) throw new Error('Mayan Wormhole deadline is invalid')
    const data = Buffer.alloc(SWAP_DATA_SIZE)
    data[0] = 101
    data[1] = stateNonce
    writeU64(data, 2, amount)
    writeU64(data, 10, minAmountOut)
    writeU64(data, 18, deadline)
    writeU64(data, 26, swapFee)
    writeU64(data, 34, returnFee)
    writeU64(data, 42, cancelFee)
    writeU64(data, 50, gasDrop)
    data.writeUInt16LE(destinationChain, 58)
    destination.copy(data, 60)
    data[92] = quote.toToken.contract === ZeroAddress ? 1 : 0
    data[93] = quote.fromToken.contract === ZeroAddress ? 1 : 0
    data[94] = mayanFeeNonce
    data[95] = referrerFeeNonce
    instructions.push(
      new TransactionInstruction({
        programId: mayanProgram,
        keys,
        data
      })
    )
    return {
      instructions,
      signers: [delegate, msg1, msg2],
      lookupTables: [],
      swapMessageV0Params: null
    }
  } catch (error) {
    delegate.secretKey.fill(0)
    msg1.secretKey.fill(0)
    msg2.secretKey.fill(0)
    throw error
  }
}
