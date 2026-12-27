/**
 * Safe native download helper over `@capacitor/filesystem` `downloadFile`.
 *
 * Key invariants:
 * 1. Each attempt downloads into a **unique per-attempt hidden sibling staging file**
 *    (`.kotori-dl-<attemptId>.dlpart`) inside `Directory.Data`, NEVER directly into `dest`.
 * 2. A per-`dest` monotonic attempt generation ensures only the latest, non-aborted attempt
 *    may promote (`Filesystem.rename`) its staging file into `dest`.
 * 3. On abort, error, or superseded completion, ONLY that attempt's own staging file is
 *    removed — `fs.remove(dest)` is NEVER called by an aborted/stale attempt.
 * 4. Passes an additive `transferId` to `Filesystem.downloadFile`:
 *    - When progress events include `transferId` (iOS), matching is strict on `transferId`.
 *    - When `transferId` is absent (Android `@capacitor/filesystem`), falls back to `url`
 *      guarded by `!signal.aborted && isLatest()`.
 *    - On abort, feature-detects and invokes `Filesystem.cancelDownload({ transferId })`,
 *      swallowing unimplemented errors on Android / older iOS hosts.
 */
import type { PluginListenerHandle } from '@capacitor/core';
import { Directory, Filesystem } from './storage/native-filesystem';
import type { DownloadFileOptions, DownloadFileResult, ProgressStatus, RenameOptions } from './storage/native-filesystem';
import { KotoriError } from './adapters/core';
import type { DownloadToFileOptions, FsOps } from './deps';
import { dirname, isWithin, joinPath } from './paths';

export interface DownloadFileOptionsWithTransferId extends DownloadFileOptions {
  readonly transferId?: string | undefined;
}

export interface ProgressStatusWithTransferId extends ProgressStatus {
  readonly transferId?: string | undefined;
}

export interface NativeDownloadFilesystemPlugin {
  downloadFile(options: DownloadFileOptionsWithTransferId): Promise<DownloadFileResult>;
  rename(options: RenameOptions): Promise<void>;
  addListener(
    eventName: 'progress',
    listenerFunc: (status: ProgressStatusWithTransferId) => void,
  ): Promise<PluginListenerHandle>;
  cancelDownload?(options: { readonly transferId: string }): Promise<unknown>;
}

/**
 * Create a `downloadToFile` implementation backed by `Filesystem.downloadFile` + per-attempt
 * staging + generation guard + additive `transferId` / optional `cancelDownload`.
 *
 * IMPORTANT Android quirk in `@capacitor/filesystem` 8.x (`LegacyFilesystemImplementation.kt`):
 * 1. Omitting `directory` defaults to `Environment.DIRECTORY_DOWNLOADS` (`"Download"`),
 *    which `getDirectory()` does not recognise and returns `null` (`NullPointerException`).
 * 2. `recursive: true` is ignored by `LegacyFilesystemImplementation`, so the parent
 *    directory must be created beforehand with `fs.mkdir(dirname(path))`.
 * 3. When `directory: Directory.Data` is supplied, `path` must be relative to `dataRoot`.
 */
export function createNativeDownload(
  fs: FsOps,
  dataRoot: string,
  plugin: NativeDownloadFilesystemPlugin = Filesystem as unknown as NativeDownloadFilesystemPlugin,
): (url: string, path: string, options: DownloadToFileOptions) => Promise<void> {
  const latestGenByPath = new Map<string, number>();
  let nextAttemptSeq = 0;

  return async function nativeDownload(url: string, path: string, options: DownloadToFileOptions): Promise<void> {
    const root = dataRoot.replace(/\/+$/, '');
    if (!isWithin(path, root)) {
      throw new KotoriError('unsupported', 'nativeDownload only supports paths within Directory.Data');
    }
    const relPath = path.slice(root.length).replace(/^\/+/, '');
    if (relPath === '') {
      throw new KotoriError('invalid-argument', 'nativeDownload target path cannot be root');
    }
    if (options.signal.aborted) {
      throw new KotoriError('cancelled', 'download aborted');
    }

    const pathKey = relPath.replace(/\/+$/, '');
    nextAttemptSeq += 1;
    const myGen = nextAttemptSeq;
    latestGenByPath.set(pathKey, myGen);
    const isLatest = (): boolean => latestGenByPath.get(pathKey) === myGen;

    const attemptId = `${myGen}-${Math.random().toString(36).slice(2, 10)}`;
    const transferId = `dl-${attemptId}`;
    const stageName = `.kotori-dl-${attemptId}.dlpart`;
    const slashIdx = relPath.lastIndexOf('/');
    const stagingRelPath = slashIdx >= 0 ? `${relPath.slice(0, slashIdx)}/${stageName}` : stageName;
    const stagingAbsPath = joinPath(root, stagingRelPath);

    const cleanupStage = (): Promise<void> => fs.remove(stagingAbsPath).catch(() => undefined);
    const releaseGenIfLatest = (): void => {
      if (latestGenByPath.get(pathKey) === myGen) latestGenByPath.delete(pathKey);
    };

    const requestNativeCancel = (): void => {
      const cancelFn = plugin.cancelDownload;
      if (typeof cancelFn !== 'function') return;
      void Promise.resolve()
        .then(() => cancelFn.call(plugin, { transferId }))
        .catch(() => undefined);
    };

    const promote = async (): Promise<void> => {
      try {
        await plugin.rename({
          from: stagingRelPath,
          to: relPath,
          directory: Directory.Data,
          toDirectory: Directory.Data,
        });
      } catch (renameErr) {
        // Fallback for any Filesystem runtime that rejects overwriting an existing file:
        // only touch `path` if this attempt is still the latest and not aborted.
        if (!options.signal.aborted && isLatest() && (await fs.stat(path).catch(() => undefined)) !== undefined) {
          await fs.remove(path);
          if (options.signal.aborted || !isLatest()) {
            throw new KotoriError('cancelled', 'download aborted');
          }
          await plugin.rename({
            from: stagingRelPath,
            to: relPath,
            directory: Directory.Data,
            toDirectory: Directory.Data,
          });
          return;
        }
        throw renameErr;
      }
    };

    await fs.mkdir(dirname(path));
    if (options.signal.aborted || !isLatest()) {
      releaseGenIfLatest();
      throw new KotoriError('cancelled', 'download aborted');
    }

    const listener = await plugin.addListener('progress', (status) => {
      if (options.signal.aborted || !isLatest()) return;
      if (status.transferId !== undefined) {
        if (status.transferId !== transferId) return;
      } else if (status.url !== url) {
        return;
      }
      options.onProgress(status.bytes, status.contentLength > 0 ? status.contentLength : undefined);
    });

    let promoted = false;
    let raceSettled = false;
    let downloadSettled = false;
    let onAbort: (() => void) | undefined;
    try {
      if (options.signal.aborted || !isLatest()) {
        releaseGenIfLatest();
        throw new KotoriError('cancelled', 'download aborted');
      }
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => {
          requestNativeCancel();
          reject(new KotoriError('cancelled', 'download aborted'));
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
      });
      const download = plugin.downloadFile({
        url,
        path: stagingRelPath,
        directory: Directory.Data,
        progress: true,
        recursive: true,
        transferId,
        ...(options.headers ? { headers: { ...options.headers } } : {}),
      });
      // Always attach a settlement handler so an abandoned native download never causes
      // an unhandled rejection and always removes ONLY its own staging file when it finishes.
      void download.then(
        () => {
          downloadSettled = true;
          if (raceSettled && !promoted) void cleanupStage();
          if (raceSettled) releaseGenIfLatest();
        },
        () => {
          downloadSettled = true;
          if (raceSettled && !promoted) void cleanupStage();
          if (raceSettled) releaseGenIfLatest();
        },
      );
      try {
        await Promise.race([download, aborted]);
        raceSettled = true;
      } catch (error) {
        raceSettled = true;
        await cleanupStage();
        if (downloadSettled) releaseGenIfLatest();
        throw error;
      }
      if (options.signal.aborted || !isLatest()) {
        await cleanupStage();
        releaseGenIfLatest();
        throw new KotoriError('cancelled', 'download aborted');
      }
      try {
        await promote();
        promoted = true;
      } catch (error) {
        await cleanupStage();
        throw error;
      } finally {
        releaseGenIfLatest();
      }
    } finally {
      if (onAbort) options.signal.removeEventListener('abort', onAbort);
      await listener.remove().catch(() => undefined);
    }
  };
}
