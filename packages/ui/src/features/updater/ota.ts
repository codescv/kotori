/**
 * Silent next-launch Web OTA client bridge (`KotoriOta` Capacitor plugin).
 *
 * - Safe no-op on Web / Desktop / Mock / older native shells without `KotoriOta`.
 * - Confirms healthy UI mount (`notifyAppReady()`) to cancel the native startup rollback watchdog.
 * - Quietly checks the signed manifest and stages any newer compatible bundle in the background
 *   for the next cold launch without reloading or interrupting active UI.
 */

export type OtaSyncState =
  | 'up_to_date'
  | 'staged'
  | 'already_staged'
  | 'in_progress'
  | 'incompatible_bridge'
  | 'blocked_version'
  | 'disabled'
  | 'error';

export interface OtaReadyResult {
  readonly confirmed: boolean;
  readonly bundledVersion: string;
  readonly activeVersion: string;
  readonly isOtaActive: boolean;
  readonly pendingVersion?: string | null;
  readonly nativeBridgeVersion?: number;
}

export interface OtaSyncResult {
  readonly status: OtaSyncState;
  readonly bundledVersion: string;
  readonly activeVersion: string;
  readonly pendingVersion?: string | null;
  readonly latestVersion?: string | null;
  readonly minNativeBridgeVersion?: number;
  readonly nativeBridgeVersion: number;
  readonly error?: string;
}

export interface OtaStatus {
  readonly bundledVersion: string;
  readonly activeVersion: string;
  readonly isOtaActive: boolean;
  readonly pendingVersion: string | null;
  readonly nativeBridgeVersion: number;
  readonly manifestUrl?: string;
}

export interface KotoriOtaPlugin {
  notifyAppReady(): Promise<OtaReadyResult>;
  sync(): Promise<OtaSyncResult>;
  getStatus(): Promise<OtaStatus>;
  resetToBundled(): Promise<{ ok: boolean }>;
}

interface CapacitorOtaGlobal {
  readonly isNativePlatform?: () => boolean;
  readonly getPlatform?: () => string;
  readonly nativePromise?: (pluginId: string, methodName: string, options?: Record<string, unknown>) => Promise<unknown>;
  readonly Plugins?: {
    readonly KotoriOta?: Partial<KotoriOtaPlugin>;
  };
}

/** Minimum interval between silent foreground OTA checks after a successful check (30 min). */
export const OTA_FOREGROUND_SYNC_COOLDOWN_MS = 30 * 60 * 1000;
/** Short retry backoff after a transient network/offline OTA check failure (60 seconds). */
export const OTA_ERROR_RETRY_BACKOFF_MS = 60 * 1000;
/** Delay after cold boot before firing the silent background OTA check. */
export const OTA_BOOT_SYNC_DELAY_MS = 2_500;

let lastSuccessfulSyncAt = 0;
let lastFailedSyncAt = 0;
let readyNotified = false;

/** Returns `true` when running inside a native Android or iOS Capacitor host. */
export function isNativeCapacitorRuntime(): boolean {
  const cap = (globalThis as { Capacitor?: CapacitorOtaGlobal }).Capacitor;
  if (!cap) return false;
  if (typeof cap.isNativePlatform === 'function') {
    return Boolean(cap.isNativePlatform());
  }
  const platform = cap.getPlatform?.();
  return platform === 'android' || platform === 'ios';
}

function callNativeOta<K extends keyof KotoriOtaPlugin>(
  method: K,
): ReturnType<KotoriOtaPlugin[K]> | null {
  const cap = (globalThis as { Capacitor?: CapacitorOtaGlobal }).Capacitor;
  if (!cap || !isNativeCapacitorRuntime()) return null;
  const plugin = cap.Plugins?.KotoriOta;
  const fn = plugin?.[method];
  if (typeof fn === 'function') {
    return (fn as () => ReturnType<KotoriOtaPlugin[K]>).call(plugin);
  }
  if (typeof cap.nativePromise === 'function') {
    return cap.nativePromise('KotoriOta', method, {}) as ReturnType<KotoriOtaPlugin[K]>;
  }
  return null;
}

/** Reset module-level throttling state (for unit tests). */
export function resetOtaClientState(): void {
  lastSuccessfulSyncAt = 0;
  lastFailedSyncAt = 0;
  readyNotified = false;
}

/**
 * Confirms to the native OTA watchdog that the web app mounted cleanly.
 * Safe no-op on Web / Desktop / older native shells without `KotoriOta`.
 */
export async function notifyOtaAppReady(): Promise<OtaReadyResult | null> {
  if (!isNativeCapacitorRuntime() || readyNotified) return null;
  readyNotified = true;
  try {
    const pending = callNativeOta('notifyAppReady');
    if (!pending) {
      readyNotified = false;
      return null;
    }
    return await pending;
  } catch {
    readyNotified = false;
    return null;
  }
}

/**
 * Silently checks the signed OTA manifest and downloads any newer compatible bundle to take
 * effect on the next cold launch. Never throws or interrupts active UI.
 */
export async function syncOtaInBackground(options?: {
  readonly force?: boolean;
  readonly now?: number;
}): Promise<OtaSyncResult | null> {
  if (!isNativeCapacitorRuntime()) return null;
  const now = options?.now ?? Date.now();
  if (!options?.force) {
    if (lastSuccessfulSyncAt > 0 && now - lastSuccessfulSyncAt < OTA_FOREGROUND_SYNC_COOLDOWN_MS) {
      return null;
    }
    if (lastFailedSyncAt > 0 && now - lastFailedSyncAt < OTA_ERROR_RETRY_BACKOFF_MS) {
      return null;
    }
  }
  try {
    const pending = callNativeOta('sync');
    if (!pending) return null;
    const res = await pending;
    if (res && res.status !== 'error') {
      lastSuccessfulSyncAt = now;
      lastFailedSyncAt = 0;
    } else {
      lastFailedSyncAt = now;
    }
    return res;
  } catch {
    lastFailedSyncAt = now;
    return null;
  }
}

/** Reads the current native OTA state (bundled, active, and staged next-launch version). */
export async function getOtaStatus(): Promise<OtaStatus | null> {
  if (!isNativeCapacitorRuntime()) return null;
  try {
    const pending = callNativeOta('getStatus');
    if (!pending) return null;
    const raw = await pending;
    if (!raw || typeof raw !== 'object') return null;
    return {
      bundledVersion: String(raw.bundledVersion ?? ''),
      activeVersion: String(raw.activeVersion ?? ''),
      isOtaActive: Boolean(raw.isOtaActive),
      pendingVersion:
        typeof raw.pendingVersion === 'string' && raw.pendingVersion.trim() ? raw.pendingVersion.trim() : null,
      nativeBridgeVersion: Number(raw.nativeBridgeVersion ?? 0),
      ...(typeof raw.manifestUrl === 'string' ? { manifestUrl: raw.manifestUrl } : {}),
    };
  } catch {
    return null;
  }
}

/** Clears active/staged OTA bundles so the next cold launch falls back to the binary bundle. */
export async function resetOtaToBundled(): Promise<boolean> {
  if (!isNativeCapacitorRuntime()) return false;
  try {
    const pending = callNativeOta('resetToBundled');
    if (!pending) return false;
    const res = await pending;
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

/**
 * Installs the silent Web OTA lifecycle hook after the React tree mounts:
 * 1. Immediately confirms mount (`notifyAppReady()`) to cancel the native startup rollback watchdog.
 * 2. Fires a silent background `sync()` after first paint (`OTA_BOOT_SYNC_DELAY_MS`).
 * 3. Re-runs throttled background `sync()` whenever the app returns to foreground.
 *
 * Returns a cleanup callback suitable for a React `useEffect`.
 */
export function initWebOta(options?: { readonly bootSyncDelayMs?: number }): () => void {
  if (!isNativeCapacitorRuntime()) return () => undefined;
  void notifyOtaAppReady();
  const delayMs = options?.bootSyncDelayMs ?? OTA_BOOT_SYNC_DELAY_MS;
  const bootTimer = setTimeout(() => {
    void syncOtaInBackground({ force: true });
  }, delayMs);

  let lastForegroundAt = 0;
  const onForeground = (): void => {
    const now = Date.now();
    if (now - lastForegroundAt >= 500) {
      lastForegroundAt = now;
      void syncOtaInBackground();
    }
  };
  const onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      onForeground();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onForeground);
  }

  return () => {
    clearTimeout(bootTimer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', onForeground);
    }
  };
}
