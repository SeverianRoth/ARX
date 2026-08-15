import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(scriptDir, '..')
const sourcePath = process.argv[2]
if (!sourcePath) {
  throw new Error(
    'Usage: node scripts/generate-monero-wordlist.mjs <path-to-monero-english.h>'
  )
}
const outputPath = resolve(
  projectRoot,
  'src/main/chains/monero/englishWords.ts'
)
const source = await readFile(sourcePath, 'utf8')
const body = source.match(
  /static constexpr const char \* const words\[NWORDS\]\s*=\s*\{([\s\S]*?)\n\s*\};/u
)?.[1]
if (!body) throw new Error('Unable to locate the official Monero English word list')
const words = [...body.matchAll(/"([a-z]+)"/gu)].map((match) => match[1])
if (words.length !== 1_626) {
  throw new Error(`Expected 1626 Monero words, found ${words.length}`)
}
const uniquePrefixes = new Set(words.map((word) => word.slice(0, 3)))
if (uniquePrefixes.size !== words.length) {
  throw new Error('The Monero English three-letter prefixes are not unique')
}
const rendered = `// Generated from monero-project/monero src/mnemonics/english.h.\n// Monero upstream is BSD-3-Clause licensed; see THIRD_PARTY_NOTICES.md.\nexport const MONERO_ENGLISH_PREFIX_LENGTH = 3\n\nexport const MONERO_ENGLISH_WORDS = Object.freeze([\n${words
  .map((word) => `  '${word}',`)
  .join('\n')}\n] as const)\n`
await writeFile(outputPath, rendered, 'utf8')
console.log(`Wrote ${words.length} words to ${outputPath}`)
