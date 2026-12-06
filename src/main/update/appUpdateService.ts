import type { ARXAppUpdateState } from '../../shared/update'

export const DEFAULT_UPDATE_INITIAL_DELAY_MS = 15_000
export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1_000

export interface AppUpdateCandidate {
  readonly version: string
  readonly opaque: unknown
}

export interface AppUpdaterPort {
  getPendingUpdate: () => Promise<AppUpdateCandidate | null>
  checkForUpdates: () => Promise<AppUpdateCandidate | null>
  downloadUpdate: (
    update: AppUpdateCandidate,
    onProgress: (percent: number) => void
  ) => Promise<void>
  waitExitThenApplyUpdate: (update: AppUpdateCandidate) => Promise<void>
}

export interface AppUpdateLogger {
  info: (message: string) => void
  error: (message: string, error?: unknown) => void
}

interface AppUpdateServiceOptions {
  readonly updater: AppUpdaterPort
  readonly currentVersion: string
  readonly enabled: boolean
  readonly initialDelayMs?: number
  readonly checkIntervalMs?: number
  readonly logger?: AppUpdateLogger
  readonly quitApplication?: () => void
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

export class AppUpdateService {
  readonly #updater: AppUpdaterPort
  readonly #enabled: boolean
  readonly #initialDelayMs: number
  readonly #checkIntervalMs: number
  readonly #logger: AppUpdateLogger
  readonly #quitApplication: () => void
  readonly #listeners = new Set<(state: ARXAppUpdateState) => void>()
  #state: ARXAppUpdateState
  #candidate: AppUpdateCandidate | null = null
  #started = false
  #initialCheckTimer: ReturnType<typeof setTimeout> | null = null
  #periodicCheckTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: AppUpdateServiceOptions) {
    this.#updater = options.updater
    this.#enabled = options.enabled
    this.#initialDelayMs =
      options.initialDelayMs ?? DEFAULT_UPDATE_INITIAL_DELAY_MS
    this.#checkIntervalMs =
      options.checkIntervalMs ?? DEFAULT_UPDATE_CHECK_INTERVAL_MS
    this.#logger = options.logger ?? console
    this.#quitApplication = options.quitApplication ?? (() => undefined)
    this.#state = {
      phase: options.enabled ? 'idle' : 'disabled',
      currentVersion: options.currentVersion,
      availableVersion: null,
      downloadPercent: null
    }
  }

  getState(): ARXAppUpdateState {
    return { ...this.#state }
  }

  onState(listener: (state: ARXAppUpdateState) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  startAutomaticChecks(): void {
    if (this.#started || !this.#enabled) return
    this.#started = true

    this.#initialCheckTimer = setTimeout(() => {
      this.#initialCheckTimer = null
      void this.checkForUpdates()
    }, this.#initialDelayMs)
    this.#periodicCheckTimer = setInterval(() => {
      void this.checkForUpdates()
    }, this.#checkIntervalMs)
  }

  stopAutomaticChecks(): void {
    if (this.#initialCheckTimer !== null) {
      clearTimeout(this.#initialCheckTimer)
      this.#initialCheckTimer = null
    }
    if (this.#periodicCheckTimer !== null) {
      clearInterval(this.#periodicCheckTimer)
      this.#periodicCheckTimer = null
    }
  }

  async checkForUpdates(): Promise<ARXAppUpdateState> {
    if (
      !this.#enabled ||
      this.#state.phase === 'checking' ||
      this.#state.phase === 'downloading' ||
      this.#state.phase === 'ready' ||
      this.#state.phase === 'installing'
    ) {
      return this.getState()
    }

    this.#setState({
      phase: 'checking',
      availableVersion: null,
      downloadPercent: null
    })
    try {
      const pending = await this.#updater.getPendingUpdate()
      if (pending) {
        this.#candidate = pending
        this.#setState({
          phase: 'ready',
          availableVersion: pending.version,
          downloadPercent: 100
        })
        return this.getState()
      }

      const update = await this.#updater.checkForUpdates()
      if (!update) {
        this.#candidate = null
        this.#setState({
          phase: 'idle',
          availableVersion: null,
          downloadPercent: null
        })
        return this.getState()
      }

      this.#setState({
        phase: 'downloading',
        availableVersion: update.version,
        downloadPercent: 0
      })
      await this.#updater.downloadUpdate(update, (percent) => {
        if (this.#state.phase !== 'downloading') return
        this.#setState({ downloadPercent: clampPercent(percent) })
      })

      const prepared = await this.#updater.getPendingUpdate()
      if (!prepared || prepared.version !== update.version) {
        throw new Error(
          `Downloaded ARX ${update.version} was not prepared for relaunch`
        )
      }
      this.#candidate = prepared
      this.#logger.info(`[update] ARX ${prepared.version} is ready to relaunch`)
      this.#setState({
        phase: 'ready',
        availableVersion: prepared.version,
        downloadPercent: 100
      })
    } catch (error: unknown) {
      this.#handleError(error)
    }
    return this.getState()
  }

  async restartAndInstall(): Promise<ARXAppUpdateState> {
    if (this.#state.phase !== 'ready' || !this.#candidate) {
      throw new Error('No verified ARX update is ready to install')
    }

    this.#setState({ phase: 'installing' })
    try {
      // Velopack's stable root launcher stays intact. Its updater waits for
      // ARX's normal before-quit cleanup, swaps only the versioned `current`
      // directory, rolls back on failure, and then launches the new version.
      await this.#updater.waitExitThenApplyUpdate(this.#candidate)
      this.#quitApplication()
    } catch (error: unknown) {
      this.#logger.error('[update] Automatic update installation failed', error)
      if (this.#candidate) {
        this.#setState({
          phase: 'ready',
          availableVersion: this.#candidate.version,
          downloadPercent: 100
        })
      } else {
        this.#handleError(error)
      }
      throw error
    }
    return this.getState()
  }

  #handleError(error: unknown): void {
    this.#logger.error('[update] Automatic update failed', error)
    this.#candidate = null
    this.#setState({
      phase: 'error',
      availableVersion: null,
      downloadPercent: null
    })
  }

  #setState(patch: Partial<ARXAppUpdateState>): void {
    this.#state = { ...this.#state, ...patch }
    const snapshot = this.getState()
    for (const listener of this.#listeners) listener(snapshot)
  }
}
