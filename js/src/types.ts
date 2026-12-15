import type { Page, BrowserContext } from 'playwright-core'

export interface AntiDetectBrowserOptions {
  /** API key for the service */
  key: string
  /** Server URL, defaults to SaaS address */
  server?: string
  /** Local cache directory for kernel and profile data */
  cacheDir?: string
  /** Live view relay WebSocket URL */
  relayUrl?: string
  /** Relay host used for managed proxies. */
  proxyHost?: string
  /**
   * Sink for one-off advisory notices. Defaults to `console.log`; the MCP server
   * redirects it to stderr so notices cannot corrupt the JSON-RPC channel.
   */
  notify?: (message: string) => void
  /**
   * Default for `launch({ temporary })`. Temporary profiles live in their own
   * directory tree, so profile managers never enumerate throwaway runs.
   */
  temporary?: boolean
  /**
   * Report each launch's outcome (success, or a failure category such as
   * `timeout` or `concurrency`) to the API. Default true; `ANTIBROW_TELEMETRY=0`
   * also turns it off. No URLs, profile names, proxy details or error text are sent.
   */
  telemetry?: boolean
}

export interface LaunchOptions {
  /** Tags stored on the profile metadata when auto-creating it */
  tags?: string[]
  /** Group stored on the profile config when auto-creating it */
  group?: string
  /** Proxy address: protocol://user:pass@host:port */
  proxy?: string
  /** Managed proxy id. When set, the SDK activates it and injects it, taking precedence over `proxy`. */
  proxyId?: string
  /** Profile name for persistent browser data */
  profile: string
  /**
   * Text the kernel draws in front of the address bar, so several open windows
   * are tellable apart. Defaults to the profile name.
   */
  label?: string
  /**
   * @deprecated No longer has any effect. It used to colour a label injected
   * into the page; the label is drawn by the kernel now, and the kernel's
   * switch takes no colour.
   */
  color?: string
  /** Headless mode, default false */
  headless?: boolean
  /**
   * Whether the new window takes focus. Default true. `false` opens it behind
   * whatever is in front, so a launch does not interrupt what you are doing -
   * the window is still there, just not focused. Decided in the kernel, so
   * install the latest kernel for the profile before relying on it.
   */
  focusWindow?: boolean
  /** User data directory for this local profile */
  userDataDir?: string
  /** Enable live view streaming to the dashboard */
  liveView?: boolean | LiveViewStreamOptions
  /** Update this profile's kernel before launching, if a newer build exists. */
  updateKernelBeforeLaunch?: boolean
  /**
   * Simulate an Android phone running on this desktop/server, instead of a
   * desktop browser. Applies only when the profile is first created; an
   * existing profile keeps the device type frozen in its own persona.
   */
  deviceType?: 'desktop' | 'android'
  /**
   * Desktop OS for a new profile. Defaults to `macos` on a Mac (unless
   * `hardware` or `screenScale` is given) and `windows` elsewhere. `macos` uses
   * this Mac's own hardware; on other hosts it still launches, with a warning.
   */
  os?: 'windows' | 'macos'
  /**
   * Desktop hardware for a new Windows profile. `host` uses this computer's own
   * hardware (default on a Windows host); `generated` invents it.
   */
  hardware?: 'host' | 'generated'
  /**
   * Draw this profile's identity from the Real-device fingerprint library
   * instead of generating one (paid plans; the server rejects free-plan
   * requests). Applies only when the profile is first created.
   */
  realFingerprint?: boolean
  /** Hosts that skip the proxy (`example.com`, `*.example.com`, `10.0.0.0/8`, `<local>`). */
  proxyBypass?: string[]
  /** Hosts sent through a second proxy instead of the main one. Both proxies must be http or https. */
  splitProxy?: { proxy: string; hosts: string[] }
  /** Turn off this profile's Canvas and WebGL noise. */
  canvasNoise?: boolean
  /** Log the fingerprint APIs pages touch to `<profileDir>/fp-api-log.jsonl`. */
  apiLog?: import('./engine/persona').ApiLogMode
  /** Keep newly registered passkeys in this profile instead of asking. */
  webauthnCapture?: boolean
  /**
   * Re-derive the browser languages from the exit country on every launch.
   * Off by default: languages are fixed by the first launch's exit, since a
   * sudden language change on a logged-in identity stands out.
   */
  followExitLanguage?: boolean
  /**
   * Reopen the tabs the last session left. On by default. A registration or
   * warm-up run wants this off: the restored tabs arrive already logged in
   * somewhere else, and the site sees them.
   */
  restoreTabs?: boolean
  /**
   * Let Playwright take over downloads so `page.waitForEvent('download')` works.
   * Default false: files go where the browser itself puts them, under their real
   * names. With true they land in a temporary folder that is removed on disconnect.
   */
  playwrightDownloads?: boolean
  /**
   * Extra Chromium switches, appended after everything this SDK sets. Cross-origin
   * iframes are not exposed as debugger targets, so Playwright cannot reach inside
   * one; pass `['--fp-cdp-attach-iframes']` on the rare page that needs it.
   */
  args?: string[]
  /**
   * Leave the kernel running after this process exits.
   *
   * Off by default: a browser nobody closes keeps a whole Chromium resident and
   * holds a slot against the license's concurrency cap. Turn it on only if you
   * reconnect to the session later and take responsibility for closing it.
   */
  detached?: boolean
  /** Launch progress (kernel download percentage, archive restore, and so on). */
  onProgress?: (message: string) => void
  /**
   * Total budget for the launch in milliseconds (default 120000). Covers
   * preparation as well as the browser coming up: the license call, the cloud
   * archive probe, the proxy geo lookup. Downloading a kernel or transferring an
   * archive does not draw on it - those stop only if they stall outright, so a
   * first install on a slow line still works. 0 or negative means no limit.
   */
  timeoutMs?: number
  /** Overrides the constructor's `temporary`. Temporary profiles are local-only. */
  temporary?: boolean
  /**
   * Cloud sync for this profile. Left unset, the profile syncs only if the
   * server already knows the name - a launch never creates a cloud profile by
   * itself. `true` creates it; `false` keeps everything local.
   */
  sync?: boolean
}

export interface LiveViewStreamOptions {
  /** JPEG quality (1-100), default 60 */
  quality?: number
  /** Max frame width, default 1280 */
  maxWidth?: number
  /** Max frame height, default 720 */
  maxHeight?: number
  /** Send every Nth frame, default 2 */
  everyNthFrame?: number
}

export interface LaunchResult {
  /** Browser-like handle with close(). */
  browser: { close(): Promise<void> }
  /** Playwright BrowserContext connected to engine over CDP */
  context: BrowserContext
  /** First Page instance */
  page: Page
  /** Profile directory path */
  profileDir: string
  /** Live view info (only present when Live View is enabled) */
  liveView?: { sessionKey: string; viewUrl: string }
  /** Non-fatal launch warnings, e.g. a macOS profile on a non-Mac host. */
  warnings: string[]
}

/** Reference to a proxy carried in a synced profile config. */
export type SyncedProxyRef =
  | { kind: 'managed'; managedProxyId: string }
  | { kind: 'local'; localProxyId: string }

/** Portable profile config stored server-side; the identity stays local. */
export interface ProfileConfig {
  group?: string
  label?: string
  color?: string
  note?: string
  tags?: string[]
  proxy?: SyncedProxyRef
  /** Per-profile kernel switches. */
  canvasNoise?: boolean
  apiLog?: import('./engine/persona').ApiLogMode
  webauthnCapture?: boolean
  followExitLanguage?: boolean
  /** Fixed when the profile was created; travels so every machine shows the
   *  same identity before the profile is ever launched there. */
  deviceType?: import('./engine/persona').DeviceType
  os?: import('./engine/persona').DesktopOs
  hardware?: import('./engine/persona').PersonaHardware
  realFingerprint?: boolean
  /** Chrome major (150/151). Travels for the same reason deviceType does: a
   *  machine that has never opened the profile still has to know which kernel
   *  it runs, before any persona has been pulled down there. */
  kernelVersion?: string
  /** Hosts that skip the proxy. */
  proxyBypass?: string[]
  /** Hosts sent through a second proxy from the proxy list. */
  splitProxy?: { proxy: SyncedProxyRef; hosts: string[] } | null
}

/** Wire shape returned by the profile sync endpoints. */
export interface SyncedProfile {
  id: string
  name: string
  config: ProfileConfig | null
  tags?: string[]
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

/** Delta-pull envelope from GET /api/v1/profiles. */
export interface ProfileSyncPage {
  profiles: SyncedProfile[]
  serverTime: string
}

export interface McpSession {
  id: string
  /** Graceful kernel shutdown. Closing `context` only drops the CDP link. */
  browser: { close(): Promise<void> }
  context: BrowserContext
  page: Page
  profileDir: string
  profileName: string
  /** Profile tree plus name; two launches with the same key would share a directory. */
  launchKey?: string
  createdAt: Date
  liveViewStream?: import('./liveview').LiveViewStream
}

/** A user's own proxy definition. */
export interface ProxyConfig {
  type: 'SOCKS5' | 'HTTP' | 'SSH' | 'RELAY'
  host: string
  port: number
  username?: string
  password?: string
  label?: string
  country?: string
  /** The proxy url verbatim, for schemes that carry more than the fields above
   *  can hold (`relay://…?key=`, whose key selects the encrypted protocol).
   *  When present it is the source of truth; the fields are for display and
   *  de-duplication. */
  url?: string
}

/** Wire shape from the proxy-library sync endpoints. */
export interface SyncedProxy {
  id: string
  config: ProxyConfig | null
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

/** Delta-pull envelope from GET /api/v1/proxy-library. */
export interface ProxySyncPage {
  proxies: SyncedProxy[]
  serverTime: string
}

