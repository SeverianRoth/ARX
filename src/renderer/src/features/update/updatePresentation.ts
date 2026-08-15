import type { ARXAppUpdateState } from '../../../../shared/update'

export function isReadyToRestartForUpdate(
  state: ARXAppUpdateState | null
): boolean {
  return state?.phase === 'ready'
}
