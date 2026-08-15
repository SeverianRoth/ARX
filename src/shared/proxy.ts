export type ARXConnectionMode = 'unconfigured' | 'proxy' | 'vpn' | 'direct'
export type ARXSystemNetworkMode = Exclude<
  ARXConnectionMode,
  'unconfigured' | 'proxy'
>
export type ARXProxyProtocol = 'http' | 'https' | 'socks4a' | 'socks5'

export interface ARXProxyConfiguration {
  protocol: ARXProxyProtocol
  host: string
  port: number
  username?: string
  password?: string
  reuseSavedCredentials?: boolean
}

export interface ARXConfiguredProxy {
  protocol: ARXProxyProtocol
  host: string
  port: number
  hasAuthentication: boolean
}

export interface ARXProxyEndpoint {
  /** The private loopback route consumed by ARX's existing network clients. */
  protocol: 'socks5'
  host: string
  port: number
}

export interface ARXProxyStatus {
  mode: ARXConnectionMode
  configured: boolean
  ready: boolean
  endpoint?: ARXProxyEndpoint
  proxy?: ARXConfiguredProxy
  verifiedAt?: string
  exitIp?: string
  error?: string
}

export interface ARXProxyCheckResult {
  status: ARXProxyStatus
}

export interface ARXProxyApi {
  getStatus: () => Promise<ARXProxyStatus>
  requireSelection: () => Promise<ARXProxyCheckResult>
  configureAndCheck: (
    configuration: ARXProxyConfiguration
  ) => Promise<ARXProxyCheckResult>
  useSystemNetwork: (
    mode: ARXSystemNetworkMode
  ) => Promise<ARXProxyCheckResult>
}
