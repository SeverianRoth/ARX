import {
  readEncryptedRailgunJSON,
  writeEncryptedRailgunJSON
} from './railgunStorage'

export interface SpendableNoteEligibilityRecord {
  readonly nullifier: string
  readonly eligibilityBlock: number
  readonly observedAt: string
}

interface StoredSpendableNoteEligibility {
  readonly version: 1
  readonly profileId: string
  readonly notes: readonly SpendableNoteEligibilityRecord[]
}

export function normalizedRailgunNullifier(value: string): string {
  const normalized = value.startsWith('0x') ? value : `0x${value}`
  if (!/^0x[a-fA-F0-9]{64}$/u.test(normalized)) {
    throw new Error('Official RAILGUN selected an invalid note nullifier')
  }
  return normalized.toLowerCase()
}

function parseStored(
  profileId: string,
  value: unknown
): StoredSpendableNoteEligibility {
  if (
    !value ||
    typeof value !== 'object' ||
    Reflect.get(value, 'version') !== 1 ||
    Reflect.get(value, 'profileId') !== profileId ||
    !Array.isArray(Reflect.get(value, 'notes'))
  ) {
    throw new Error('Encrypted spendable-note eligibility state is invalid')
  }
  const seen = new Set<string>()
  const notes = (Reflect.get(value, 'notes') as unknown[]).map((candidate) => {
    if (!candidate || typeof candidate !== 'object') {
      throw new Error('Encrypted spendable-note eligibility entry is invalid')
    }
    const nullifier = normalizedRailgunNullifier(
      String(Reflect.get(candidate, 'nullifier'))
    )
    const eligibilityBlock = Number(Reflect.get(candidate, 'eligibilityBlock'))
    const observedAt = String(Reflect.get(candidate, 'observedAt'))
    if (
      seen.has(nullifier) ||
      !Number.isSafeInteger(eligibilityBlock) ||
      eligibilityBlock < 0 ||
      Number.isNaN(Date.parse(observedAt))
    ) {
      throw new Error('Encrypted spendable-note eligibility entry is invalid')
    }
    seen.add(nullifier)
    return { nullifier, eligibilityBlock, observedAt }
  })
  return { version: 1, profileId, notes }
}

async function load(input: {
  readonly filePath: string
  readonly profileId: string
  readonly journalKey: Buffer
}): Promise<StoredSpendableNoteEligibility> {
  const stored = await readEncryptedRailgunJSON<unknown>(
    input.filePath,
    input.journalKey,
    'note-eligibility'
  )
  return stored === undefined
    ? { version: 1, profileId: input.profileId, notes: [] }
    : parseStored(input.profileId, stored)
}

export async function checkpointSpendableNoteEligibility(input: {
  readonly filePath: string
  readonly profileId: string
  readonly journalKey: Buffer
  readonly observedBlock: number
  readonly observedAt?: string
  readonly notes: readonly {
    readonly nullifier: string
    readonly commitmentBlock: number
  }[]
}): Promise<readonly SpendableNoteEligibilityRecord[]> {
  if (!Number.isSafeInteger(input.observedBlock) || input.observedBlock < 0) {
    throw new Error('Ethereum eligibility checkpoint block is invalid')
  }
  const stored = await load(input)
  const notes = new Map(stored.notes.map((note) => [note.nullifier, note]))
  const observedAt = input.observedAt ?? new Date().toISOString()
  if (Number.isNaN(Date.parse(observedAt))) {
    throw new Error('Spendable-note eligibility observation time is invalid')
  }
  let changed = false
  for (const note of input.notes) {
    const nullifier = normalizedRailgunNullifier(note.nullifier)
    if (
      !Number.isSafeInteger(note.commitmentBlock) ||
      note.commitmentBlock < 0 ||
      note.commitmentBlock > input.observedBlock
    ) {
      throw new Error('Spendable note block is inconsistent with Ethereum')
    }
    if (notes.has(nullifier)) continue
    notes.set(nullifier, {
      nullifier,
      eligibilityBlock: input.observedBlock,
      observedAt
    })
    changed = true
  }
  const next = [...notes.values()].sort((first, second) =>
    first.nullifier.localeCompare(second.nullifier)
  )
  if (changed) {
    await writeEncryptedRailgunJSON(
      input.filePath,
      input.journalKey,
      'note-eligibility',
      { version: 1, profileId: input.profileId, notes: next }
    )
  }
  return structuredClone(next)
}

export async function resolveSelectedNoteEligibility(input: {
  readonly filePath: string
  readonly profileId: string
  readonly journalKey: Buffer
  readonly selectedNullifiers: readonly string[]
}): Promise<readonly {
  readonly nullifier: string
  readonly eligibilityBlock: number
}[]> {
  const selected = input.selectedNullifiers.map(normalizedRailgunNullifier)
  if (selected.length === 0 || new Set(selected).size !== selected.length) {
    throw new Error('Official RAILGUN note selection is empty or ambiguous')
  }
  const stored = await load(input)
  const byNullifier = new Map(
    stored.notes.map((note) => [note.nullifier, note.eligibilityBlock])
  )
  return selected.map((nullifier) => {
    const eligibilityBlock = byNullifier.get(nullifier)
    if (eligibilityBlock === undefined) {
      throw new Error('Selected RAILGUN note has no spendable eligibility checkpoint')
    }
    return { nullifier, eligibilityBlock }
  })
}
