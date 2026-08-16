import { validateMnemonic, wordlists } from 'bip39'

const BIP39_WORD_COUNTS = [24, 21, 18, 15, 12] as const

/**
 * Redact only checksum-valid English BIP39 phrases. Matching an arbitrary run
 * of twelve lowercase words hides useful provider diagnostics and can change
 * recovery policy when the retained error is later classified.
 */
export function redactRailgunRecoveryMaterial(value: string): string {
  const words = [...value.matchAll(/\b[a-z]+\b/giu)]
  const replacements: Array<{ readonly start: number; readonly end: number }> = []

  for (let index = 0; index < words.length; index += 1) {
    for (const count of BIP39_WORD_COUNTS) {
      const last = words[index + count - 1]
      if (!last) continue
      const first = words[index]
      const start = first.index
      const end = (last.index ?? 0) + last[0].length
      if (start === undefined) continue
      const candidate = value
        .slice(start, end)
        .replaceAll(/\s+/gu, ' ')
        .trim()
        .toLowerCase()
      if (!validateMnemonic(candidate, wordlists.english)) continue
      replacements.push({ start, end })
      index += count - 1
      break
    }
  }

  let redacted = value
  for (const replacement of replacements.reverse()) {
    redacted = `${redacted.slice(0, replacement.start)}[recovery material]${redacted.slice(replacement.end)}`
  }
  return redacted
}

export function safeRailgunError(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error)
  return (
    redactRailgunRecoveryMaterial(value)
      .replaceAll(/(?:https?|wss?):\/\/\S+/giu, '[endpoint]')
      .replaceAll(/[A-Za-z]:\\[^\r\n]+/gu, '[path]')
      .replaceAll(/(?:\/[A-Za-z0-9._-]+){3,}/gu, '[path]')
      .replaceAll(/0zk[0-9a-z]{40,}/giu, '[private address]')
      .replaceAll(/\s+/gu, ' ')
      .trim()
      .slice(0, 240) || 'Anonymous RAILGUN operation failed'
  )
}
