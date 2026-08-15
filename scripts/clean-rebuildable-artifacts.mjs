import { readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(scriptDirectory, '..')
const packageDocument = JSON.parse(
  await readFile(join(projectRoot, 'package.json'), 'utf8')
)

if (packageDocument.name !== 'arx') {
  throw new Error('Refusing to clean outside the ARX project')
}

const argumentsSet = new Set(process.argv.slice(2))
const allowedArguments = new Set(['--dist-only', '--tmp-only'])
if ([...argumentsSet].some((argument) => !allowedArguments.has(argument))) {
  throw new Error('Usage: clean-rebuildable-artifacts.mjs [--dist-only|--tmp-only]')
}
if (argumentsSet.has('--dist-only') && argumentsSet.has('--tmp-only')) {
  throw new Error('Choose at most one cleanup scope')
}

const targets = argumentsSet.has('--dist-only')
  ? ['dist']
  : argumentsSet.has('--tmp-only')
    ? ['.tmp']
    : ['.tmp', 'dist']

for (const relativeTarget of targets) {
  const target = resolve(projectRoot, relativeTarget)
  if (target !== join(projectRoot, relativeTarget)) {
    throw new Error(`Refusing unsafe cleanup target: ${relativeTarget}`)
  }
  await rm(target, { recursive: true, force: true })
  console.log(`Removed rebuildable ARX output: ${relativeTarget}`)
}
