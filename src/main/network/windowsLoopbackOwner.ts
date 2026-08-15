import { execFile } from 'node:child_process'
import { join } from 'node:path'

const NETSTAT_TIMEOUT_MS = 2_000
const NETSTAT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024

function validPort(port: number): boolean {
  return Number.isSafeInteger(port) && port >= 1 && port <= 65_535
}

/**
 * Parse only IPv4 loopback TCP listener rows. The remote endpoint of a
 * Windows listening socket is always 0.0.0.0:0, so this does not depend on a
 * localized LISTENING label.
 */
export function parseWindowsLoopbackListenerPids(
  output: string,
  port: number
): readonly number[] {
  if (!validPort(port)) throw new Error('The loopback listener port is invalid')
  const localEndpoint = `127.0.0.1:${port}`
  const pids = new Set<number>()
  for (const line of output.split(/\r?\n/u)) {
    const fields = line.trim().split(/\s+/u)
    if (
      fields.length < 5 ||
      fields[0]?.toUpperCase() !== 'TCP' ||
      fields[1] !== localEndpoint ||
      fields[2] !== '0.0.0.0:0'
    ) {
      continue
    }
    const pid = Number(fields.at(-1))
    if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid)
  }
  return [...pids].sort((left, right) => left - right)
}

async function readWindowsTcpTable(): Promise<string> {
  if (process.platform !== 'win32') {
    throw new Error('Windows loopback ownership checks require Windows')
  }
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const executable = join(systemRoot, 'System32', 'netstat.exe')
  return await new Promise<string>((resolve, reject) => {
    execFile(
      executable,
      ['-a', '-n', '-o', '-p', 'TCP'],
      {
        windowsHide: true,
        shell: false,
        encoding: 'utf8',
        timeout: NETSTAT_TIMEOUT_MS,
        maxBuffer: NETSTAT_MAX_OUTPUT_BYTES
      },
      (error, stdout) => {
        if (error) {
          reject(new Error('ARX could not inspect the Windows TCP owner table', {
            cause: error
          }))
          return
        }
        resolve(stdout)
      }
    )
  })
}

/**
 * Return false while the expected child has not bound yet. A listener owned
 * by any other process is a terminal security failure, not a retry signal.
 */
export async function isWindowsLoopbackListenerOwnedBy(
  port: number,
  expectedPid: number
): Promise<boolean> {
  if (!Number.isSafeInteger(expectedPid) || expectedPid <= 0) {
    throw new Error('The native child process ID is invalid')
  }
  const owners = parseWindowsLoopbackListenerPids(
    await readWindowsTcpTable(),
    port
  )
  if (owners.some((owner) => owner !== expectedPid)) {
    throw new Error('The reserved loopback port was captured by another process')
  }
  return owners.length === 1 && owners[0] === expectedPid
}
