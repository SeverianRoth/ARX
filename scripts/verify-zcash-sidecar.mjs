import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_FRAME_BYTES = 512 * 1024 * 1024
const TIMEOUT_MS = 30_000
const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(scriptDirectory, '..')
const executable = process.argv[2]
  ? resolve(process.argv[2])
  : join(
      projectRoot,
      '.tmp',
      'native-stage',
      'zcash',
      'arx-zcash-sidecar.exe'
    )

const header = await readFile(executable).then((bytes) => bytes.subarray(0, 2))
if (header.toString('ascii') !== 'MZ') {
  throw new Error('The supplied Zcash sidecar is not a Windows PE executable')
}

const child = spawn(executable, [], {
  cwd: dirname(executable),
  env: {},
  shell: false,
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true
})
const stdout = []
const stderr = []
let stdoutBytes = 0
let completed = false

const timeout = setTimeout(() => {
  child.kill()
}, TIMEOUT_MS)
timeout.unref()

child.stdout.on('data', (chunk) => {
  const copy = Buffer.from(chunk)
  stdout.push(copy)
  stdoutBytes += copy.byteLength
  if (stdoutBytes > MAX_FRAME_BYTES + 4) child.kill()
})
child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)))

const exited = new Promise((resolveExit, rejectExit) => {
  child.once('error', rejectExit)
  child.once('exit', (code, signal) => {
    if (!completed && signal) {
      rejectExit(new Error(`Zcash sidecar was terminated by ${signal}`))
      return
    }
    if (code !== 0) {
      rejectExit(
        new Error(
          `Zcash sidecar exited with ${code}: ${Buffer.concat(stderr).toString('utf8').trim()}`
        )
      )
      return
    }
    resolveExit()
  })
})

const requestBody = Buffer.from(
  JSON.stringify({ id: 'verify-1', method: 'handshake', params: {} }),
  'utf8'
)
const requestHeader = Buffer.allocUnsafe(4)
requestHeader.writeUInt32BE(requestBody.byteLength)
child.stdin.end(Buffer.concat([requestHeader, requestBody]))
requestHeader.fill(0)
requestBody.fill(0)

await exited
clearTimeout(timeout)
completed = true

const response = Buffer.concat(stdout)
try {
  if (response.byteLength < 5) throw new Error('Zcash sidecar response is truncated')
  const length = response.readUInt32BE(0)
  if (
    length < 1 ||
    length > MAX_FRAME_BYTES ||
    response.byteLength !== length + 4
  ) {
    throw new Error('Zcash sidecar response frame is malformed')
  }
  const envelope = JSON.parse(response.subarray(4).toString('utf8'))
  if (
    typeof envelope !== 'object' ||
    envelope === null ||
    Array.isArray(envelope) ||
    Object.keys(envelope).sort().join(',') !== 'id,ok,result' ||
    envelope.id !== 'verify-1' ||
    envelope.ok !== true
  ) {
    throw new Error('Zcash sidecar response envelope is malformed')
  }
  const result = envelope.result
  if (
    typeof result !== 'object' ||
    result === null ||
    Array.isArray(result) ||
    result.protocolVersion !== 1 ||
    result.chainId !== 'zcash' ||
    result.engine !== 'zingolib' ||
    result.engineVersion !== '5.0.0' ||
    result.engineCommit !== 'aa7e8e861de76c388f23fcf4acb96a6fc8a5ce5a' ||
    result.hostMode !== 'sidecar' ||
    result.networkAccess !== 'proxy-only' ||
    JSON.stringify(result.supportedNetworks) !==
      JSON.stringify(['zcash-mainnet'])
  ) {
    throw new Error('Zcash sidecar handshake does not match the pinned protocol')
  }
  if (Buffer.concat(stderr).byteLength !== 0) {
    throw new Error('Zcash sidecar wrote unexpected diagnostic data to stderr')
  }
  console.log(`Verified pinned Windows Zcash sidecar handshake: ${executable}`)
} finally {
  response.fill(0)
  for (const chunk of stdout) chunk.fill(0)
  for (const chunk of stderr) chunk.fill(0)
}
