const IPC_ERROR_PREFIX =
  /^Error invoking remote method '[^']+': (?:(?:[A-Za-z_$][\w$]*)?Error:\s*)?/u

export function stripIpcErrorPrefix(error: unknown, fallback: string): string {
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'object' &&
          error !== null &&
          'message' in error &&
          typeof error.message === 'string'
        ? error.message
        : typeof error === 'string'
          ? error
          : ''
  const cleaned = rawMessage.replace(IPC_ERROR_PREFIX, '').trim()
  return cleaned || fallback
}
