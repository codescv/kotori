import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostProvider } from '../../host/HostContext';
import { createMockPlatformHost } from '../../host/mock-host';
import { useSettingsStore } from '../../stores/settings';
import { resetStores } from '../../test/utils';
import { SettingsPage } from '../settings/SettingsPage';
import {
  getOtaStatus,
  initWebOta,
  notifyOtaAppReady,
  OTA_ERROR_RETRY_BACKOFF_MS,
  OTA_FOREGROUND_SYNC_COOLDOWN_MS,
  resetOtaClientState,
  resetOtaToBundled,
  syncOtaInBackground,
  type OtaSyncResult,
} from './ota';
import { useUpdateStore } from './updater';
// @ts-expect-error -- untyped ESM release script
import { buildZipBuffer, packageOtaBundle, verifyOtaManifest } from '../../../../../scripts/release-ota.mjs';

const repoRoot = resolve(import.meta.dirname, '../../../../..');

type OtaMockPlugin = {
  notifyAppReady: ReturnType<typeof vi.fn>;
  sync: ReturnType<typeof vi.fn>;
  getStatus: ReturnType<typeof vi.fn>;
  resetToBundled: ReturnType<typeof vi.fn>;
  addListener?: ReturnType<typeof vi.fn>;
};

function installCapacitorOta(platform: 'web' | 'ios' | 'android', overrides: Partial<OtaMockPlugin> = {}): OtaMockPlugin {
  const plugin: OtaMockPlugin = {
    notifyAppReady: overrides.notifyAppReady ?? vi.fn(),
    sync: overrides.sync ?? vi.fn(),
    getStatus: overrides.getStatus ?? vi.fn(),
    resetToBundled: overrides.resetToBundled ?? vi.fn(),
    ...(overrides.addListener ? { addListener: overrides.addListener } : {}),
  };
  (globalThis as Record<string, unknown>).Capacitor = {
    getPlatform: () => platform,
    isNativePlatform: () => platform !== 'web',
    Plugins: { KotoriOta: plugin },
  };
  return plugin;
}

beforeEach(() => {
  resetStores();
  resetOtaClientState();
  delete (globalThis as Record<string, unknown>).Capacitor;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (globalThis as Record<string, unknown>).Capacitor;
});

describe('KotoriOta native client bridge', () => {
  it('is a silent no-op on Web / Desktop platforms', async () => {
    const plugin = installCapacitorOta('web');
    expect(await notifyOtaAppReady()).toBeNull();
    expect(await syncOtaInBackground({ force: true })).toBeNull();
    expect(await getOtaStatus()).toBeNull();
    expect(await resetOtaToBundled()).toBe(false);
    const dispose = initWebOta();
    dispose();
    expect(plugin.notifyAppReady).not.toHaveBeenCalled();
    expect(plugin.sync).not.toHaveBeenCalled();
  });

  it('notifies native readiness once and throttles foreground syncs', async () => {
    const plugin = installCapacitorOta('ios');
    plugin.notifyAppReady.mockResolvedValue({
      confirmed: true,
      bundledVersion: '0.1.67',
      activeVersion: '0.1.68',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 1,
    });
    plugin.sync.mockResolvedValue({
      status: 'staged',
      bundledVersion: '0.1.67',
      activeVersion: '0.1.67',
      pendingVersion: '0.1.68',
      nativeBridgeVersion: 1,
    });

    const r1 = await notifyOtaAppReady();
    const r2 = await notifyOtaAppReady();
    expect(r1?.confirmed).toBe(true);
    expect(r2).toBeNull();
    expect(plugin.notifyAppReady).toHaveBeenCalledTimes(1);

    const s1 = await syncOtaInBackground({ force: true, now: 1_000_000 });
    expect(s1?.status).toBe('staged');
    const s2 = await syncOtaInBackground({ now: 1_000_000 + 60_000 });
    expect(s2).toBeNull();
    const s3 = await syncOtaInBackground({ now: 1_000_000 + OTA_FOREGROUND_SYNC_COOLDOWN_MS + 1 });
    expect(s3?.status).toBe('staged');
    expect(plugin.sync).toHaveBeenCalledTimes(2);
  });

  it('swallows native plugin rejections silently and uses short retry backoff on error', async () => {
    const plugin = installCapacitorOta('android');
    plugin.notifyAppReady.mockRejectedValueOnce(new Error('transient'));
    plugin.notifyAppReady.mockResolvedValueOnce({
      confirmed: true,
      bundledVersion: '0.1.67',
      activeVersion: '0.1.67',
      isOtaActive: false,
    });
    plugin.sync.mockResolvedValueOnce({
      status: 'error',
      bundledVersion: '0.1.67',
      activeVersion: '0.1.67',
      nativeBridgeVersion: 1,
      error: 'offline',
    });
    plugin.sync.mockResolvedValueOnce({
      status: 'staged',
      bundledVersion: '0.1.67',
      activeVersion: '0.1.67',
      pendingVersion: '0.1.68',
      nativeBridgeVersion: 1,
    });
    plugin.getStatus.mockRejectedValue(new Error('unimplemented'));
    plugin.resetToBundled.mockRejectedValue(new Error('unimplemented'));

    // Failed notifyAppReady resets readyNotified so a retry can succeed.
    expect(await notifyOtaAppReady()).toBeNull();
    expect((await notifyOtaAppReady())?.confirmed).toBe(true);

    // Failed sync throttles for short retry backoff, NOT the full 30-min cooldown.
    expect((await syncOtaInBackground({ force: true, now: 2_000_000 }))?.status).toBe('error');
    expect(await syncOtaInBackground({ now: 2_000_000 + 5_000 })).toBeNull();
    expect((await syncOtaInBackground({ now: 2_000_000 + OTA_ERROR_RETRY_BACKOFF_MS + 1 }))?.status).toBe('staged');
    expect(await getOtaStatus()).toBeNull();
    expect(await resetOtaToBundled()).toBe(false);
  });

  it('initWebOta confirms readiness immediately and schedules delayed quiet sync', async () => {
    vi.useFakeTimers();
    const plugin = installCapacitorOta('ios');
    plugin.notifyAppReady.mockResolvedValue({
      confirmed: true,
      bundledVersion: '0.1.67',
      activeVersion: '0.1.67',
      isOtaActive: false,
    });
    plugin.sync.mockResolvedValue({
      status: 'up_to_date',
      bundledVersion: '0.1.67',
      activeVersion: '0.1.67',
      nativeBridgeVersion: 1,
    });

    const cleanupOta = initWebOta({ bootSyncDelayMs: 2_500 });
    expect(plugin.notifyAppReady).toHaveBeenCalledTimes(1);
    expect(plugin.sync).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_500);
    expect(plugin.sync).toHaveBeenCalledTimes(1);

    // Regaining connectivity after cooldown triggers a throttled background sync.
    await vi.advanceTimersByTimeAsync(OTA_FOREGROUND_SYNC_COOLDOWN_MS + 1_000);
    window.dispatchEvent(new Event('online'));
    expect(plugin.sync).toHaveBeenCalledTimes(2);

    // Restoring from bfcache (pageshow persisted) triggers a throttled background sync.
    await vi.advanceTimersByTimeAsync(OTA_FOREGROUND_SYNC_COOLDOWN_MS + 1_000);
    const ev = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(ev, 'persisted', { value: true });
    window.dispatchEvent(ev);
    expect(plugin.sync).toHaveBeenCalledTimes(3);

    cleanupOta();
  });

  it('shows live updating phases from statusChange and falls back to in-flight JS sync on iOS SettingsPage', async () => {
    const listeners = new Set<(status: unknown) => void>();
    const removeListener = vi.fn();
    let resolveSync!: (res: OtaSyncResult) => void;
    const plugin = installCapacitorOta('ios', {
      addListener: vi.fn(async (_event: string, cb: (status: unknown) => void) => {
        listeners.add(cb);
        return {
          remove: () => {
            listeners.delete(cb);
            removeListener();
          },
        };
      }),
      sync: vi.fn(
        () =>
          new Promise<OtaSyncResult>((resolve) => {
            resolveSync = resolve;
          }),
      ),
    });
    plugin.getStatus.mockResolvedValue({
      bundledVersion: '0.1.67',
      activeVersion: '0.1.71',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 1,
    });

    const host = createMockPlatformHost({ latencyMs: 0 });
    await useSettingsStore.getState().load(host);
    const { unmount } = render(
      <HostProvider host={host}>
        <SettingsPage />
      </HostProvider>,
    );
    await waitFor(() => {
      expect(listeners.size).toBe(1);
    });

    const syncPromise = syncOtaInBackground({ force: true, now: 10_000 });
    await waitFor(() => {
      expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在更新…');
    });

    act(() => {
      for (const cb of listeners) {
        cb({
          bundledVersion: '0.1.67',
          activeVersion: '0.1.71',
          isOtaActive: true,
          pendingVersion: null,
          nativeBridgeVersion: 1,
          isSyncing: true,
          syncPhase: 'checking',
        });
      }
    });
    expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在检查更新…');

    act(() => {
      for (const cb of listeners) {
        cb({
          bundledVersion: '0.1.67',
          activeVersion: '0.1.71',
          isOtaActive: true,
          pendingVersion: null,
          nativeBridgeVersion: 1,
          isSyncing: true,
          syncPhase: 'downloading',
          syncTargetVersion: '0.1.72',
          syncDownloadedBytes: 500,
          syncTotalBytes: 1000,
        });
      }
    });
    expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在更新 v0.1.72… 50%');

    await act(async () => {
      resolveSync({
        status: 'staged',
        bundledVersion: '0.1.67',
        activeVersion: '0.1.71',
        pendingVersion: '0.1.72',
        nativeBridgeVersion: 1,
      });
      await syncPromise;
    });
    expect(screen.queryByTestId('ota-updating-note')).toBeNull();
    expect(screen.getByTestId('ota-pending-note').textContent).toBe('v0.1.72 已就绪，下次启动生效');
    expect(screen.queryByTestId('settings-update-section')).toBeNull();

    unmount();
    await waitFor(() => {
      expect(removeListener).toHaveBeenCalledTimes(1);
    });
    await host.dispose();
  });
});

describe('SettingsPage silent OTA pending note and Android APK bundledVersion comparison', () => {
  it('shows quiet next-launch note on iOS when staged without rendering any check-update button', async () => {
    const plugin = installCapacitorOta('ios');
    plugin.getStatus.mockResolvedValue({
      bundledVersion: '0.1.67',
      activeVersion: '0.1.67',
      isOtaActive: false,
      pendingVersion: '0.1.68',
      nativeBridgeVersion: 1,
    });

    const host = createMockPlatformHost({ latencyMs: 0 });
    await useSettingsStore.getState().load(host);
    render(
      <HostProvider host={host}>
        <SettingsPage />
      </HostProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('ota-pending-note').textContent).toContain('v0.1.68 已就绪，下次启动生效');
    });
    expect(screen.queryByTestId('settings-update-section')).toBeNull();
    expect(screen.queryByTestId('check-update-btn')).toBeNull();
    await host.dispose();
  });

  it('hides OTA pending note on Android when nothing is staged while keeping Android APK update section', async () => {
    const plugin = installCapacitorOta('android');
    plugin.getStatus.mockResolvedValue({
      bundledVersion: '0.1.67',
      activeVersion: '0.1.68',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 1,
    });

    const host = createMockPlatformHost({ latencyMs: 0 });
    await useSettingsStore.getState().load(host);
    render(
      <HostProvider host={host}>
        <SettingsPage />
      </HostProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('settings-about-platform').textContent).toContain('v0.1.68');
    });
    expect(screen.queryByTestId('ota-pending-note')).toBeNull();
    expect(screen.getByTestId('settings-update-section')).toBeTruthy();
    expect(screen.getByTestId('update-status-text').textContent).toContain('v0.1.67');
    await host.dispose();
  });

  it('compares Android GitHub APK release against bundledVersion rather than OTA activeVersion', async () => {
    const plugin = installCapacitorOta('android');
    plugin.getStatus.mockResolvedValue({
      bundledVersion: '0.1.67',
      activeVersion: '0.1.68',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 1,
    });

    const baseHost = createMockPlatformHost({ latencyMs: 0 });
    const host = {
      ...baseHost,
      info: { ...baseHost.info, platform: 'android' as const, os: 'android' as const, version: '0.1.68' },
    };
    const fakeFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v0.1.68',
        name: 'Kotori v0.1.68',
        body: '- Native bridge update',
        published_at: '2026-12-25T09:00:00Z',
        html_url: 'https://github.com/codescv/kotori/releases/tag/v0.1.68',
        assets: [
          {
            name: 'kotori-0.1.68-android.apk',
            browser_download_url: 'https://github.com/codescv/kotori/releases/download/v0.1.68/kotori-0.1.68-android.apk',
            size: 5120000,
          },
        ],
      }),
    }) as unknown as typeof fetch;

    await useUpdateStore.getState().checkForUpdate(host, { silent: true, fetchImpl: fakeFetch });
    expect(useUpdateStore.getState().status).toBe('available');
    expect(useUpdateStore.getState().currentVersion).toBe('0.1.67');
    expect(useUpdateStore.getState().release?.version).toBe('0.1.68');
    await baseHost.dispose();
  });
});

describe('OTA config parity and release-ota packaging', () => {
  it('keeps packages/host-android/ota-config.json aligned with Android KotoriOtaConfig.java and valid P-256 SPKI key', () => {
    const cfg = JSON.parse(readFileSync(resolve(repoRoot, 'packages/host-android/ota-config.json'), 'utf8')) as {
      schema: number;
      appId: string;
      nativeBridgeVersion: number;
      manifestUrl: string;
      allowedBundleHosts: string[];
      publicKeySpkiBase64: string;
    };
    expect(cfg.schema).toBe(1);
    expect(cfg.appId).toBe('dev.kotori.app');
    expect(cfg.nativeBridgeVersion).toBeGreaterThanOrEqual(1);
    expect(cfg.manifestUrl).toBe('https://github.com/codescv/kotori/releases/download/ota-latest/ota-manifest.json');

    // Public key must parse as an EC prime256v1 SPKI key.
    const pub = createPublicKey({
      key: Buffer.from(cfg.publicKeySpkiBase64, 'base64'),
      format: 'der',
      type: 'spki',
    });
    expect(pub.asymmetricKeyType).toBe('ec');
    expect(pub.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');

    const javaSrc = readFileSync(
      resolve(repoRoot, 'packages/host-android/android/app/src/main/java/dev/kotori/app/KotoriOtaConfig.java'),
      'utf8',
    );
    expect(javaSrc).toContain(`APP_ID = "${cfg.appId}"`);
    expect(javaSrc).toContain(`NATIVE_BRIDGE_VERSION = ${cfg.nativeBridgeVersion};`);
    expect(javaSrc).toContain(`"${cfg.manifestUrl}"`);
    expect(javaSrc).toContain(`"${cfg.publicKeySpkiBase64}"`);
    for (const host of cfg.allowedBundleHosts) {
      expect(javaSrc).toContain(`"${host}"`);
    }
  });

  it('packages www into a deterministic ZIP, strips native-bridge.js, and signs/verifies P-256 manifest', () => {
    const work = mkdtempSync(resolve(tmpdir(), 'kotori-ota-pack-'));
    try {
      const distDir = resolve(work, 'www');
      const outDir = resolve(work, 'out');
      mkdirSync(resolve(distDir, 'assets'), { recursive: true });
      writeFileSync(resolve(distDir, 'index.html'), '<!doctype html><title>Kotori 0.1.67</title>');
      writeFileSync(resolve(distDir, 'native-bridge.js'), '/* must be stripped */');
      writeFileSync(resolve(distDir, 'assets/index-abc.js'), 'console.log("hi");');

      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const pubB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
      const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

      const res = packageOtaBundle({
        distDir,
        outDir,
        otaConfig: {
          appId: 'dev.kotori.app',
          publicKeySpkiBase64: pubB64,
          allowedBundleHosts: ['github.com'],
        },
        webVersion: '0.1.67',
        minNativeBridgeVersion: 1,
        bundleUrl: 'https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.67.zip',
        privateKeyPem: privPem,
        publishedAt: '2026-12-25T00:00:00Z',
      });

      expect(res.zipName).toBe('kotori-web-0.1.67.zip');
      expect(res.entryCount).toBe(2); // only index.html and assets/index-abc.js
      const zipBytes = readFileSync(res.zipPath);
      expect(zipBytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      expect(createHash('sha256').update(zipBytes).digest('hex')).toBe(res.manifest.sha256);
      expect(zipBytes.toString('latin1')).not.toContain('native-bridge.js');

      expect(verifyOtaManifest(res.manifest, pubB64)).toBe(true);
      expect(verifyOtaManifest({ ...res.manifest, webVersion: '0.1.99' }, pubB64)).toBe(false);

      // Deterministic ZIP output for identical entries.
      const z1 = buildZipBuffer([
        { path: 'b.txt', data: Buffer.from('bbb') },
        { path: 'a.txt', data: Buffer.from('aaa') },
      ]);
      const z2 = buildZipBuffer([
        { path: 'a.txt', data: Buffer.from('aaa') },
        { path: 'b.txt', data: Buffer.from('bbb') },
      ]);
      expect(z1.equals(z2)).toBe(true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
