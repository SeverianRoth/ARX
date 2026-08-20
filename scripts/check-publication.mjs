import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')

function gitFiles() {
  return execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: root, encoding: 'utf8' }
  )
    .split('\0')
    .filter(Boolean)
    .filter((path) => existsSync(resolve(root, path)))
}

const files = gitFiles()
const failures = []
const requiredFiles = [
  'CONTRIBUTING.md',
  'LICENSE.md',
  'README.md',
  'SECURITY.md',
  'THIRD_PARTY_NOTICES.md',
  'vendor/bigint-buffer-safe/dist/index.d.ts',
  'vendor/bigint-buffer-safe/dist/node.js'
]

for (const path of requiredFiles) {
  if (!files.includes(path)) failures.push(`${path}: required publication file is missing`)
}

const forbiddenPaths = [
  /(^|\/)\.codex-/u,
  /(^|\/)node_modules\//u,
  /^(?:out|dist|dist-update|coverage|captures|\.tmp|\.local)\//u,
  /^removed providers\//u,
  /^QUESTIONABLE_LICENSES\.md$/u,
  /^docs\/anonymous-funded-evidence\.md$/u,
  /(^|\/)wallet-vault\.json$/u,
  /(^|\/)\.env(?:\.|$)/u,
  /\.(?:key|pem|p12|pfx)$/iu
]

for (const path of files) {
  if (forbiddenPaths.some((pattern) => pattern.test(path))) {
    failures.push(`${path}: publication-excluded path is tracked`)
  }
}

const textExtensions = new Set([
  '', '.c', '.cjs', '.css', '.h', '.html', '.js', '.json', '.jsx', '.md',
  '.mjs', '.ps1', '.rs', '.svg', '.toml', '.ts', '.tsx', '.txt', '.yml',
  '.yaml'
])
const windowsUserPath = /C:\\Users\\[^\\/\r\n]+/iu
const mountedWindowsUserPath = /\/mnt\/[a-z]\/Users\/[^/\r\n]+/iu
const mountedDevelopmentPath = /\/mnt\/[a-z]\/projects(?:\/|$)/iu
const posixUserHomePath = /\/(?:home|Users)\/[^/\r\n]+/u
const pemHeader = ['-----BEGIN ', 'PRIVATE KEY-----'].join('')
const githubToken = new RegExp(['gh', '[pousr]_', '[A-Za-z0-9]{30,}'].join(''), 'u')
const awsAccessKey = new RegExp(['AK', 'IA', '[A-Z0-9]{16}'].join(''), 'u')
const quotedMnemonic = /['"`]([a-z]{2,12}(?: [a-z]{2,12}){11,23})['"`]/gu

for (const path of files) {
  const absolute = resolve(root, path)
  const extension = extname(path).toLowerCase()
  if (!textExtensions.has(extension) || statSync(absolute).size > 2_000_000) continue
  const content = readFileSync(absolute, 'utf8')
  if (content.includes('\0')) continue

  const checks = [
    ['Windows user-profile path', windowsUserPath.test(content)],
    ['mounted Windows user-profile path', mountedWindowsUserPath.test(content)],
    ['mounted development path', mountedDevelopmentPath.test(content)],
    ['user-specific POSIX home path', posixUserHomePath.test(content)],
    ['private-key PEM block', content.includes(pemHeader)],
    ['GitHub token-shaped value', githubToken.test(content)],
    ['AWS access-key-shaped value', awsAccessKey.test(content)]
  ]
  for (const [label, matched] of checks) {
    if (matched) failures.push(`${path}: contains ${label}`)
  }

  if (
    !path.startsWith('tests/') &&
    !path.startsWith('native/') &&
    !path.includes('/__tests__/')
  ) {
    quotedMnemonic.lastIndex = 0
    if (quotedMnemonic.test(content)) {
      failures.push(`${path}: contains a quoted recovery-phrase-shaped value`)
    }
  }
}

const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
if (packageJson.private !== true) failures.push('package.json: npm publication must remain disabled')
if (packageJson.license !== 'SEE LICENSE IN LICENSE.md') {
  failures.push('package.json: source-available license pointer is missing')
}
if (
  packageJson.arx?.updateFeedUrl !==
  'https://github.com/SeverianRoth/ARX/releases/latest/download'
) {
  failures.push('package.json: public GitHub Releases update feed is missing')
}

if (failures.length > 0) {
  console.error('Publication hygiene check failed:')
  for (const failure of failures) console.error(`- ${failure}`)
  process.exitCode = 1
} else {
  console.log(`Publication hygiene check passed (${files.length} files).`)
}
