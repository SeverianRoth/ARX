export const ARX_NOTIFICATION_KINDS = [
  'incoming-transfer',
  'outgoing-transfer-confirmed',
  'outgoing-transfer-failed',
  'swap-confirmed',
  'swap-failed',
  'swap-refunded',
  'private-funds-available',
  'private-operation-confirmed',
  'private-operation-failed',
  'update-ready'
] as const

export type ARXNotificationKind = (typeof ARX_NOTIFICATION_KINDS)[number]

export interface ARXNotificationPreferences {
  readonly version: 1
  readonly enabled: Readonly<Record<ARXNotificationKind, boolean>>
}

export interface ARXNotificationItem {
  readonly id: string
  readonly kind: ARXNotificationKind
  readonly title: string
  readonly body: string
  readonly createdAt: string
  readonly read: boolean
}

export interface ARXNotificationState {
  readonly items: readonly ARXNotificationItem[]
  readonly unreadCount: number
  readonly preferences: ARXNotificationPreferences
  readonly nativeSupported: boolean
}

export interface ARXNotificationApi {
  getState(): Promise<ARXNotificationState>
  setPreference(
    kind: ARXNotificationKind,
    enabled: boolean
  ): Promise<ARXNotificationState>
  markRead(id: string): Promise<ARXNotificationState>
  markAllRead(): Promise<ARXNotificationState>
  dismiss(id: string): Promise<ARXNotificationState>
  clear(): Promise<ARXNotificationState>
  onState(callback: (state: ARXNotificationState) => void): () => void
}

export function defaultARXNotificationPreferences(): ARXNotificationPreferences {
  return {
    version: 1,
    enabled: Object.fromEntries(
      ARX_NOTIFICATION_KINDS.map((kind) => [kind, true])
    ) as Record<ARXNotificationKind, boolean>
  }
}
