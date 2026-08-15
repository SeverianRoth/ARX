import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { requireUpdateFeedUrl } = require('./update-feed-config.cjs')
const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(scriptDirectory, '..')
const feedUrl = requireUpdateFeedUrl(process.argv[2])
const resourcesDirectory = join(
  projectRoot,
  'dist',
  'win-unpacked',
  'resources'
)
const configurationPath = join(resourcesDirectory, 'app-update.yml')

await mkdir(resourcesDirectory, { recursive: true })
await writeFile(
  configurationPath,
  `provider: generic\nurl: ${feedUrl}\n`,
  'utf8'
)
console.log(`Wrote installed update feed: ${configurationPath}`)
