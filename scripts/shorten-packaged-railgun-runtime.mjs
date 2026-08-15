import { access, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'

const WINDOWS_RENAME_RETRY_CODES = new Set(['EBUSY', 'EPERM'])
const WINDOWS_RENAME_ATTEMPTS = 24
const WINDOWS_RENAME_RETRY_MS = 250

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function renameThroughTransientWindowsLock(source, destination) {
  for (let attempt = 1; attempt <= WINDOWS_RENAME_ATTEMPTS; attempt += 1) {
    try {
      await rename(source, destination)
      return
    } catch (error) {
      if (
        process.platform !== 'win32' ||
        !WINDOWS_RENAME_RETRY_CODES.has(error?.code) ||
        attempt === WINDOWS_RENAME_ATTEMPTS
      ) {
        throw error
      }
      await wait(WINDOWS_RENAME_RETRY_MS)
    }
  }
}

export default async function shortenPackagedRailgunRuntime(context) {
  const resourcesDirectory = join(context.appOutDir, 'resources')
  const source = join(resourcesDirectory, 'railgun-runtime')
  const destination = join(resourcesDirectory, 'r')
  const metadata = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  if (
    metadata.name !== '@arx/railgun-runtime' ||
    metadata.private !== true
  ) {
    throw new Error('Packaged RAILGUN runtime identity is invalid before relocation')
  }
  await access(join(source, 'node_modules', '@railgun-community', 'wallet'))
  await access(join(source, 'node_modules', '@railgun-community', 'cookbook'))
  try {
    await access(destination)
  } catch {
    await renameThroughTransientWindowsLock(source, destination)
    return
  }
  throw new Error('Short packaged RAILGUN runtime destination already exists')
}
