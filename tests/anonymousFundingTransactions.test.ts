import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Wallet } from 'ethers'
import { afterEach, describe, expect, it } from 'vitest'

import { AnonymousFundingTransactionStore } from '../src/main/privacy/anonymousFundingTransactions'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('encrypted Anonymous funding transaction checkpoints', () => {
  it('persists signed bytes before submission and recovers the same transaction', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-funding-tx-'))
    directories.push(directory)
    const entropy = new Uint8Array(32).fill(31)
    const store = new AnonymousFundingTransactionStore(
      join(directory, 'anonymous', 'railgun'),
      'anonymous-funding-transactions'
    )
    const signer = new Wallet(`0x${'51'.repeat(32)}`)
    const rawTransaction = await signer.signTransaction({
      chainId: 1,
      nonce: 7,
      to: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      data: '0x095ea7b3000000000000000000000000fa7093cdd9ee6932b4eb2c9e1cde7ce00b1fa4b90000000000000000000000000000000000000000000000000000000000989680',
      value: 0n,
      gasLimit: 50_000n,
      maxFeePerGas: 20n,
      maxPriorityFeePerGas: 2n,
      type: 2
    })

    const signed = await store.saveSigned(entropy, {
      operationId: 'operation-test',
      kind: 'approval',
      rawTransaction
    })
    expect(signed).toMatchObject({ nonce: 7, status: 'signed' })
    await store.markSubmitted(
      entropy,
      'operation-test',
      'approval'
    )
    const confirmed = await store.markConfirmed(
      entropy,
      'operation-test',
      'approval',
      { blockNumber: 25_000_001, feePaidAtomic: '1000000' }
    )
    await expect(store.list(entropy, 'operation-test')).resolves.toEqual([
      confirmed
    ])
    await expect(
      store.markFailed(
        entropy,
        'operation-test',
        'approval',
        'must not replace confirmation'
      )
    ).rejects.toThrow('immutable')
    const ciphertext = await readFile(
      join(
        directory,
        'anonymous',
        'railgun',
        'funding-transactions.json.enc'
      ),
      'utf8'
    )
    expect(ciphertext).not.toContain(rawTransaction)
    expect(ciphertext).not.toContain('operation-test')
    entropy.fill(0)
  })

  it('refuses to overwrite a durable step with different signed bytes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-funding-conflict-'))
    directories.push(directory)
    const entropy = new Uint8Array(32).fill(17)
    const store = new AnonymousFundingTransactionStore(
      join(directory, 'anonymous', 'railgun'),
      'anonymous-funding-conflict'
    )
    const signer = new Wallet(`0x${'61'.repeat(32)}`)
    const sign = (nonce: number) =>
      signer.signTransaction({
        chainId: 1,
        nonce,
        to: '0xfa7093cdd9ee6932b4eb2c9e1cde7ce00b1fa4b9',
        data: '0x12345678',
        value: 0n,
        gasLimit: 100_000n,
        gasPrice: 20n,
        type: 0
      })
    await store.saveSigned(entropy, {
      operationId: 'operation-conflict',
      kind: 'shield',
      rawTransaction: await sign(1)
    })
    await expect(
      store.saveSigned(entropy, {
        operationId: 'operation-conflict',
        kind: 'shield',
        rawTransaction: await sign(2)
      })
    ).rejects.toThrow('conflicts')
    entropy.fill(0)
  })
})
