import { ChainAdapterError } from '../errors'

export interface AdapterSourceFile {
  path: string
  source: string
}

export interface NetworkLeakViolation {
  path: string
  line: number
  rule: string
}

const SOURCE_RULES: ReadonlyArray<{
  name: string
  pattern: RegExp
}> = [
  {
    name: 'global-fetch',
    pattern: /(^|[^\w.$])fetch\s*\(/u
  },
  {
    name: 'global-fetch',
    pattern: /=\s*fetch\b/u
  },
  {
    name: 'global-fetch',
    pattern: /=\s*(?:globalThis|window|self)\.fetch\b/u
  },
  {
    name: 'global-fetch',
    pattern: /\b(?:globalThis|window|self)\.fetch\s*\(/u
  },
  {
    name: 'global-websocket',
    pattern: /\bnew\s+(?:globalThis\.)?WebSocket\s*\(/u
  },
  {
    name: 'global-eventsource',
    pattern: /\bnew\s+(?:globalThis\.)?EventSource\s*\(/u
  },
  {
    name: 'global-xml-http-request',
    pattern: /\bnew\s+(?:globalThis\.)?XMLHttpRequest\s*\(/u
  },
  {
    name: 'global-web-transport',
    pattern: /\bnew\s+(?:globalThis\.)?WebTransport\s*\(/u
  },
  {
    name: 'global-send-beacon',
    pattern: /\bnavigator\.sendBeacon\s*\(/u
  },
  {
    name: 'transport-constructor',
    pattern: /\bcreate(?:Test)?ChainTransport\b/u
  },
  {
    name: 'secret-boundary-constructor',
    pattern:
      /\b(?:new\s+(?:SensitiveBytes|PinnedWalletCoreBridge|NativeWalletCoreHost|SidecarWalletCoreHost)\s*\(|(?:createWalletCoreAdapterBridge|createChainAccountDeriver|createPreparedTransactionSigner)\s*\()/u
  },
  {
    name: 'builtin-network-loader',
    pattern:
      /\bprocess\.getBuiltinModule\s*\(\s*['"](?:node:)?(?:http|https|http2|net|tls|dns|dgram|child_process)['"]\s*\)/u
  }
]

const WHOLE_SOURCE_RULES: ReadonlyArray<{
  name: string
  pattern: RegExp
}> = [
  {
    name: 'direct-node-network-import',
    pattern:
      /\bimport\s+(?!type\b)(?:\{[^}]*\}|\*\s+as\s+\w+|\w+(?:\s*,\s*\{[^}]*\})?)\s+from\s*['"](?:node:)?(?:http|https|http2|net|tls|dns|dgram|child_process)['"]/gu
  },
  {
    name: 'direct-node-network-import',
    pattern:
      /\bimport\s*['"](?:node:)?(?:http|https|http2|net|tls|dns|dgram|child_process)['"]/gu
  },
  {
    name: 'direct-network-client-import',
    pattern:
      /\bimport\s+(?:\{[^}]*\}|\*\s+as\s+\w+|\w+(?:\s*,\s*\{[^}]*\})?)\s+from\s*['"](?:axios|got|undici|ws|isomorphic-ws|websocket)['"]/gu
  },
  {
    name: 'dynamic-network-import',
    pattern:
      /\b(?:import|require)\s*\(\s*['"](?:(?:node:)?(?:http|https|http2|net|tls|dns|dgram|child_process)|electron|axios|got|undici|ws|isomorphic-ws|websocket)['"]\s*\)/gu
  },
  {
    name: 'direct-electron-import',
    pattern:
      /\bimport\s+(?!type\b)(?:\{[^}]*\}|\*\s+as\s+\w+|\w+(?:\s*,\s*\{[^}]*\})?)\s+from\s*['"]electron['"]/gu
  }
]

export function auditAdapterSources(
  files: readonly AdapterSourceFile[]
): readonly NetworkLeakViolation[] {
  const violations: NetworkLeakViolation[] = []
  for (const file of files) {
    const lines = file.source.split(/\r?\n/u)
    lines.forEach((line, index) => {
      for (const rule of SOURCE_RULES) {
        if (rule.pattern.test(line)) {
          violations.push({
            path: file.path,
            line: index + 1,
            rule: rule.name
          })
        }
      }
    })
    for (const rule of WHOLE_SOURCE_RULES) {
      for (const match of file.source.matchAll(rule.pattern)) {
        const index = match.index ?? 0
        violations.push({
          path: file.path,
          line: file.source.slice(0, index).split(/\r?\n/u).length,
          rule: rule.name
        })
      }
    }
  }
  return violations.sort(
    (left, right) =>
      left.path.localeCompare(right.path) ||
      left.line - right.line ||
      left.rule.localeCompare(right.rule)
  )
}

export function assertNoAdapterNetworkLeaks(
  files: readonly AdapterSourceFile[]
): void {
  const violations = auditAdapterSources(files)
  if (violations.length === 0) return
  throw new ChainAdapterError(
    'network_policy_violation',
    'A chain adapter contains a direct network path',
    {
      diagnostic: violations
        .map((violation) => `${violation.path}:${violation.line} ${violation.rule}`)
        .join('\n')
    }
  )
}

/**
 * Runtime companion to the source audit. It blocks ambient browser-style
 * clients while an adapter test runs; Node socket imports are handled by the
 * static audit above.
 */
export async function withDirectNetworkBlocked<TResult>(
  operation: () => Promise<TResult> | TResult
): Promise<TResult> {
  const originalFetch = globalThis.fetch
  const webSocketDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'WebSocket'
  )
  const blocked = (): never => {
    throw new ChainAdapterError(
      'network_policy_violation',
      'Direct network access is disabled in chain adapter tests'
    )
  }
  globalThis.fetch = (async () => blocked()) as typeof fetch
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    writable: true,
    value: class BlockedWebSocket {
      constructor() {
        blocked()
      }
    }
  })
  try {
    return await operation()
  } finally {
    globalThis.fetch = originalFetch
    if (webSocketDescriptor) {
      Object.defineProperty(globalThis, 'WebSocket', webSocketDescriptor)
    } else {
      Reflect.deleteProperty(globalThis, 'WebSocket')
    }
  }
}
