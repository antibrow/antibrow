import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  ensureKernel,
  KERNEL_VERSIONS,
  defaultKernelVersion,
  findKernelVersion,
  findKernelVersionStrict,
  normalizeKernelVersion,
  refreshKernelVersions,
  kernelUpdateStatus,
  newerKernelThan,
  kernelSupportsAndroid,
  kernelReadsAppLocaleFromConfig,
  resolveAndroidKernel,
  ANDROID_MIN_KERNEL_VERSION,
  installedKernelBuild,
  type KernelVersion,
} from './downloader'
import { assertPersonaOs, personaHostWarnings, loadOrGeneratePersona, readPersona, settlePersonaLanguages, writePersona, withKernelVersion, type ApiLogMode, type DesktopOs, type DeviceType, type Persona, type PersonaHardware, type PersonaInit, type ScreenScale } from './persona'
import { fetchRealDevice } from './devices'
import { lookupDirectGeo, lookupProxyGeo, type ProxyGeo } from './geoip'
import { getLicenseToken } from './license'
import { assertProxyRouting } from './route-rules'
import { assertProfileNotInUse, launchKernel, type KernelSession, type SplitProxyOption } from './launcher'
import { hasSavedTabsSnapshot, restoreSavedTabs, snapshotSavedTabs } from './saved-tabs'
import {
  downloadProfileCache,
  uploadProfileCache,
  readArchiveVersion,
  writeArchiveVersion,
  clearArchiveVersion,
} from './profile-cache'
import { resolveProfileDir, resolveProfileDirSync, readProfileMeta, settleCryptState, type ProfileRootOptions } from './profile-dir'
import { guardSession } from './exit-hooks'
import { Deadline, withDeadline } from './deadline'
import { killPidTree, registerKernel, reapOrphans, unregisterKernel } from './reaper'
import { fetchProfileCryptKey, resolveCryptKey } from './crypt-key'

export { KERNEL_VERSIONS, DEFAULT_KERNEL_VERSION, defaultKernelVersion, ensureKernel, isKernelInstalled, findKernelVersion, findKernelVersionStrict, normalizeKernelVersion, migrateLegacyKernelDirs, listInstalledKernels, kernelDirSize, deleteKernel, kernelDir, kernelAvailableOnPlatform, kernelsForPlatform, allKernelVersions, registerKernelVersions, fetchRemoteKernelVersions, refreshKernelVersions, loadCachedKernelVersions, assertTrustedKernelUrl, UntrustedKernelSourceError, KERNEL_MANIFEST_URL, KERNEL_MANIFEST_TTL_MS, KERNEL_VERSION_CACHE_FILE, currentPlatform, installedKernelBuild, writeInstalledKernelBuild, kernelUpdateStatus, installedKernelUpdates, newerKernelThan, kernelSupportsAndroid, kernelReadsAppLocaleFromConfig, kernelVersionAtLeast, androidCapableKernels, resolveAndroidKernel, ANDROID_MIN_KERNEL_VERSION, APP_LOCALE_MIN_KERNEL_VERSION, APP_LOCALE_MIN_KERNEL_BUILD } from './downloader'
export type { KernelVersion, KernelUpdateStatus, NewerKernel } from './downloader'
export type { KernelSession as EngineSession } from './launcher'
export type { SplitProxyOption } from './launcher'
export { downloadProfileCache, uploadProfileCache, packProfileCache, packProfileCacheWithReport, lastProfilePackReport, unpackProfileCache, exportProfileArchive, importProfileArchive, PROFILE_ARCHIVE_EXT, ARCHIVE_VERSION_FILE, readArchiveVersion, writeArchiveVersion, clearArchiveVersion, normalizeArchiveVersion } from './profile-cache'
export type { ProfilePackReport, ProfilePackResult } from './profile-cache'
export type { PortableProfileMeta, ImportedProfileMeta } from './profile-cache'
export { generatePersona, loadOrGeneratePersona, readPersona, writePersona, withKernelVersion, withScreenScale, sanitizePersonaGpu, personaHostWarnings, MACOS_PERSONA_ON_FOREIGN_HOST, HOST_HARDWARE_UNAVAILABLE, usesHostHardware, PERSONA_OS_INVALID } from './persona'
export type { Persona, ApiLogMode, DeviceType, DesktopOs, PersonaHardware, ScreenScale, CapturedFacts, PersonaInit } from './persona'
export { fetchRealDevice } from './devices'
export type { RealDevice } from './devices'
export { getLicenseToken, fetchLicenseToken, type LicenseInfo } from './license'
export { lookupProxyGeo as lookupEngineProxyGeo, lookupDirectGeo, probeProxyExit, geoTargets, parseGeoBody, type ProxyGeo, type ProxyProbeResult, type GeoTarget, type ProbeOptions } from './geoip'
export { resolveProfileDir, resolveProfileDirSync, listProfileEntries, readProfileMeta, writeProfileMeta, isProfileEncrypted, markProfileEncrypted, unmarkProfileEncrypted, readCryptState, writeCryptState, settleCryptState, isCryptKeyPending, markCryptKeyPending, clearCryptKeyPending, profileCryptMarker, CRYPT_STATE_FILE, CRYPT_PENDING_FILE, sanitizeProfileName, profilesRoot, TEMPORARY_PROFILES_DIR } from './profile-dir'
export type { CryptSettlement } from './profile-dir'
export { fetchProfileCryptKey, parseCryptKeyBody, resolveCryptKey } from './crypt-key'
export { exportProfileArchiveAsync, runCryptRekey, buildRekeyArgs, parseRekeyCode, CryptRekeyError, NO_CRYPT_KEY, REKEY_TIMEOUT_CODE } from './crypt-rekey'
export type { ExportProfileArchiveOptions, CryptRekeyOptions, RekeyRequest, RekeyRunner } from './crypt-rekey'
export type { ProfileEntry, ProfileMeta, ResolvedProfile, ProfileRootOptions } from './profile-dir'

export { LaunchTimeoutError } from './deadline'
export { ProfileInUseError } from './launcher'
export { StallTimeoutError } from './stall'

export function defaultCacheDir(): string {
  return path.join(os.homedir(), '.anti-detect-browser')
}

export interface OpenProfileOptions {
  /** API key, exchanged for a license token. */
  key?: string
  /** License server base URL. */
  server?: string
  /** Profile name; also the cache subdirectory. */
  profileName: string
  /** Address-bar label. Defaults to profileName. */
  label?: string
  /** Pre-fetched license token, used instead of requesting a new one. */
  licenseToken?: string
  /** Pre-fetched encryption key, used instead of asking the server for one.
   *  Ignored unless the profile directory is marked as created under a key. */
  cryptKey?: string
  /** Where the encryption key comes from when the profile needs one. Defaults
   *  to this account's own profile endpoint; a guest passes the shared one. */
  getCryptKey?: () => Promise<string | undefined>
  /** Proxy URL: scheme://user:pass@host:port */
  proxyUrl?: string
  /** Resolved after the kernel is in place; wins over `proxyUrl`. A managed
   *  credential is single-session, and a first launch on a new machine spends
   *  many minutes downloading a kernel before the browser exists - one taken
   *  before that download can be dead by the time it is used. */
  getProxyUrl?: () => Promise<string | undefined>
  /** Hosts that skip the proxy. Ignored without a proxy. */
  proxyBypass?: string[]
  /** Hosts sent through a second http(s) proxy instead of the main one. */
  splitProxy?: SplitProxyOption
  headless?: boolean
  /** Whether the new window takes focus. Default true. */
  focusWindow?: boolean
  /** Presigned download URL for the profile archive (restores browser state). */
  archiveGetUrl?: string
  /** The cloud archive's generation. Equal to the local marker means this
   *  machine already holds it and the restore is skipped. */
  archiveVersion?: string
  /** Prefer `getArchivePutUrl`: a presign rarely outlives a browsing session. */
  archivePutUrl?: string
  /** Resolved after exit; wins over `archivePutUrl`. Undefined skips the upload. */
  getArchivePutUrl?: () => Promise<string | undefined>
  /** Root cache directory. Defaults to ~/.anti-detect-browser */
  cacheDir?: string
  /** Explicit profile directory; takes precedence over cacheDir + profileName. */
  profileDir?: string
  /** Use the temporary profile tree. Never touches the server. */
  temporary?: boolean
  /** Cloud row id the caller already holds; saves a duplicate profile GET. */
  serverProfileId?: string
  /** Skip the profile lookup because this account has no cloud profiles at all
   *  (no sync on the plan). Set by `launch()`; direct callers that do not know
   *  the plan should leave it off. */
  skipServerLookup?: boolean
  /** For new profiles only; existing ones use their persona's version. */
  kernelVersion?: string
  /** Pull a newer build of this profile's kernel before launching. */
  updateKernelBeforeLaunch?: boolean
  /** Kernel manifest to use instead of the one the server's config names. */
  kernelManifestUrl?: string
  /** Download kernels only from these hosts over https (`UntrustedKernelSourceError` otherwise). */
  trustedKernelHosts?: string[]
  /** Per-profile kernel behaviour. Omitted = kernel defaults. */
  canvasNoise?: boolean
  apiLog?: ApiLogMode
  webauthnCapture?: boolean
  /** Re-derive languages from the exit country on every launch, not just the first. Default false. */
  followExitLanguage?: boolean
  /** Reopen the previous session's tabs. Default true. */
  restoreTabs?: boolean
  /** Let this session's tabs become the ones the profile reopens. Default false:
   *  a scripted session leaves them as it found them. For a person's own browsing. */
  saveTabs?: boolean
  /** Hand downloads to Playwright (download events) instead of the browser. Default false. */
  playwrightDownloads?: boolean
  /** Device profile. New profiles only; an existing one keeps its own. */
  deviceType?: DeviceType
  /** Desktop OS for a new profile; `macos` takes its hardware from a Mac host. New profiles only. */
  os?: DesktopOs
  /** Desktop hardware for a new Windows profile; `host` uses this computer's own. Defaults to `host` on a Windows host. New profiles only. */
  hardware?: PersonaHardware
  /** Windows display scale for a new generated Windows profile; `host` reports this computer's own screen. New profiles only. */
  screenScale?: ScreenScale
  /** Draw the identity from the real-device library (paid). New profiles only. */
  realFingerprint?: boolean
  onProgress?: (message: string) => void
  /** Advice worth seeing without a progress listener, such as a newer kernel. Defaults to `onProgress`, else stderr. */
  onNotice?: (message: string) => void
  /** Fires once per kernel download this launch had to do (first install or forced update). */
  onKernelDownload?: (e: { ok: boolean; version: string; error?: unknown }) => void
  /** Fires once the kernel version this launch will run is settled, before it is installed or started. */
  onKernelResolved?: (version: string) => void
  /** `download` runs before launch, `upload` after openProfile has returned. */
  onArchiveSync?: (e: ArchiveSyncEvent) => void
  /**
   * Leave the kernel running when this process exits, and keep it out of the
   * orphan registry. For callers that reconnect to it later (the MCP server);
   * for everyone else this would be the leak, not the feature.
   */
  detached?: boolean
  /**
   * Total budget for the whole launch, not just the kernel spawn: the license
   * call, the archive probe and the proxy geo lookup all draw on it. Kernel
   * downloads and archive transfers are excluded - those are bounded by a stall
   * timeout instead, since a first install is legitimately hundreds of MB.
   */
  timeoutMs?: number
  /**
   * Extra Chromium switches, appended after everything this SDK sets. Cross-origin
   * iframes are not exposed as debugger targets, so Playwright cannot reach inside
   * one; pass `['--fp-cdp-attach-iframes']` on the rare page that needs it.
   */
  args?: string[]
}

export interface ArchiveSyncEvent {
  phase: 'download' | 'upload'
  state: 'start' | 'done' | 'error'
  /** Set when state is 'error'; sync failure never throws. */
  error?: string
}

export interface OpenedProfile extends KernelSession {
  /** Proxy exit geo from this launch; the same lookup that set the timezone. */
  geo?: ProxyGeo
  /** The kernel major this launch settled on, after the archive restore and any
   *  version reconciliation. The caller's requested version is not it. */
  kernelVersion: string
  /** Stable ids such as `macos-persona-on-non-mac-host`; the launch still went ahead. */
  warnings: string[]
  /** The exit-triggered upload; prefer `onArchiveSync` over polling it. */
  archiveUpload?: Promise<void>
}

/**
 * Decide what identity a brand-new profile gets. Runs after the archive is
 * restored, because persona.json travels inside the archive - checking earlier
 * would mint a fresh identity for a profile that already has one on another
 * machine.
 */
export async function resolvePersonaInit(
  profileDir: string,
  opts: Pick<OpenProfileOptions, 'deviceType' | 'os' | 'hardware' | 'screenScale' | 'realFingerprint' | 'key' | 'server' | 'cacheDir'>,
  hostPlatform: string = process.platform,
): Promise<PersonaInit | undefined> {
  if (fs.existsSync(path.join(profileDir, 'persona.json'))) return undefined
  // Detectors flag a Windows persona on Apple hardware, so a Mac defaults to its own OS.
  // An explicit hardware or screen scale asks for a Windows persona.
  const os = opts.os ?? (hostPlatform === 'darwin' && opts.deviceType !== 'android' && !opts.realFingerprint &&
    opts.hardware === undefined && opts.screenScale === undefined ? 'macos' : undefined)
  const wantsWindowsDesktop = opts.deviceType !== 'android' && os !== 'macos' && !opts.realFingerprint
  // A chosen screen scale implies generated hardware, which is the only kind it applies to.
  const hardware = opts.hardware ?? (wantsWindowsDesktop && hostPlatform === 'win32' && opts.screenScale === undefined ? 'host' : undefined)
  if (!opts.deviceType && !opts.realFingerprint && !os && !hardware && opts.screenScale === undefined) return undefined
  assertPersonaOs({ deviceType: opts.deviceType, os, hardware, screenScale: opts.screenScale }, opts.realFingerprint)
  const device = opts.realFingerprint
    ? await fetchRealDevice({
        os: opts.deviceType === 'android' ? 'android' : 'windows',
        key: opts.key,
        server: opts.server,
        cacheDir: opts.cacheDir,
      })
    : undefined
  return { deviceType: opts.deviceType, device, os, hardware, screenScale: opts.screenScale }
}

/** An Android config on a pre-mobile kernel is worse than no Android at all. */
export function assertAndroidKernel(version: string | undefined): void {
  if (kernelSupportsAndroid(version)) return
  throw new Error(
    `Android profiles need kernel ${ANDROID_MIN_KERNEL_VERSION} or newer; this install reports ` +
      `version "${version ?? 'unknown'}". Update the kernel and retry.`,
  )
}

/**
 * Whether the cloud archive has to be laid over this profile. Equality, not
 * ordering - an ETag has none. The case that matters: the last upload failed, so
 * the cloud still holds the generation this machine has, and restoring it would
 * erase newer local work (a kernel switch included: persona.json is in the
 * archive and the restore runs before it is read).
 */
export function shouldRestoreArchive(local: string | undefined, server: string | undefined): boolean {
  return !(server && local && local === server)
}

export interface SetProfileKernelVersionOptions extends ProfileRootOptions {
  /** Target kernel, e.g. "151". A legacy full version string is accepted. */
  version: string
  /** Profile to move; ignored when `profileDir` is given. */
  profileName?: string
  profileDir?: string
  cacheDir?: string
  /**
   * The profile's cloud archive. Given it, the switch is committed there before
   * this resolves; without it the switch is local to this directory and the
   * next restore replaces it.
   */
  archive?: {
    /** Presigned GET for the current cloud copy. */
    getUrl?: string
    /** Its generation, compared against this directory's marker. */
    version?: string
    /** Resolved at the moment of upload - a presign rarely outlives the pack. */
    getPutUrl?: () => Promise<string | undefined>
  }
}

/**
 * Move an existing profile to another kernel major, keeping its identity: only
 * the three version-derived persona fields change.
 *
 * With `archive`, the whole thing is one committed operation: the current cloud
 * copy comes down first (another machine may hold a newer one), the persona
 * moves, and the result goes back up - and a failed upload rolls the persona
 * back rather than leaving the switch half-made. That is what makes the switch
 * hold everywhere, including a second cache directory on this same machine:
 * they all restore from the archive, and the archive now carries it.
 */
const kernelNoticesShown = new Set<string>()

/** Once per process per finding: a launch loop must not repeat it every time. */
export function noticeNewerKernel(
  cacheDir: string,
  kv: KernelVersion,
  opts: Pick<OpenProfileOptions, 'updateKernelBeforeLaunch' | 'onNotice' | 'onProgress'>,
): void {
  const newer = newerKernelThan(cacheDir, kv.version)
  const messages: [string, string][] = []
  if (newer.build && !opts.updateKernelBeforeLaunch) {
    messages.push([
      `build:${kv.version}:${newer.build.available}`,
      `A newer build of kernel ${kv.label} is available (installed ${newer.build.installed}, latest ${newer.build.available}). ` +
        'Launch with updateKernelBeforeLaunch: true to install it.',
    ])
  }
  if (newer.version) {
    messages.push([
      `version:${kv.version}:${newer.version}`,
      `Chrome ${newer.version} is available; this profile stays on ${kv.label} until you move it with setProfileKernelVersion().`,
    ])
  }
  const sink = opts.onNotice ?? opts.onProgress ?? ((m: string) => console.error(`[anti-detect-browser] ${m}`))
  for (const [id, message] of messages) {
    if (kernelNoticesShown.has(id)) continue
    kernelNoticesShown.add(id)
    sink(message)
  }
}

export async function setProfileKernelVersion(opts: SetProfileKernelVersionOptions): Promise<Persona> {
  const cacheDir = opts.cacheDir ?? defaultCacheDir()
  const dir = opts.profileDir
    ?? (opts.profileName && resolveProfileDirSync(cacheDir, opts.profileName, { temporary: opts.temporary }).dir)
  if (!dir) throw new Error('setProfileKernelVersion needs a profileDir or a profileName')

  // Start from the cloud copy: moving a stale local one and uploading it would
  // discard whatever another machine last saved.
  if (opts.archive?.getUrl && shouldRestoreArchive(readArchiveVersion(dir), opts.archive.version)) {
    if (await downloadProfileCache(opts.archive.getUrl, dir)) {
      if (opts.archive.version) writeArchiveVersion(dir, opts.archive.version)
      else clearArchiveVersion(dir)
    }
  }

  const persona = readPersona(dir)
  if (!persona) {
    throw new Error(
      `Profile at ${dir} has no persona yet, so there is no identity to move. ` +
        'Create it with openProfile({ kernelVersion }) instead.',
    )
  }

  // Versions published after this release exist only in the manifest, and the
  // lookup is strict for the same reason the Android one is: silently answering
  // with the compiled-in default would leave the profile on its old kernel while
  // reporting the new one.
  await refreshKernelVersions(cacheDir)
  const kv = findKernelVersionStrict(opts.version)
  if (persona.deviceType === 'android') assertAndroidKernel(kv.version)

  const next = withKernelVersion(persona, kv.version)
  writePersona(dir, next)

  const getPutUrl = opts.archive?.getPutUrl
  if (getPutUrl) {
    try {
      const putUrl = await getPutUrl()
      if (putUrl) {
        const generation = await uploadProfileCache(dir, putUrl)
        if (generation) writeArchiveVersion(dir, generation)
        else clearArchiveVersion(dir)
      }
    } catch (error) {
      // A switch that reached this directory but not the cloud is the drift
      // this function exists to prevent: the caller would report the new
      // version while every other copy still restores the old one.
      writePersona(dir, persona)
      throw error
    }
  }
  return next
}

/**
 * Say so when a restore just changed which browser core this profile runs.
 *
 * The cloud copy is authoritative, so the swap itself is correct - but in
 * silence it is indistinguishable from the profile having always been on that
 * version, which is what makes "the app says 152 and it launched 150" so hard
 * to explain.
 */
export function reportRestoredKernelChange(
  profileDir: string,
  before: string | undefined,
  onProgress?: (message: string) => void,
): void {
  if (!before || !onProgress) return
  const after = normalizeKernelVersion(readPersona(profileDir)?.kernelVersion)
  if (!after || after === normalizeKernelVersion(before)) return
  onProgress(`Cloud archive moved this profile from Chrome ${normalizeKernelVersion(before)} to ${after}`)
}

/**
 * Bring a profile's persona onto the kernel version its caller believes it is
 * running, and report either way.
 *
 * Callers that keep their own registry (the desktop app, a launcher script)
 * hand `openProfile` a stored kernel version on every launch, while the version
 * that actually runs comes from persona.json. The two drift apart whenever the
 * stored one moves on its own - cloud sync copies that field between machines
 * and never touches the profile directory - and the drift used to be silent:
 * the row read 152, the browser launched 150 and introduced itself as Chrome
 * 150 to every site.
 *
 * A refused move is reported, not thrown: the persona's own version is a
 * working launch, and breaking it would be a worse answer than running the
 * older kernel with the reason said out loud.
 */
export async function reconcileKernelVersion(opts: {
  profileDir: string
  persona: Persona
  /** The caller's stored version, if it keeps one. */
  requested?: string
  cacheDir: string
  onProgress?: (message: string) => void
}): Promise<Persona> {
  // Both sides are normalised: profiles created before the majors-only change
  // still carry the full four-segment string, which is never rewritten just for
  // being read, and a raw comparison would call that a mismatch.
  const requested = normalizeKernelVersion(opts.requested)
  if (!requested || requested === normalizeKernelVersion(opts.persona.kernelVersion)) return opts.persona
  try {
    const next = await setProfileKernelVersion({
      profileDir: opts.profileDir, version: requested, cacheDir: opts.cacheDir,
    })
    opts.onProgress?.(
      `Moving profile from Chrome ${opts.persona.kernelVersion} to ${next.kernelVersion}`,
    )
    return next
  } catch (error) {
    opts.onProgress?.(
      `Cannot move this profile to Chrome ${requested}, launching on ` +
      `${opts.persona.kernelVersion}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return opts.persona
  }
}

/**
 * Restore the archive, load the persona, download the kernel it requires, look
 * up the proxy timezone, launch over CDP, and upload the archive on exit.
 */
export const DEFAULT_LAUNCH_TIMEOUT_MS = 120_000

export async function openProfile(opts: OpenProfileOptions): Promise<OpenedProfile> {
  // Before the kernel download, geo lookups and license call, not after them.
  // A minted proxy (getProxyUrl) is a relay, which cannot carry a split.
  assertProxyRouting({ ...opts, proxyUrl: opts.getProxyUrl ? 'relay://pending' : opts.proxyUrl })
  const budget = new Deadline(opts.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS)
  // Published for the whole call, so every HTTP request inside shrinks to fit
  // what is left rather than each carrying its own unrelated timeout.
  try {
    return await withDeadline(budget, () => openProfileWithin(opts, budget))
  } finally {
    budget.end()
  }
}

async function openProfileWithin(opts: OpenProfileOptions, budget: Deadline): Promise<OpenedProfile> {
  const cacheDir = opts.cacheDir ?? defaultCacheDir()
  // Kill whatever the last run leaked before adding one more kernel to it.
  try {
    reapOrphans(cacheDir)
  } catch {
    // Housekeeping never fails a launch.
  }
  // An explicit directory wins: callers that keep their own profile registry
  // (the desktop app) already know which directory this profile owns. Its own
  // record still names it, though - that record is the directory's identity,
  // and the archive is addressed by name.
  budget.check('resolving the profile directory')
  const resolved = opts.profileDir
    ? {
        dir: opts.profileDir,
        id: readProfileMeta(opts.profileDir)?.id ?? path.basename(opts.profileDir),
        name: readProfileMeta(opts.profileDir)?.name ?? opts.profileName,
      }
    : await resolveProfileDir({
        cacheDir,
        profileName: opts.profileName,
        key: opts.key,
        server: opts.server,
        temporary: opts.temporary,
        skipServerLookup: opts.skipServerLookup,
        serverId: opts.serverProfileId,
        onProgress: opts.onProgress,
      })
  const profileDir = resolved.dir
  fs.mkdirSync(profileDir, { recursive: true })
  // Owed by a scripted session that died before its exit hook. Before the cloud
  // restore, which is free to replace it, and never under a kernel still running.
  if (hasSavedTabsSnapshot(profileDir)) {
    assertProfileNotInUse(path.join(profileDir, 'user-data'))
    restoreSavedTabs(profileDir)
  }

  // Restore first: persona.json carries the kernel version read below.
  const kernelBeforeRestore = readPersona(profileDir)?.kernelVersion
  if (opts.archiveGetUrl) {
    if (!shouldRestoreArchive(readArchiveVersion(profileDir), opts.archiveVersion)) {
      opts.onProgress?.('Profile archive already current; skipping restore')
    } else {
      opts.onProgress?.('Restoring profile archive')
      budget.check('restoring the cloud archive')
      opts.onArchiveSync?.({ phase: 'download', state: 'start' })
      // Outside the budget: an archive is as big as the browsing history in it,
      // and the transfer has a stall timeout of its own.
      await budget.paused(() => downloadProfileCache(opts.archiveGetUrl as string, profileDir)).then(
        (restored) => {
          if (restored && opts.archiveVersion) writeArchiveVersion(profileDir, opts.archiveVersion)
          opts.onArchiveSync?.({ phase: 'download', state: 'done' })
        },
        (e: unknown) => opts.onArchiveSync?.({ phase: 'download', state: 'error', error: errText(e) }),
      )
      reportRestoredKernelChange(profileDir, kernelBeforeRestore, opts.onProgress)
    }
  }

  // After the restore, before the kernel install: crypt-state.json rides in the
  // archive, so on a second machine the restore is what tells us this profile's
  // data is encrypted. The directory decides - a key is never fetched without
  // its say-so, and a key that cannot be obtained fails the launch here rather
  // than being downgraded into a launch without the flag.
  //
  // Settled first, against the data the restore just laid down: it closes out a
  // previous session the kernel already answered (including one that ended in a
  // crash, before the exit hook below could run) and corrects a mark that data
  // contradicts, so what follows reads a directory that agrees with itself.
  settleCryptState(profileDir)
  if (!opts.saveTabs) snapshotSavedTabs(profileDir)
  const cryptKey = await resolveCryptKey({
    profileDir,
    cryptKey: opts.cryptKey,
    getCryptKey:
      opts.getCryptKey ??
      (opts.key
        ? () => fetchProfileCryptKey({ key: opts.key as string, server: opts.server, name: resolved.name })
        : undefined),
  })

  // Versions newer than this release exist only in the manifest, so resolve the
  // catalogue first. `updateKernelBeforeLaunch` acts on the published build, so
  // it cannot read a cached one.
  budget.check('refreshing the kernel catalogue')
  await refreshKernelVersions(cacheDir, {
    force: opts.updateKernelBeforeLaunch,
    server: opts.server,
    manifestUrl: opts.kernelManifestUrl,
  })

  const personaInit = await resolvePersonaInit(profileDir, opts)

  // An Android profile can only be created against a kernel that carries the
  // mobile patches, so the requested version is honoured only when it is one of
  // them - a plain lookup would hand back the compiled-in desktop default and
  // freeze it into a profile claiming to be a phone.
  const wantsAndroid = personaInit?.deviceType === 'android'
  const defaultKv = wantsAndroid
    ? resolveAndroidKernel(opts.kernelVersion)
    : opts.kernelVersion
      ? findKernelVersion(opts.kernelVersion)
      : defaultKernelVersion()

  opts.onProgress?.('Loading persona')
  // Only a profile that already had one can drift: a persona generated right
  // here is seeded from the very version the caller asked for.
  const hadPersona = !!readPersona(profileDir)
  const seeded = loadOrGeneratePersona(profileDir, defaultKv.version, personaInit)
  let persona = hadPersona
    ? await reconcileKernelVersion({
        profileDir, persona: seeded, requested: opts.kernelVersion, cacheDir, onProgress: opts.onProgress,
      })
    : seeded

  const kv = persona.deviceType === 'android'
    ? findKernelVersionStrict(persona.kernelVersion)
    : findKernelVersion(persona.kernelVersion)
  opts.onKernelResolved?.(kv.version)
  noticeNewerKernel(cacheDir, kv, opts)

  const trust = opts.trustedKernelHosts ? { trustedKernelHosts: opts.trustedKernelHosts } : undefined
  const onDownload = opts.onKernelDownload
    ? (e: { ok: boolean; error?: unknown }) => opts.onKernelDownload?.({ ...e, version: kv.version })
    : undefined
  if (opts.updateKernelBeforeLaunch) {
    const status = kernelUpdateStatus(cacheDir, kv.version)
    if (status?.updateAvailable) {
      opts.onProgress?.(`Updating kernel ${kv.label} to the latest build`)
      await budget.paused(() => ensureKernel(cacheDir, kv, opts.onProgress, { force: true, onDownload, ...trust }))
    }
  }

  opts.onProgress?.(`Ensuring kernel ${kv.label}`)
  budget.check('installing the browser kernel')
  // Outside the budget too: a first install is ~200-320MB and waiting on another
  // process's install has its own 30 minute cap.
  const exePath = await budget.paused(() => ensureKernel(cacheDir, kv, opts.onProgress, onDownload || trust ? { onDownload, ...trust } : undefined))

  if (persona.deviceType === 'android') assertAndroidKernel(kv.version)

  // Deliberately after ensureKernel: everything from here to the spawn is
  // seconds, so a credential minted now is still alive when the kernel reads it.
  const proxyUrl = opts.getProxyUrl ? await opts.getProxyUrl() : opts.proxyUrl

  let timezone = persona.timezone
  let publicIp: string | undefined
  let rttMs: number | undefined
  let geo: ProxyGeo | null = null
  let direct: ProxyGeo | null = null
  if (proxyUrl) {
    opts.onProgress?.('Looking up proxy geo')
    budget.check('looking up the proxy exit geo')
    geo = await lookupProxyGeo(proxyUrl, undefined, opts.server).catch(() => null)
    // Mobile exits routinely need 5-10s on a cold session. Launching without
    // geo means the persona's default timezone and WebRTC off, so pay once more.
    if (!geo) {
      opts.onProgress?.('Proxy geo lookup failed, retrying')
      geo = await lookupProxyGeo(proxyUrl, budget.budget(20_000), opts.server).catch(() => null)
    }
    if (geo?.timezone) timezone = geo.timezone
    if (geo?.ip) publicIp = geo.ip
  } else {
    // Traffic exits from this machine, so this machine's geo is what the
    // persona has to agree with. Not published on the session: `geo` there
    // means the proxy's exit, and a direct answer would read as one. Short
    // timeout because nothing here blocks a launch - a network that swallows
    // the request must not add ten seconds to every start.
    opts.onProgress?.('Looking up exit geo')
    direct = await lookupDirectGeo(4_000, opts.server).catch(() => null)
    if (direct?.timezone) timezone = direct.timezone
    if (direct?.ip) publicIp = direct.ip
    rttMs = direct?.rttMs
  }

  persona = settlePersonaLanguages(profileDir, persona, (geo ?? direct)?.countryCode, opts.followExitLanguage)
  const warnings = personaHostWarnings(persona, process.platform)
  for (const w of warnings) opts.onProgress?.(`Warning: ${w}`)

  opts.onProgress?.('Obtaining license token')
  budget.check('obtaining the license token')
  const licenseToken =
    opts.licenseToken ?? (await getLicenseToken({ key: opts.key, server: opts.server })).token

  opts.onProgress?.('Launching kernel browser')
  budget.check('starting the kernel')
  const session = (await launchKernel({
    exePath,
    profileDir,
    persona,
    timezone,
    publicIp,
    proxyUrl,
    proxyBypass: opts.proxyBypass,
    splitProxy: opts.splitProxy,
    licenseToken,
    cryptKey,
    label: opts.label ?? resolved.name,
    headless: opts.headless,
    focusWindow: opts.focusWindow,
    localeFromConfig: kernelReadsAppLocaleFromConfig(kv.version, installedKernelBuild(cacheDir, kv.version)),
    canvasNoise: opts.canvasNoise,
    apiLog: opts.apiLog,
    webauthnCapture: opts.webauthnCapture,
    restoreTabs: opts.restoreTabs,
    playwrightDownloads: opts.playwrightDownloads,
    rttMs: geo?.rttMs ?? rttMs,
    cdpTimeoutMs: budget.budget(DEFAULT_LAUNCH_TIMEOUT_MS),
    extraArgs: opts.args,
    onProgress: opts.onProgress,
  })) as OpenedProfile
  session.kernelVersion = persona.kernelVersion
  session.warnings = warnings
  if (geo) session.geo = geo

  // Two guards, because they fail differently: the hook closes this session on
  // every exit Node sees, and the registry row is what a *later* run uses to
  // clean up after the exits it does not - SIGKILL, OOM, a power cut.
  let guard: { release(): void } | undefined
  if (!opts.detached && session.pid !== undefined) {
    const pid = session.pid
    registerKernel(cacheDir, { kernelPid: pid, profileDir, cdpPort: undefined })
    guard = guardSession({
      closeAsync: () => session.close(),
      // `exit` handlers are synchronous, so this is all that path can do: the
      // kernel dies, but the archive upload does not get to run.
      closeSync: () => killPidTree(pid),
    })
    session.onExit(() => {
      guard?.release()
      unregisterKernel(cacheDir, pid)
    })
  }

  // Decided at launch so the hook exists before the browser can exit; the URL
  // is resolved inside it.
  const uploads = !!(opts.getArchivePutUrl || opts.archivePutUrl)
  session.onExit(() => {
    // The kernel has stopped and flushed `Local State`, so this is the first
    // moment the outcome of --fp-crypt-key can be read - and the last one before
    // the pack below turns this directory into the archive every other machine
    // will restore. A build that ignored the switch settles as plain here, so
    // nothing claims an encryption that was never applied.
    settleCryptState(profileDir)
    if (!opts.saveTabs) {
      try {
        restoreSavedTabs(profileDir)
      } catch (e) {
        opts.onProgress?.(`Could not put the saved tabs back: ${errText(e)}`)
      }
    }
    if (!uploads) return
    opts.onArchiveSync?.({ phase: 'upload', state: 'start' })
    session.archiveUpload = uploadArchive(profileDir, opts).then(
      () => opts.onArchiveSync?.({ phase: 'upload', state: 'done' }),
      (e: unknown) => opts.onArchiveSync?.({ phase: 'upload', state: 'error', error: errText(e) }),
    )
  })

  return session
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Presign is fetched here, not carried from launch; a 40x retries once. */
async function uploadArchive(profileDir: string, opts: OpenProfileOptions): Promise<void> {
  const resolve = async (): Promise<string | undefined> =>
    opts.getArchivePutUrl ? await opts.getArchivePutUrl() : opts.archivePutUrl

  const url = await resolve()
  if (!url) throw new Error('No upload URL for the profile archive')
  let version: string | undefined
  try {
    version = await uploadProfileCache(profileDir, url)
  } catch (e) {
    const expired = /HTTP 40[13]/.test(errText(e))
    if (!expired || !opts.getArchivePutUrl) throw e
    const fresh = await opts.getArchivePutUrl()
    if (!fresh) throw e
    version = await uploadProfileCache(profileDir, fresh)
  }
  // No ETag means we cannot name what we just wrote; drop the marker so the next
  // launch restores rather than trusting a stale generation.
  if (version) writeArchiveVersion(profileDir, version)
  else clearArchiveVersion(profileDir)
}
