import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  checkpointSpendableNoteEligibility,
  resolveSelectedNoteEligibility
} from '../src/main/privacy/railgunNoteEligibility'
import { deriveRailgunKeys } from '../src/main/privacy/railgunStorage'

const PROFILE_ID = 'anonymous:eligibility-test'
const NOTE_ONE = `0x${'11'.repeat(32)}`
const NOTE_TWO = `0x${'22'.repeat(32)}`
const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
})

describe('RAILGUN spendable-note eligibility registry', () => {
  it('preserves the first spendable observation across restart and selection order', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-note-eligibility-'))
    directories.push(directory)
    const filePath = join(directory, 'note-eligibility.json.enc')
    const keys = deriveRailgunKeys(Buffer.alloc(32, 29), PROFILE_ID)
    try {
      await checkpointSpendableNoteEligibility({
        filePath,
        profileId: PROFILE_ID,
        journalKey: keys.journalKey,
        observedBlock: 120,
        observedAt: '2026-08-09T06:00:00.000Z',
        notes: [{ nullifier: NOTE_ONE, commitmentBlock: 100 }]
      })
      await checkpointSpendableNoteEligibility({
        filePath,
        profileId: PROFILE_ID,
        journalKey: keys.journalKey,
        observedBlock: 140,
        observedAt: '2026-08-09T06:10:00.000Z',
        notes: [
          { nullifier: NOTE_ONE, commitmentBlock: 100 },
          { nullifier: NOTE_TWO, commitmentBlock: 130 }
        ]
      })

      const restored = await resolveSelectedNoteEligibility({
        filePath,
        profileId: PROFILE_ID,
        journalKey: keys.journalKey,
        selectedNullifiers: [NOTE_TWO, NOTE_ONE]
      })
      expect(restored).toEqual([
        { nullifier: NOTE_TWO, eligibilityBlock: 140 },
        { nullifier: NOTE_ONE, eligibilityBlock: 120 }
      ])
      expect(Math.max(...restored.map((note) => note.eligibilityBlock))).toBe(140)

      const ciphertext = await readFile(filePath, 'utf8')
      expect(ciphertext).not.toContain(NOTE_ONE)
      expect(ciphertext).not.toContain(NOTE_TWO)
      expect(ciphertext).not.toContain(PROFILE_ID)
    } finally {
      keys.wipe()
    }
  })

  it('rejects missing, duplicate, or impossible note evidence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'arx-note-eligibility-'))
    directories.push(directory)
    const filePath = join(directory, 'note-eligibility.json.enc')
    const keys = deriveRailgunKeys(Buffer.alloc(32, 31), PROFILE_ID)
    try {
      await expect(
        checkpointSpendableNoteEligibility({
          filePath,
          profileId: PROFILE_ID,
          journalKey: keys.journalKey,
          observedBlock: 99,
          notes: [{ nullifier: NOTE_ONE, commitmentBlock: 100 }]
        })
      ).rejects.toThrow(/inconsistent with Ethereum/)
      await checkpointSpendableNoteEligibility({
        filePath,
        profileId: PROFILE_ID,
        journalKey: keys.journalKey,
        observedBlock: 120,
        notes: [{ nullifier: NOTE_ONE, commitmentBlock: 100 }]
      })
      await expect(
        resolveSelectedNoteEligibility({
          filePath,
          profileId: PROFILE_ID,
          journalKey: keys.journalKey,
          selectedNullifiers: [NOTE_ONE, NOTE_ONE]
        })
      ).rejects.toThrow(/empty or ambiguous/)
      await expect(
        resolveSelectedNoteEligibility({
          filePath,
          profileId: PROFILE_ID,
          journalKey: keys.journalKey,
          selectedNullifiers: [NOTE_TWO]
        })
      ).rejects.toThrow(/no spendable eligibility checkpoint/)
    } finally {
      keys.wipe()
    }
  })
})
