/** Type-only Electron update declarations shared by the settings UI and Desktop compatibility checks. */

/** Classified failure copy selected by the Web locale without exposing raw updater diagnostics. */
export type DesktopUpdateFailureKind =
  | 'configuration'
  | 'check'
  | 'check-network'
  | 'download'
  | 'download-network'
  | 'download-space'
  | 'download-permission'
  | 'download-busy'
  | 'install'
  | 'install-network'
  | 'stop-failed'
  | 'tasks-changed'
  | 'tasks-unavailable'
  | 'fullscreen-timeout'

/** Public semantic preload fields consumed by the settings row. */
export interface DesktopUpdatePresentation {
  readonly phase: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'
  readonly version?: string
  readonly percent?: number
  readonly failure?: DesktopUpdateFailureKind
  readonly configurationError?: DesktopChannelState['error']
}

/** Optional carrier API; it cannot select artifacts or authorize installation. */
export interface DesktopUpdateBridge {
  readonly channels?: DesktopChannelBridge
  status(): Promise<DesktopUpdatePresentation>
  open(): Promise<void>
  subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void
}

/** Shared carrier status for the account row and collapsed sidebar badge. */
export interface DesktopUpdateView {
  readonly presentation?: DesktopUpdatePresentation
  readonly failed: boolean
  readonly opening: boolean
}

/** Shell-owned channel choices exposed through the isolated preload. */
export type DesktopUpdateChannel = 'nightly' | 'stable' | 'develop'

/** Current runtime selection and application status; failure never implies a successful switch. */
export interface DesktopChannelState {
  readonly channel: DesktopUpdateChannel | null
  readonly unlocked: boolean
  readonly changing: boolean
  readonly error?: 'read' | 'format' | 'channel' | 'cleanup'
}

/** Outcome of one UI action; failures are not global updater state. */
export type DesktopChannelChangeResult =
  | { readonly kind: 'applied' | 'unchanged'; readonly state: DesktopChannelState }
  | { readonly kind: 'failed'; readonly state: DesktopChannelState; readonly reason: 'save' | 'format' | 'permission' | 'apply' | 'uncertain' }

/** UI choices persist in the shell configuration, independently of Host settings. */
export interface DesktopChannelBridge {
  /** @returns Current shell selection and application status, without reading disk again. */
  get(): Promise<DesktopChannelState>
  /**
   * @param channel - Explicit user choice to persist and apply.
   * @returns The resulting selection or failure; it does not authorize installation.
   */
  set(channel: DesktopUpdateChannel): Promise<DesktopChannelChangeResult>
  /** @returns The result of explicitly confirming nightly eligibility and selecting nightly. */
  unlockNightly(): Promise<DesktopChannelChangeResult>
  /**
   * @param listener - Receives changes made from any Desktop window.
   * @returns Removes this window's subscription.
   */
  subscribe(listener: (state: DesktopChannelState) => void): () => void
}

/** One installer attached to a public release and usable on this host. */
export interface ClientReleaseAsset {
  readonly name: string
  readonly url: string
  readonly size: number
}

/** One public client release selected for this host. */
export interface ClientReleaseView {
  readonly version: string
  readonly publishedAt: string
  readonly prerelease: boolean
  readonly asset: ClientReleaseAsset
}

/** Update channel the client update list follows (Beta builds belong to `develop`). */
export type ClientUpdateChannel = 'stable' | 'develop' | 'nightly'

/** Installed shell version and public installers for the selected channel. */
export interface ClientUpdateSnapshot {
  readonly currentVersion: string
  readonly platform: string
  readonly arch: string
  readonly channel?: ClientUpdateChannel
  readonly latest?: ClientReleaseView
  readonly releases: readonly ClientReleaseView[]
}

/** One-click installer download feedback. */
export interface ClientUpdateProgress {
  readonly phase: 'downloading' | 'queued' | 'opening' | 'error'
  readonly version: string
  readonly percent?: number
  readonly message?: string
  readonly source?: 'github' | 'relay'
  readonly queuePosition?: number
  readonly queueTotal?: number
}

/** Shell-owned public installer discovery; installation still needs a native confirmation. */
export interface ClientUpdateBridge {
  list(): Promise<ClientUpdateSnapshot>
  download(version: string): Promise<{ ok: boolean; error?: string }>
  cancel(): Promise<void>
  subscribe(listener: (progress: ClientUpdateProgress) => void): () => void
}
