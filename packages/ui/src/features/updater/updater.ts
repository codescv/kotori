/**
 * Cross-platform in-app update checker and downloader/installer.
 *
 * - Queries GitHub Releases (`https://api.github.com/repos/codescv/kotori/releases/latest`
 *   with fallback to `/releases?per_page=5`).
 * - Compares semantic versions (`vX.Y.Z`) against `host.info.version`.
 * - On Android (`window.Capacitor?.Plugins?.KotoriTorrent?.downloadAndInstallApk`),
 *   streams the release APK to cache with live progress (`apkDownloadProgress`)
 *   and launches the Android package installer via `FileProvider` in the same tap
 *   (v0.1.34 direct install: no second "安装更新" click). If the "install unknown
 *   apps" permission is missing, the native plugin opens the settings screen and
 *   auto-resumes the install on Activity resume (`apkInstallResumed`). The
 *   「安装更新」 button stays as a re-trigger if the user dismisses the installer.
 * - On Desktop / Web, opens the release asset / page via `host.files.openExternal`.
 */
import { create } from 'zustand';
import type { PlatformHost } from '@kotori/core';
import { getCurrentTranslator } from '../../i18n';
import { showSnackbar } from '../../stores/snackbar';
import { getOtaStatus } from './ota';

export const GITHUB_RELEASE_API_URL = 'https://api.github.com/repos/codescv/kotori/releases/latest';
export const GITHUB_RELEASES_LIST_URL = 'https://api.github.com/repos/codescv/kotori/releases?per_page=5';
export const GITHUB_RELEASES_ATOM_URL = 'https://github.com/codescv/kotori/releases.atom';
export const GITHUB_RELEASES_HTML_URL = 'https://github.com/codescv/kotori/releases';

export const ALLOWED_RELEASE_DOWNLOAD_HOSTS: readonly string[] = [
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
];

/** Validates that a GitHub release/asset URL uses HTTPS on port 443 with no credentials on an allowlisted host. */
export function isAllowedGithubReleaseUrl(rawUrl: string): boolean {
  if (/[\r\n]/.test(rawUrl)) return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== '443') return false;
    return ALLOWED_RELEASE_DOWNLOAD_HOSTS.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface ReleaseInfo {
  readonly tagName: string;
  readonly version: string;
  readonly title: string;
  readonly notes: string;
  readonly publishedAt: string;
  readonly htmlUrl: string;
  readonly apkUrl?: string;
  readonly apkName?: string;
  readonly apkSizeBytes?: number;
  readonly sha256SumsUrl?: string;
}

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready-to-install'
  | 'error';

export interface UpdateState {
  readonly status: UpdateStatus;
  readonly currentVersion: string;
  readonly release?: ReleaseInfo | undefined;
  readonly progressPercent: number;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly downloadedFilePath?: string | undefined;
  readonly needsPermission?: boolean | undefined;
  readonly installerLaunched?: boolean | undefined;
  readonly pendingResume?: boolean | undefined;
  readonly error?: string | undefined;
  readonly dismissedTag?: string | undefined;
  readonly lastCheckedAt?: number | undefined;
  checkForUpdate(
    host: PlatformHost,
    options?: { readonly silent?: boolean; readonly fetchImpl?: typeof fetch },
  ): Promise<ReleaseInfo | undefined>;
  downloadUpdate(host: PlatformHost): Promise<void>;
  installDownloadedApk(host: PlatformHost): Promise<void>;
  dismiss(tagName?: string): void;
  reset(): void;
}

interface NativeUpdaterPlugin {
  downloadAndInstallApk?(options: {
    url: string;
    version: string;
    expectedSize?: number;
    apkName?: string;
    sha256SumsUrl?: string;
  }): Promise<{
    filePath: string;
    sizeBytes: number;
    sha256?: string;
    installed?: boolean;
    installerLaunched?: boolean;
    needsPermission?: boolean;
    pendingResume?: boolean;
  }>;
  installApkFile?(options: {
    filePath: string;
  }): Promise<{
    filePath?: string;
    sizeBytes?: number;
    installed?: boolean;
    installerLaunched?: boolean;
    needsPermission?: boolean;
    pendingResume?: boolean;
  }>;
  addListener?(
    eventName: 'apkDownloadProgress',
    listener: (event: { downloadedBytes: number; totalBytes: number; percent: number }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener?(
    eventName: 'apkInstallResumed',
    listener: (event: ApkInstallResumedEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

/** Native `apkInstallResumed` event: the pending install auto-resumed after permission or foreground return. */
export interface ApkInstallResumedEvent {
  readonly filePath?: string;
  readonly installed?: boolean;
  readonly installerLaunched?: boolean;
  readonly error?: string;
}

let installResumedHandle: Promise<{ remove: () => Promise<void> } | undefined> | undefined;

/**
 * Returns `true` when running inside the native iOS Capacitor WebView host.
 *
 * In-app GitHub Releases update checks and banners are disabled on iOS (updates
 * are distributed via Dogfoody / TestFlight rather than GitHub APK releases),
 * while Android and Web/Desktop remain unaffected.
 */
export function isIosCapacitorRuntime(): boolean {
  const cap = (
    globalThis as {
      Capacitor?: {
        isNativePlatform?: () => boolean;
        getPlatform?: () => string;
      };
    }
  ).Capacitor;
  if (!cap) return false;
  const platform = cap.getPlatform?.();
  if (platform === 'ios') return true;
  if (platform === 'android' || platform === 'web') return false;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  return /iPhone|iPad|iPod/i.test(ua);
}

function getNativeUpdaterPlugin(): NativeUpdaterPlugin | undefined {
  const g = globalThis as {
    Capacitor?: {
      isNativePlatform?: () => boolean;
      getPlatform?: () => string;
      Plugins?: { KotoriTorrent?: NativeUpdaterPlugin };
    };
  };
  if (!g.Capacitor?.isNativePlatform?.()) return undefined;
  // APK self-update is Android-only; the iOS host has no `downloadAndInstallApk`
  // (Capacitor's plugin proxy would still expose a stub that rejects UNIMPLEMENTED).
  if (isIosCapacitorRuntime()) return undefined;
  const plugin = g.Capacitor.Plugins?.KotoriTorrent;
  return plugin && typeof plugin.downloadAndInstallApk === 'function' ? plugin : undefined;
}

/** Parse a `vX.Y.Z` or `X.Y.Z` tag into numeric `[major, minor, patch]`. */
export function parseSemanticVersion(raw: string): readonly [number, number, number] | undefined {
  const cleaned = raw.trim().replace(/^[vV]/, '');
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(cleaned);
  if (!m) return undefined;
  const major = Number.parseInt(m[1] ?? '0', 10);
  const minor = Number.parseInt(m[2] ?? '0', 10);
  const patch = Number.parseInt(m[3] ?? '0', 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return undefined;
  return [major, minor, patch];
}

/**
 * Compare two semantic version strings (`a` vs `b`).
 * Returns `1` if `a > b`, `-1` if `a < b`, `0` if equal or unparseable.
 */
export function compareSemanticVersions(a: string, b: string): -1 | 0 | 1 {
  const va = parseSemanticVersion(a);
  const vb = parseSemanticVersion(b);
  if (!va || !vb) return 0;
  for (let i = 0; i < 3; i++) {
    const da = va[i] ?? 0;
    const db = vb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

interface GithubAssetJson {
  readonly name?: unknown;
  readonly browser_download_url?: unknown;
  readonly size?: unknown;
}

interface GithubReleaseJson {
  readonly tag_name?: unknown;
  readonly name?: unknown;
  readonly body?: unknown;
  readonly published_at?: unknown;
  readonly html_url?: unknown;
  readonly draft?: unknown;
  readonly prerelease?: unknown;
  readonly assets?: unknown;
}

/** Parse a GitHub Release JSON object (or array of releases) into `ReleaseInfo`. */
export function parseGithubReleaseJson(data: unknown): ReleaseInfo | undefined {
  if (Array.isArray(data)) {
    for (const item of data) {
      const parsed = parseGithubReleaseJson(item);
      if (parsed) return parsed;
    }
    return undefined;
  }
  if (typeof data !== 'object' || data === null) return undefined;
  const rel = data as GithubReleaseJson;
  if (rel.draft === true) return undefined;
  const tagName = typeof rel.tag_name === 'string' ? rel.tag_name.trim() : '';
  const semver = parseSemanticVersion(tagName);
  if (!tagName || !semver) return undefined;
  const version = `${semver[0]}.${semver[1]}.${semver[2]}`;
  const title = typeof rel.name === 'string' && rel.name.trim() !== '' ? rel.name.trim() : tagName;
  const notes = typeof rel.body === 'string' ? rel.body.trim() : '';
  const publishedAt = typeof rel.published_at === 'string' ? rel.published_at : '';
  const rawHtmlUrl =
    typeof rel.html_url === 'string' && rel.html_url.trim() !== ''
      ? rel.html_url.trim()
      : `${GITHUB_RELEASES_HTML_URL}/tag/${tagName}`;
  const htmlUrl = isAllowedGithubReleaseUrl(rawHtmlUrl)
    ? rawHtmlUrl
    : `${GITHUB_RELEASES_HTML_URL}/tag/${encodeURIComponent(tagName)}`;

  let apkUrl: string | undefined;
  let apkName: string | undefined;
  let apkSizeBytes: number | undefined;
  let sha256SumsUrl: string | undefined;

  if (Array.isArray(rel.assets)) {
    const assets = rel.assets as GithubAssetJson[];
    const apkAssets = assets.filter(
      (a) =>
        typeof a?.name === 'string' &&
        a.name.toLowerCase().endsWith('.apk') &&
        typeof a?.browser_download_url === 'string' &&
        isAllowedGithubReleaseUrl(a.browser_download_url),
    );
    const preferred =
      apkAssets.find((a) => String(a.name).toLowerCase().includes('android')) ?? apkAssets[0];
    if (preferred && typeof preferred.browser_download_url === 'string') {
      apkUrl = preferred.browser_download_url;
      apkName = typeof preferred.name === 'string' ? preferred.name : undefined;
      apkSizeBytes = typeof preferred.size === 'number' && preferred.size > 0 ? preferred.size : undefined;
    }

    const sumsAsset = assets.find(
      (a) =>
        typeof a?.name === 'string' &&
        /^sha256sums(\.txt)?$/i.test(a.name.trim()) &&
        typeof a?.browser_download_url === 'string' &&
        isAllowedGithubReleaseUrl(a.browser_download_url),
    );
    if (sumsAsset && typeof sumsAsset.browser_download_url === 'string') {
      sha256SumsUrl = sumsAsset.browser_download_url;
    }
  }

  return {
    tagName,
    version,
    title,
    notes,
    publishedAt,
    htmlUrl,
    ...(apkUrl ? { apkUrl } : {}),
    ...(apkName ? { apkName } : {}),
    ...(apkSizeBytes !== undefined ? { apkSizeBytes } : {}),
    ...(sha256SumsUrl ? { sha256SumsUrl } : {}),
  };
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&amp;/g, '&');
}

/**
 * Fallback parser for `https://github.com/codescv/kotori/releases.atom` when
 * `api.github.com` is rate-limited or unreachable.
 */
export function parseGithubReleasesAtom(xml: string): ReleaseInfo | undefined {
  const entryRe = /<entry>([\s\S]*?)<\/entry>/gi;
  let m: RegExpExecArray | null;
  while ((m = entryRe.exec(xml)) !== null) {
    const entry = m[1] ?? '';
    const linkMatch = /<link[^>]+href="([^"]*\/releases\/tag\/([^"?#]+))"/i.exec(entry);
    const idMatch = /<id>[^<]*\/([^/<]+)<\/id>/i.exec(entry);
    const rawTag = decodeURIComponent((linkMatch?.[2] ?? idMatch?.[1] ?? '').trim());
    const semver = parseSemanticVersion(rawTag);
    if (!rawTag || !semver) continue;
    const version = `${semver[0]}.${semver[1]}.${semver[2]}`;
    const titleRaw = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(entry)?.[1]?.trim() ?? rawTag;
    const title = decodeHtmlEntities(titleRaw) || rawTag;
    const updated = /<updated>([^<]+)<\/updated>/i.exec(entry)?.[1]?.trim() ?? '';
    const contentRaw = /<content[^>]*>([\s\S]*?)<\/content>/i.exec(entry)?.[1]?.trim() ?? '';
    const notes = decodeHtmlEntities(contentRaw)
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const rawHtmlUrl = linkMatch?.[1] ?? `${GITHUB_RELEASES_HTML_URL}/tag/${rawTag}`;
    const htmlUrl = isAllowedGithubReleaseUrl(rawHtmlUrl)
      ? rawHtmlUrl
      : `${GITHUB_RELEASES_HTML_URL}/tag/${encodeURIComponent(rawTag)}`;
    const apkName = `kotori-${version}-android.apk`;
    const apkUrl = `${GITHUB_RELEASES_HTML_URL}/download/${rawTag}/${apkName}`;
    return {
      tagName: rawTag,
      version,
      title,
      notes,
      publishedAt: updated,
      htmlUrl,
      apkUrl,
      apkName,
    };
  }
  return undefined;
}

async function fetchLatestRelease(fetchImpl: typeof fetch): Promise<ReleaseInfo> {
  const headers = { Accept: 'application/vnd.github+json' };
  let lastStatus: number | undefined;
  try {
    const res = await fetchImpl(GITHUB_RELEASE_API_URL, { headers });
    lastStatus = res.status;
    if (res.ok) {
      const info = parseGithubReleaseJson(await res.json());
      if (info) return info;
    }
  } catch {
    // Fall through to list / Atom feed
  }
  try {
    const listRes = await fetchImpl(GITHUB_RELEASES_LIST_URL, { headers });
    lastStatus = listRes.status;
    if (listRes.ok) {
      const info = parseGithubReleaseJson(await listRes.json());
      if (info) return info;
    }
  } catch {
    // Fall through to Atom feed
  }
  try {
    const atomRes = await fetchImpl(GITHUB_RELEASES_ATOM_URL, {
      headers: { Accept: 'application/atom+xml, application/xml, text/xml, */*' },
    });
    lastStatus = atomRes.status;
    if (atomRes.ok) {
      const info = parseGithubReleasesAtom(await atomRes.text());
      if (info) return info;
    }
  } catch {
    // Handled below
  }
  if (lastStatus !== undefined && lastStatus >= 400) {
    throw new Error(`HTTP ${lastStatus}`);
  }
  throw new Error(getCurrentTranslator()('updater.errNoRelease'));
}

export const useUpdateStore = create<UpdateState>((set, get) => ({
  status: 'idle',
  currentVersion: '0.1.12',
  progressPercent: 0,
  downloadedBytes: 0,
  totalBytes: 0,

  async checkForUpdate(host, options) {
    if (isIosCapacitorRuntime()) {
      return undefined;
    }
    const t = getCurrentTranslator();
    const silent = options?.silent ?? false;
    const fetchImpl = options?.fetchImpl ?? globalThis.fetch?.bind(globalThis);
    set({ status: 'checking', currentVersion: host.info.version, error: undefined });
    // Compare GitHub APK release against the installed native binary version (not any newer OTA
    // web bundle activeVersion) so native APK / bridge upgrades are never hidden by Web OTA.
    const otaStatus = await getOtaStatus();
    const currentVersion = otaStatus?.bundledVersion || host.info.version;
    set({ currentVersion });
    try {
      if (typeof fetchImpl !== 'function') {
        throw new Error(t('updater.errNoFetch'));
      }
      const release = await fetchLatestRelease(fetchImpl);
      const cmp = compareSemanticVersions(release.version, currentVersion);
      if (cmp > 0) {
        set({
          status: 'available',
          currentVersion,
          release,
          lastCheckedAt: Date.now(),
          error: undefined,
        });
        if (!silent) {
          showSnackbar(t('updater.newVersionTitle', { version: release.version }), { tone: 'info' });
        }
      } else {
        set({
          status: 'up-to-date',
          currentVersion,
          release,
          lastCheckedAt: Date.now(),
          error: undefined,
        });
        if (!silent) {
          showSnackbar(t('updater.statusUpToDate', { version: currentVersion }), { tone: 'info' });
        }
      }
      return release;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      set({
        status: 'error',
        currentVersion,
        error: msg,
        lastCheckedAt: Date.now(),
      });
      if (!silent) {
        showSnackbar(t('updater.checkFailed', { message: msg }), { tone: 'error' });
      }
      return undefined;
    }
  },

  async downloadUpdate(host) {
    const t = getCurrentTranslator();
    const { release, status } = get();
    if (!release || status === 'downloading') return;
    const nativePlugin = getNativeUpdaterPlugin();
    if (nativePlugin?.downloadAndInstallApk && release.apkUrl) {
      set({
        status: 'downloading',
        progressPercent: 0,
        downloadedBytes: 0,
        totalBytes: release.apkSizeBytes ?? 0,
        error: undefined,
        needsPermission: false,
        installerLaunched: false,
        pendingResume: false,
      });
      stopWatchingInstallResumed();
      // Attach before calling native so a fast return from unknown-apps Settings or a
      // backgrounded BAL resume cannot emit `apkInstallResumed` before JS is subscribed.
      watchInstallResumed(nativePlugin);
      let listenerHandle: { remove: () => Promise<void> } | undefined;
      try {
        if (nativePlugin.addListener) {
          listenerHandle = await nativePlugin.addListener('apkDownloadProgress', (ev) => {
            set({
              downloadedBytes: ev.downloadedBytes,
              totalBytes: ev.totalBytes > 0 ? ev.totalBytes : (release.apkSizeBytes ?? 0),
              progressPercent: ev.percent >= 0 ? ev.percent : 0,
            });
          });
        }
        const res = await nativePlugin.downloadAndInstallApk({
          url: release.apkUrl,
          version: release.version,
          ...(release.apkSizeBytes !== undefined ? { expectedSize: release.apkSizeBytes } : {}),
          ...(release.apkName ? { apkName: release.apkName } : {}),
          ...(release.sha256SumsUrl ? { sha256SumsUrl: release.sha256SumsUrl } : {}),
        });
        const needsPermission = Boolean(res.needsPermission);
        const pendingResume = Boolean(res.pendingResume);
        const rawLaunched =
          res.installerLaunched !== undefined ? Boolean(res.installerLaunched) : Boolean(res.installed);
        const installerLaunched = rawLaunched && !needsPermission && !pendingResume;
        set({
          status: 'ready-to-install',
          progressPercent: 100,
          downloadedFilePath: res.filePath,
          needsPermission,
          installerLaunched,
          pendingResume,
        });
        if (installerLaunched) {
          stopWatchingInstallResumed();
          showSnackbar(t('updater.downloadDoneLaunching', { version: release.version }), { tone: 'info' });
        } else {
          watchInstallResumed(nativePlugin);
          if (needsPermission) {
            showSnackbar(t('updater.permissionSnackbar'), { tone: 'info' });
          }
        }
      } catch (e) {
        stopWatchingInstallResumed();
        const msg = e instanceof Error ? e.message : String(e);
        set({ status: 'error', error: msg });
        showSnackbar(t('updater.downloadFailed', { message: msg }), { tone: 'error' });
      } finally {
        if (listenerHandle) {
          await listenerHandle.remove().catch(() => undefined);
        }
      }
      return;
    }

    // Desktop / Web or Android fallback: open APK direct URL or release page via host.files.openExternal
    const targetUrl =
      host.info.os === 'android' && release.apkUrl && isAllowedGithubReleaseUrl(release.apkUrl)
        ? release.apkUrl
        : isAllowedGithubReleaseUrl(release.htmlUrl)
          ? release.htmlUrl
          : GITHUB_RELEASES_HTML_URL;
    try {
      if (host.files.openExternal) {
        await host.files.openExternal(targetUrl);
      } else if (typeof window !== 'undefined') {
        window.open(targetUrl, '_blank', 'noopener');
      }
      showSnackbar(t('updater.openedDownloadPage', { version: release.version }), { tone: 'info' });
    } catch (e) {
      showSnackbar(e instanceof Error ? e.message : String(e), { tone: 'error' });
    }
  },

  async installDownloadedApk(host) {
    const t = getCurrentTranslator();
    const { downloadedFilePath, release } = get();
    const nativePlugin = getNativeUpdaterPlugin();
    if (nativePlugin?.installApkFile && downloadedFilePath) {
      stopWatchingInstallResumed();
      watchInstallResumed(nativePlugin);
      try {
        const res = await nativePlugin.installApkFile({ filePath: downloadedFilePath });
        const needsPermission = Boolean(res.needsPermission);
        const pendingResume = Boolean(res.pendingResume);
        const rawLaunched =
          res.installerLaunched !== undefined ? Boolean(res.installerLaunched) : Boolean(res.installed);
        const installerLaunched = rawLaunched && !needsPermission && !pendingResume;
        set({ needsPermission, installerLaunched, pendingResume });
        if (installerLaunched) {
          stopWatchingInstallResumed();
          if (release) {
            showSnackbar(t('updater.launchingInstaller', { version: release.version }), { tone: 'info' });
          }
        } else {
          watchInstallResumed(nativePlugin);
          if (needsPermission) {
            showSnackbar(t('updater.permissionSnackbar'), { tone: 'info' });
          }
        }
        return;
      } catch (e) {
        stopWatchingInstallResumed();
        showSnackbar(e instanceof Error ? e.message : String(e), { tone: 'error' });
      }
    }
    if (release) {
      await get().downloadUpdate(host);
    }
  },

  dismiss(tagName) {
    const tag = tagName ?? get().release?.tagName;
    set({ dismissedTag: tag });
  },

  reset() {
    stopWatchingInstallResumed();
    set({
      status: 'idle',
      release: undefined,
      progressPercent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      downloadedFilePath: undefined,
      needsPermission: undefined,
      installerLaunched: undefined,
      pendingResume: undefined,
      error: undefined,
      dismissedTag: undefined,
    });
  },
}));

/**
 * Subscribe (once) to the native `apkInstallResumed` event fired from
 * `KotoriTorrentPlugin.resumePendingApkInstall()` after the user granted "install unknown
 * apps" or returned to foreground after a backgrounded download: the installer was launched
 * automatically, so the UI drops its pending/permission state while keeping 「安装更新」 as a
 * re-trigger.
 */
export function handleApkInstallResumed(event: ApkInstallResumedEvent): void {
  const t = getCurrentTranslator();
  const state = useUpdateStore.getState();
  const launched =
    event.installerLaunched !== undefined ? event.installerLaunched : event.installed !== false;
  if (!launched) {
    useUpdateStore.setState({
      needsPermission: false,
      pendingResume: false,
      installerLaunched: false,
    });
    stopWatchingInstallResumed();
    showSnackbar(t('updater.resumeFailed', { message: event.error ?? t('updater.unknownError') }), { tone: 'error' });
    return;
  }
  useUpdateStore.setState({
    needsPermission: false,
    pendingResume: false,
    installerLaunched: true,
    ...(event.filePath ? { downloadedFilePath: event.filePath } : {}),
  });
  stopWatchingInstallResumed();
  const version = state.release?.version;
  showSnackbar(version ? t('updater.resumedInstallingVersion', { version }) : t('updater.resumedInstalling'), {
    tone: 'info',
  });
}

function watchInstallResumed(plugin: NativeUpdaterPlugin): void {
  if (installResumedHandle || !plugin.addListener) return;
  installResumedHandle = plugin
    .addListener('apkInstallResumed', handleApkInstallResumed)
    .catch(() => undefined);
}

function stopWatchingInstallResumed(): void {
  const pending = installResumedHandle;
  installResumedHandle = undefined;
  if (pending) {
    void pending.then((h) => h?.remove().catch(() => undefined));
  }
}
