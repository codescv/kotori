import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { zipSync } from 'fflate';
import { Directory } from './storage/native-filesystem';
import type { DownloadTask } from '@kotori/core';
import {
  createNativeDownload,
  type DownloadFileOptionsWithTransferId,
  type NativeDownloadFilesystemPlugin,
  type ProgressStatusWithTransferId,
} from './native-download';
import { createMemoryFs, createTestHost, DATA_ROOT, type TestHost } from './testing/harness';
import { fixtureBytes, fixtureText } from './testing/fixtures';

interface DeferredDownload {
  readonly options: DownloadFileOptionsWithTransferId;
  readonly absPath: string;
  resolve(bytes?: Uint8Array): void;
  reject(error: Error): void;
}

function createFakeFilesystemPlugin(
  fs: ReturnType<typeof createMemoryFs>,
  root: string,
  opts: {
    readonly supportCancel?: boolean;
    readonly rejectCancel?: boolean;
    readonly rejectOverwriteRename?: boolean;
  } = {},
) {
  const cleanRoot = root.replace(/\/+$/, '');
  const resolveRel = (rel: string): string => `${cleanRoot}/${rel.replace(/^\/+/, '')}`;
  const listeners = new Set<(status: ProgressStatusWithTransferId) => void>();
  const downloads: DeferredDownload[] = [];
  const cancelCalls: string[] = [];
  const renameCalls: Array<{ from: string; to: string }> = [];

  const plugin: NativeDownloadFilesystemPlugin = {
    downloadFile(options) {
      expect(options.directory).toBe(Directory.Data);
      const absPath = resolveRel(options.path);
      return new Promise((resolve, reject) => {
        downloads.push({
          options,
          absPath,
          resolve(bytes = new Uint8Array([1, 2, 3])) {
            void fs.writeFile(absPath, bytes).then(() => resolve({ path: absPath }));
          },
          reject(error) {
            reject(error);
          },
        });
      });
    },
    async rename(options) {
      renameCalls.push({ from: options.from, to: options.to });
      const from = resolveRel(options.from);
      const to = resolveRel(options.to);
      if (opts.rejectOverwriteRename && (await fs.stat(to)) !== undefined) {
        throw new Error('EEXIST: destination already exists');
      }
      const bytes = await fs.readFile(from);
      await fs.writeFile(to, bytes);
      await fs.remove(from);
    },
    async addListener(_eventName, listenerFunc) {
      listeners.add(listenerFunc);
      return {
        remove: async () => {
          listeners.delete(listenerFunc);
        },
      };
    },
    ...(opts.supportCancel
      ? {
          async cancelDownload({ transferId }: { readonly transferId: string }) {
            cancelCalls.push(transferId);
            if (opts.rejectCancel) {
              const err = new Error('UNIMPLEMENTED');
              (err as { code?: string }).code = 'UNIMPLEMENTED';
              throw err;
            }
          },
        }
      : {}),
  };

  const emitProgress = (status: ProgressStatusWithTransferId): void => {
    for (const l of [...listeners]) l(status);
  };

  return { plugin, downloads, cancelCalls, renameCalls, emitProgress, listenerCount: () => listeners.size };
}

const open: TestHost[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((t) => t.host.dispose()));
});

describe('createNativeDownload', () => {
  it('downloads into a hidden per-attempt staging file and atomically renames to dest on success', async () => {
    const fs = createMemoryFs();
    const fake = createFakeFilesystemPlugin(fs, DATA_ROOT, { supportCancel: true });
    const nativeDownload = createNativeDownload(fs, DATA_ROOT, fake.plugin);
    const dest = `${DATA_ROOT}/downloads/sample.bin`;
    const enc = new TextEncoder();
    const progress: Array<[number, number | undefined]> = [];

    const ac = new AbortController();
    const run = nativeDownload('https://example.com/sample.bin', dest, {
      signal: ac.signal,
      onProgress: (r, t) => progress.push([r, t]),
    });

    await vi.waitFor(() => expect(fake.downloads).toHaveLength(1));
    const dl = fake.downloads[0]!;
    expect(dl.options.path).toMatch(/^downloads\/\.kotori-dl-.*\.dlpart$/);
    expect(dl.options.path).not.toBe('downloads/sample.bin');
    expect(dl.options.transferId).toBeDefined();

    fake.emitProgress({ url: 'https://example.com/sample.bin', bytes: 50, contentLength: 100, transferId: dl.options.transferId });
    expect(progress).toEqual([[50, 100]]);

    dl.resolve(enc.encode('final-payload'));
    await run;

    expect(fs.readTextSync(dest)).toBe('final-payload');
    expect(await fs.stat(dl.absPath)).toBeUndefined();
    expect(fake.renameCalls).toEqual([{ from: dl.options.path, to: 'downloads/sample.bin' }]);
    expect(fake.listenerCount()).toBe(0);
  });

  it('aborted attempt removes ONLY its own staging file on late completion and never deletes or overwrites a resumed dest', async () => {
    const fs = createMemoryFs();
    const fake = createFakeFilesystemPlugin(fs, DATA_ROOT, { supportCancel: true });
    const nativeDownload = createNativeDownload(fs, DATA_ROOT, fake.plugin);
    const dest = `${DATA_ROOT}/downloads/movie.mkv`;
    const enc = new TextEncoder();

    // Attempt 1 starts and gets aborted (simulating pause/cancel while Android HttpURLConnection keeps running).
    const ac1 = new AbortController();
    const p1 = nativeDownload('https://example.com/movie.mkv', dest, {
      signal: ac1.signal,
      onProgress: () => undefined,
    });
    await vi.waitFor(() => expect(fake.downloads).toHaveLength(1));
    const dl1 = fake.downloads[0]!;
    ac1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'cancelled' });
    expect(fake.cancelCalls).toEqual([dl1.options.transferId]);

    // Attempt 2 starts for the SAME dest and finishes cleanly.
    const ac2 = new AbortController();
    const p2 = nativeDownload('https://example.com/movie.mkv', dest, {
      signal: ac2.signal,
      onProgress: () => undefined,
    });
    await vi.waitFor(() => expect(fake.downloads).toHaveLength(2));
    const dl2 = fake.downloads[1]!;
    expect(dl2.options.path).not.toBe(dl1.options.path);
    expect(dl2.options.transferId).not.toBe(dl1.options.transferId);

    dl2.resolve(enc.encode('attempt-2-good-bytes'));
    await p2;
    expect(fs.readTextSync(dest)).toBe('attempt-2-good-bytes');

    // Attempt 1 finishes LATE on Android — must delete ONLY stage 1, leaving dest completely intact!
    dl1.resolve(enc.encode('stale-attempt-1-bytes'));
    await vi.waitFor(async () => expect(await fs.stat(dl1.absPath)).toBeUndefined());

    expect(fs.readTextSync(dest)).toBe('attempt-2-good-bytes');
    expect(fake.renameCalls).toHaveLength(1);
    expect(fake.renameCalls[0]?.from).toBe(dl2.options.path);
  });

  it('superseded non-aborted attempt deletes only its own staging file and never overwrites a newer generation', async () => {
    const fs = createMemoryFs();
    const fake = createFakeFilesystemPlugin(fs, DATA_ROOT);
    const nativeDownload = createNativeDownload(fs, DATA_ROOT, fake.plugin);
    const dest = `${DATA_ROOT}/downloads/ep.srt`;
    const enc = new TextEncoder();

    const p1 = nativeDownload('https://example.com/ep.srt', dest, {
      signal: new AbortController().signal,
      onProgress: () => undefined,
    });
    await vi.waitFor(() => expect(fake.downloads).toHaveLength(1));
    const dl1 = fake.downloads[0]!;

    const p2 = nativeDownload('https://example.com/ep.srt', dest, {
      signal: new AbortController().signal,
      onProgress: () => undefined,
    });
    await vi.waitFor(() => expect(fake.downloads).toHaveLength(2));
    const dl2 = fake.downloads[1]!;

    dl2.resolve(enc.encode('newer-generation'));
    await p2;

    dl1.resolve(enc.encode('older-generation'));
    await expect(p1).rejects.toMatchObject({ code: 'cancelled' });

    expect(fs.readTextSync(dest)).toBe('newer-generation');
    expect(await fs.stat(dl1.absPath)).toBeUndefined();
    expect(await fs.stat(dl2.absPath)).toBeUndefined();
  });

  it('isolates progress events by transferId when present and falls back to URL guarded by generation on Android', async () => {
    const fs = createMemoryFs();
    const fake = createFakeFilesystemPlugin(fs, DATA_ROOT);
    const nativeDownload = createNativeDownload(fs, DATA_ROOT, fake.plugin);
    const url = 'https://example.com/shared.zip';

    const p1Progress: number[] = [];
    const p2Progress: number[] = [];
    const p1 = nativeDownload(url, `${DATA_ROOT}/downloads/a.zip`, {
      signal: new AbortController().signal,
      onProgress: (b) => p1Progress.push(b),
    });
    const p2 = nativeDownload(url, `${DATA_ROOT}/downloads/b.zip`, {
      signal: new AbortController().signal,
      onProgress: (b) => p2Progress.push(b),
    });
    await vi.waitFor(() => expect(fake.downloads).toHaveLength(2));
    const [dl1, dl2] = fake.downloads;

    // iOS additive transferId routes strictly to matching attempt even with identical URL.
    fake.emitProgress({ url, bytes: 11, contentLength: 100, transferId: dl1!.options.transferId });
    fake.emitProgress({ url, bytes: 22, contentLength: 100, transferId: dl2!.options.transferId });
    fake.emitProgress({ url, bytes: 99, contentLength: 100, transferId: 'unknown-id' });
    expect(p1Progress).toEqual([11]);
    expect(p2Progress).toEqual([22]);

    // Android fallback (no transferId): matches url when active & latest.
    fake.emitProgress({ url, bytes: 33, contentLength: 100 });
    expect(p1Progress).toEqual([11, 33]);
    expect(p2Progress).toEqual([22, 33]);

    dl1!.resolve();
    dl2!.resolve();
    await Promise.all([p1, p2]);
  });

  it('swallows UNIMPLEMENTED errors from cancelDownload and falls back cleanly when rename rejects overwrite', async () => {
    const fs = createMemoryFs();
    const fake = createFakeFilesystemPlugin(fs, DATA_ROOT, {
      supportCancel: true,
      rejectCancel: true,
      rejectOverwriteRename: true,
    });
    const nativeDownload = createNativeDownload(fs, DATA_ROOT, fake.plugin);
    const dest = `${DATA_ROOT}/downloads/existing.bin`;
    const enc = new TextEncoder();

    // Pre-existing dest file + plugin that refuses overwrite on rename -> safe remove + retry succeeds.
    await fs.writeFile(dest, enc.encode('old-version'));
    const p1 = nativeDownload('https://example.com/existing.bin', dest, {
      signal: new AbortController().signal,
      onProgress: () => undefined,
    });
    await vi.waitFor(() => expect(fake.downloads).toHaveLength(1));
    fake.downloads[0]!.resolve(enc.encode('new-version'));
    await p1;
    expect(fs.readTextSync(dest)).toBe('new-version');
    expect(fake.renameCalls).toHaveLength(2);

    // Abort when cancelDownload rejects with UNIMPLEMENTED -> still rejects cleanly as cancelled without unhandled error.
    const ac = new AbortController();
    const p2 = nativeDownload('https://example.com/other.bin', `${DATA_ROOT}/downloads/other.bin`, {
      signal: ac.signal,
      onProgress: () => undefined,
    });
    await vi.waitFor(() => expect(fake.downloads).toHaveLength(2));
    ac.abort();
    await expect(p2).rejects.toMatchObject({ code: 'cancelled' });
    expect(fake.cancelCalls).toHaveLength(1);
    fake.downloads[1]!.reject(new Error('network error'));
  });

  it('runMokuro uses unique per-attempt temp zip paths so pause+resume with nativeDownload never collides', async () => {
    const mokuro = fixtureText('mokuro-subfolder/Test Manga 第2巻.mokuro');
    const png = fixtureBytes('mokuro-subfolder/Test Manga 第2巻/001.png');
    const zip = zipSync({ 'Test Manga 第2巻/001.png': png, 'Test Manga 第2巻/002.png': png, 'Test Manga 第2巻/003.png': png });
    const enc = new TextEncoder();

    const fs = createMemoryFs();
    const fake = createFakeFilesystemPlugin(fs, DATA_ROOT, { supportCancel: true });
    const seenZipTargets: string[] = [];
    const baseNative = createNativeDownload(fs, DATA_ROOT, fake.plugin);
    const t = await createTestHost(
      {
        downloadToFile: (url, path, opts) => {
          if (path.endsWith('.zip')) seenZipTargets.push(path);
          return baseNative(url, path, opts);
        },
      },
      { fs, idbFactory: new IDBFactory(), clock: { now: 1_700_000_000_000 } },
    );
    open.push(t);

    const task = await t.host.downloads.start({
      source: {
        kind: 'mokuro-moe',
        volume: {
          name: 'Test Manga 第2巻',
          mokuroUrl: 'https://example.com/v2.mokuro',
          imagesUrl: 'https://example.com/v2.zip',
          imagesKind: 'archive',
        },
      },
      autoImport: true,
    });

    // 1st attempt: resolve .mokuro, pause while zip is in flight.
    await vi.waitFor(() => expect(fake.downloads).toHaveLength(1));
    fake.downloads[0]!.resolve(enc.encode(mokuro));
    await vi.waitFor(() => expect(fake.downloads).toHaveLength(2));
    const zipAttempt1 = fake.downloads[1]!;

    await t.host.downloads.pause(task.id);
    expect(fake.cancelCalls).toContain(zipAttempt1.options.transferId);

    // Resume: 2nd attempt gets a fresh unique temp zip path.
    await t.host.downloads.resume(task.id);
    await vi.waitFor(() => expect(fake.downloads).toHaveLength(3));
    fake.downloads[2]!.resolve(enc.encode(mokuro));
    await vi.waitFor(() => expect(fake.downloads).toHaveLength(4));
    const zipAttempt2 = fake.downloads[3]!;

    expect(seenZipTargets).toHaveLength(2);
    expect(seenZipTargets[0]).not.toBe(seenZipTargets[1]);

    // Late resolution of attempt 1's zip must not interfere with attempt 2.
    zipAttempt1.resolve(enc.encode('corrupt-stale-zip'));
    zipAttempt2.resolve(zip);

    const done = await new Promise<DownloadTask>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for mokuro completion')), 3000);
      const off = t.host.subscribe((e) => {
        if (e.type === 'download-updated' && e.task.id === task.id && e.task.status === 'completed') {
          clearTimeout(timer);
          off();
          resolve(e.task);
        }
      });
      void t.host.downloads.get(task.id).then((d) => {
        if (d.status === 'completed') {
          clearTimeout(timer);
          off();
          resolve(d);
        }
      });
    });
    expect(done.status).toBe('completed');
    expect(done.importedVolumeId).toBeDefined();
    expect(await fs.stat(seenZipTargets[0]!)).toBeUndefined();
    expect(await fs.stat(seenZipTargets[1]!)).toBeUndefined();
  });
});
