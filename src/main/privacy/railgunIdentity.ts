import { access } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve } from 'node:path'

import { entropyToMnemonic } from 'bip39'

export const RAILGUN_ETHEREUM_DEPLOYMENT_BLOCK = 14_737_691

export interface AnonymousRailgunWalletState {
  readonly version: 1
  readonly profileId: string
  readonly walletId: string
  readonly railgunAddress: string
  readonly createdAt: string
  readonly creationBlockNumbers: Readonly<Record<'Ethereum', number>>
}

export function assertAnonymousRailgunDirectory(
  directoryValue: string,
  recoveryValidation: boolean
): string {
  if (!isAbsolute(directoryValue)) {
    throw new Error('Anonymous RAILGUN storage path must be absolute')
  }
  const directory = resolve(directoryValue)
  if (basename(dirname(directory)).toLowerCase() !== 'anonymous') {
    throw new Error('RAILGUN storage must belong to the Anonymous profile')
  }
  const name = basename(directory)
  if (
    (!recoveryValidation && name !== 'railgun') ||
    (recoveryValidation && !/^railgun-recovery-[a-f0-9]{8,32}$/u.test(name))
  ) {
    throw new Error('Anonymous RAILGUN storage path has an invalid purpose')
  }
  return directory
}

export function anonymousRailgunMnemonic(entropy: Uint8Array): string {
  if (![16, 20, 24, 28, 32].includes(entropy.byteLength)) {
    throw new Error('Anonymous recovery entropy has an invalid BIP39 length')
  }
  const copy = Buffer.from(entropy)
  try {
    return entropyToMnemonic(copy.toString('hex'))
  } finally {
    copy.fill(0)
  }
}

export function parseAnonymousRailgunWalletState(
  value: unknown,
  expectedProfileId: string
): AnonymousRailgunWalletState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Anonymous RAILGUN wallet state is invalid')
  }
  const version = Reflect.get(value, 'version')
  const profileId = Reflect.get(value, 'profileId')
  const walletId = Reflect.get(value, 'walletId')
  const railgunAddress = Reflect.get(value, 'railgunAddress')
  const createdAt = Reflect.get(value, 'createdAt')
  const creationBlockNumbers = Reflect.get(value, 'creationBlockNumbers')
  if (
    version !== 1 ||
    profileId !== expectedProfileId ||
    typeof walletId !== 'string' ||
    !/^[a-fA-F0-9]{64}$/u.test(walletId) ||
    typeof railgunAddress !== 'string' ||
    !/^0zk1[0-9a-z]{100,200}$/u.test(railgunAddress) ||
    typeof createdAt !== 'string' ||
    !Number.isFinite(Date.parse(createdAt)) ||
    !creationBlockNumbers ||
    typeof creationBlockNumbers !== 'object' ||
    Array.isArray(creationBlockNumbers) ||
    Reflect.get(creationBlockNumbers, 'Ethereum') !==
      RAILGUN_ETHEREUM_DEPLOYMENT_BLOCK
  ) {
    throw new Error('Anonymous RAILGUN wallet state is invalid')
  }
  return {
    version: 1,
    profileId,
    walletId,
    railgunAddress,
    createdAt,
    creationBlockNumbers: {
      Ethereum: RAILGUN_ETHEREUM_DEPLOYMENT_BLOCK
    }
  }
}

export async function railgunDatabaseExists(
  databaseDirectory: string
): Promise<boolean> {
  try {
    await access(databaseDirectory)
    return true
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      Reflect.get(error, 'code') === 'ENOENT'
    ) {
      return false
    }
    throw error
  }
}
