import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..')

function source(path: string): string {
  return readFileSync(join(ROOT, path), 'utf8')
}

describe('ARX notification UI and native boundary', () => {
  it('places a vertically centered bell after Update and before native controls', () => {
    const navigation = source('src/renderer/src/components/TopNavigation.tsx')
    const bell = source(
      'src/renderer/src/components/HeaderNotifications.tsx'
    )
    const actions = /<HeaderActions[^>]*>([\s\S]*?)<\/HeaderActions>/u.exec(
      navigation
    )?.[1]

    expect(actions).toMatch(
      /<HeaderUpdateAction\s*\/>[\s\S]*<HeaderNotifications\s*\/>/u
    )
    expect(navigation).toContain('top: 50%;')
    expect(navigation).toContain('right: 154px;')
    expect(navigation).toContain('transform: translateY(-50%);')
    expect(bell).toContain('<Bell')
    expect(bell).toContain("role=\"switch\"")
    expect(bell).toContain('Windows alerts supported by this build')
    expect(bell).toContain('markAllRead')
  })

  it('uses Electron native notifications from main and a typed narrow preload API', () => {
    const presenter = source(
      'src/main/notifications/electronNotificationPresenter.ts'
    )
    const preload = source('src/preload/index.ts')
    const ipc = source('src/main/notifications/notificationIpc.ts')

    expect(presenter).toContain("import { Notification } from 'electron'")
    expect(presenter).toContain('Notification.isSupported()')
    expect(presenter).toContain('notification.show()')
    expect(preload).toContain(
      "contextBridge.exposeInMainWorld('arxNotifications'"
    )
    expect(ipc).toContain('assertMainFrameIpcSender(event)')
    expect(ipc).toContain('ARX_NOTIFICATION_KINDS')
  })

  it('reconciles public history locally without polling hidden wallet profiles', () => {
    const app = source('src/renderer/src/App.tsx')

    expect(app).toContain('NOTIFICATION_HISTORY_REFRESH_INTERVAL_MS')
    expect(app).toContain('activeProfileBalanceChecksEnabled')
    expect(app).toContain('selectBackgroundHiddenAssetIds(')
    expect(app).toContain('profileState?.experienceMode')
    expect(app).toContain('refreshAssetPhase(monitoredAssetIds, true, false)')
    expect(app).toContain('waitForTransactionFlowIdle()')
  })

  it('observes durable swap, privacy, and update state instead of UI timers', () => {
    const main = source('src/main/index.ts')
    const walletIpc = source('src/main/wallet/ipc.ts')
    const funding = source(
      'src/main/privacy/anonymousFundingCoordinator.ts'
    )
    const privateOperations = source(
      'src/main/privacy/anonymousPrivateOperationCoordinator.ts'
    )

    expect(main).toContain('notificationService.observeUpdateState(state)')
    expect(main).toContain('notificationService.observeFundingOperation(operation)')
    expect(main).toContain('notificationService.observePrivateOperation(operation)')
    expect(walletIpc).toContain('notifications.observeSwapHistory')
    expect(funding).toContain("this.#transition(cached, 'spendable'")
    expect(funding).toContain('this.#emitOperationChanged(operation)')
    expect(privateOperations).toContain(
      'this.#emitOperationChanged(record.operation)'
    )
  })
})
