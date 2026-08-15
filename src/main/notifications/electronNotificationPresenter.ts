import { Notification } from 'electron'

import type { ARXNotificationItem } from '../../shared/notifications'
import type { ARXNativeNotificationPresenter } from './notificationService'

export class ElectronNotificationPresenter
  implements ARXNativeNotificationPresenter
{
  readonly #enabled: boolean
  readonly #icon: string
  readonly #focusApplication: () => void
  readonly #active = new Map<string, Notification>()

  constructor(options: {
    readonly enabled: boolean
    readonly icon: string
    readonly focusApplication: () => void
  }) {
    this.#enabled = options.enabled
    this.#icon = options.icon
    this.#focusApplication = options.focusApplication
  }

  isSupported(): boolean {
    return this.#enabled && Notification.isSupported()
  }

  show(item: ARXNotificationItem): void {
    if (!this.isSupported()) return
    const notification = new Notification({
      id: item.id,
      groupId: 'arx-wallet',
      groupTitle: 'ARX Wallet',
      title: item.title,
      body: item.body,
      icon: this.#icon,
      silent: false,
      timeoutType: 'default',
      urgency: 'normal'
    })
    this.#active.set(item.id, notification)
    const release = (): void => {
      this.#active.delete(item.id)
    }
    notification.once('click', () => {
      release()
      this.#focusApplication()
    })
    notification.once('close', release)
    notification.show()
  }
}
