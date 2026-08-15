export type ARXAppUpdatePhase =
  | 'disabled'
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'error'

export interface ARXAppUpdateState {
  readonly phase: ARXAppUpdatePhase
  readonly currentVersion: string
  readonly availableVersion: string | null
  readonly downloadPercent: number | null
}

export interface ARXAppUpdateApi {
  getState: () => Promise<ARXAppUpdateState>
  restartAndInstall: () => Promise<ARXAppUpdateState>
  onState: (
    callback: (state: ARXAppUpdateState) => void
  ) => () => void
}
