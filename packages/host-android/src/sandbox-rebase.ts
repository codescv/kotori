/**
 * Startup IndexedDB path-rebase migration for iOS sandbox container UUID rotation.
 *
 * On iOS, every app update or reinstall moves the app's data container to a new UUID:
 *   `/var/mobile/Containers/Data/Application/<OLD_UUID>/Library/Application Support/KotoriData/...`
 *   → `/var/mobile/Containers/Data/Application/<NEW_UUID>/Library/Application Support/KotoriData/...`
 *
 * Although the iOS native bridge rebases individual filesystem calls on the fly,
 * JS-side `isWithin(...)` checks (delete cleanup, download resume, exclusion matching)
 * compare persisted IndexedDB paths against the new `deps.dataRoot`. This module
 * idempotently rebases persisted paths in IndexedDB at startup whenever `dataRoot`
 * itself is an iOS `KotoriData` sandbox container, while leaving Android paths and
 * external user paths strictly untouched.
 */
import type { AppSettings, DownloadFile, DownloadTask } from '@kotori/core';
import type { KotoriDb, StoredEpisode, StoredSeries, StoredTrack, StoredVolume } from './storage/idb';

const SETTINGS_KEY = 'app';
const EXCLUDED_EPISODE_PATHS_KEY = 'excluded_episode_paths';

/**
 * Matches an iOS sandbox `KotoriData` container prefix (optional `file://` scheme):
 *   1: optional `file://`
 *   2: prefix ending in `/Containers/Data/Application/`
 *   3: container UUID segment (`[^/]+`)
 *   4: subpath ending in `/KotoriData` (non-greedy so nested user folders named `KotoriData` stay in the suffix)
 */
const IOS_KOTORI_CONTAINER_RE =
  /^(file:\/\/)?(\/(?:[^/]+\/)*?Containers\/Data\/Application\/)([^/]+)((?:\/[^/]+)*?\/KotoriData)(?=\/|$)/;

export interface IosKotoriContainerRoot {
  readonly scheme: string;
  readonly prefixBeforeUuid: string;
  readonly uuid: string;
  readonly kotoriSuffix: string;
  /** Full POSIX root path ending in `/KotoriData` (no trailing slash, no `file://`). */
  readonly posixRoot: string;
}

export interface SandboxRebaseResult {
  readonly migrated: boolean;
  readonly updatedRecords: number;
}

/**
 * Parse `dataRoot` as an iOS sandbox `KotoriData` container root.
 * Returns `undefined` for Android paths, external directories, or any non-iOS-sandbox root.
 */
export function parseIosKotoriDataRoot(dataRoot: string): IosKotoriContainerRoot | undefined {
  const trimmed = dataRoot.replace(/\/+$/, '');
  const match = IOS_KOTORI_CONTAINER_RE.exec(trimmed);
  if (!match || match[0].length !== trimmed.length) return undefined;
  const scheme = match[1] ?? '';
  const prefixBeforeUuid = match[2] ?? '';
  const uuid = match[3] ?? '';
  const kotoriSuffix = match[4] ?? '';
  if (prefixBeforeUuid === '' || uuid === '' || kotoriSuffix === '') return undefined;
  return {
    scheme,
    prefixBeforeUuid,
    uuid,
    kotoriSuffix,
    posixRoot: `${prefixBeforeUuid}${uuid}${kotoriSuffix}`,
  };
}

/**
 * Rebase a single persisted path from an older iOS `KotoriData` container UUID onto `target`.
 * Returns `path` verbatim when it is not inside an iOS `KotoriData` container or already uses `target.uuid`.
 */
export function rebaseIosSandboxPath(path: string, target: IosKotoriContainerRoot): string {
  const match = IOS_KOTORI_CONTAINER_RE.exec(path);
  if (!match) return path;
  const scheme = match[1] ?? '';
  const oldUuid = match[3] ?? '';
  if (oldUuid === '' || oldUuid === target.uuid) return path;
  const remainder = path.slice(match[0].length);
  return `${scheme}${target.posixRoot}${remainder}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rebaseStringArray(
  items: readonly string[],
  target: IosKotoriContainerRoot,
  dedupe = false,
): { readonly next: readonly string[]; readonly changed: boolean } {
  let changed = false;
  const out: string[] = [];
  const seen = dedupe ? new Set<string>() : undefined;
  for (const item of items) {
    const next = typeof item === 'string' ? rebaseIosSandboxPath(item, target) : item;
    if (next !== item) changed = true;
    if (seen) {
      if (seen.has(next)) {
        changed = true;
        continue;
      }
      seen.add(next);
    }
    out.push(next);
  }
  return { next: changed ? out : items, changed };
}

function rebaseSettingsRecord(
  raw: unknown,
  target: IosKotoriContainerRoot,
): { readonly next: AppSettings; readonly changed: boolean } | undefined {
  if (!isPlainObject(raw)) return undefined;
  let changed = false;
  const out: Record<string, unknown> = { ...raw };

  if (isPlainObject(raw.downloads) && typeof raw.downloads.downloadDir === 'string') {
    const nextDir = rebaseIosSandboxPath(raw.downloads.downloadDir, target);
    if (nextDir !== raw.downloads.downloadDir) {
      out.downloads = { ...raw.downloads, downloadDir: nextDir };
      changed = true;
    }
  }

  if (isPlainObject(raw.library)) {
    let libChanged = false;
    const nextLib: Record<string, unknown> = { ...raw.library };
    if (Array.isArray(raw.library.animeRoots)) {
      const res = rebaseStringArray(raw.library.animeRoots as readonly string[], target);
      if (res.changed) {
        nextLib.animeRoots = res.next;
        libChanged = true;
      }
    }
    if (Array.isArray(raw.library.mangaRoots)) {
      const res = rebaseStringArray(raw.library.mangaRoots as readonly string[], target);
      if (res.changed) {
        nextLib.mangaRoots = res.next;
        libChanged = true;
      }
    }
    if (libChanged) {
      out.library = nextLib;
      changed = true;
    }
  }

  return { next: out as unknown as AppSettings, changed };
}

/**
 * Idempotently rebase all persisted iOS `KotoriData` paths across IndexedDB stores
 * (`settings`, `excluded_episode_paths`, `series`, `episodes`, `tracks`, `volumes`, `downloads`).
 *
 * Strictly gated to iOS `KotoriData` container roots — returns immediately with zero DB
 * operations on Android or non-sandbox roots.
 */
export async function migrateIosSandboxPaths(db: KotoriDb, dataRoot: string): Promise<SandboxRebaseResult> {
  const target = parseIosKotoriDataRoot(dataRoot);
  if (!target) return { migrated: false, updatedRecords: 0 };

  const tx = db.transaction(['settings', 'series', 'episodes', 'tracks', 'volumes', 'downloads'], 'readwrite');
  const settingsStore = tx.objectStore('settings');
  const seriesStore = tx.objectStore('series');
  const episodesStore = tx.objectStore('episodes');
  const tracksStore = tx.objectStore('tracks');
  const volumesStore = tx.objectStore('volumes');
  const downloadsStore = tx.objectStore('downloads');

  const [rawAppSettings, rawExcluded, allSeries, allEpisodes, allTracks, allVolumes, allDownloads] = await Promise.all([
    settingsStore.get(SETTINGS_KEY),
    settingsStore.get(EXCLUDED_EPISODE_PATHS_KEY),
    seriesStore.getAll(),
    episodesStore.getAll(),
    tracksStore.getAll(),
    volumesStore.getAll(),
    downloadsStore.getAll(),
  ]);

  const writes: Promise<unknown>[] = [];
  let updatedRecords = 0;

  const rebasedSettings = rebaseSettingsRecord(rawAppSettings, target);
  if (rebasedSettings?.changed) {
    writes.push(settingsStore.put(rebasedSettings.next, SETTINGS_KEY));
    updatedRecords += 1;
  }

  if (Array.isArray(rawExcluded)) {
    const validStrings = rawExcluded.filter((x): x is string => typeof x === 'string' && x.length > 0);
    const res = rebaseStringArray(validStrings, target, true);
    if (res.changed) {
      writes.push(settingsStore.put(res.next, EXCLUDED_EPISODE_PATHS_KEY));
      updatedRecords += 1;
    }
  }

  for (const series of allSeries) {
    const nextSourcePath = rebaseIosSandboxPath(series.sourcePath, target);
    if (nextSourcePath !== series.sourcePath) {
      const next: StoredSeries = { ...series, sourcePath: nextSourcePath };
      writes.push(seriesStore.put(next));
      updatedRecords += 1;
    }
  }

  for (const episode of allEpisodes) {
    const nextFilePath = rebaseIosSandboxPath(episode.filePath, target);
    if (nextFilePath !== episode.filePath) {
      const next: StoredEpisode = { ...episode, filePath: nextFilePath };
      writes.push(episodesStore.put(next));
      updatedRecords += 1;
    }
  }

  for (const track of allTracks) {
    if (track.filePath === undefined) continue;
    const nextFilePath = rebaseIosSandboxPath(track.filePath, target);
    if (nextFilePath !== track.filePath) {
      const next: StoredTrack = { ...track, filePath: nextFilePath };
      writes.push(tracksStore.put(next));
      updatedRecords += 1;
    }
  }

  for (const volume of allVolumes) {
    const nextSourcePath = rebaseIosSandboxPath(volume.sourcePath, target);
    const nextImageRoot = rebaseIosSandboxPath(volume.imageRoot, target);
    if (nextSourcePath !== volume.sourcePath || nextImageRoot !== volume.imageRoot) {
      const next: StoredVolume = { ...volume, sourcePath: nextSourcePath, imageRoot: nextImageRoot };
      writes.push(volumesStore.put(next));
      updatedRecords += 1;
    }
  }

  for (const task of allDownloads) {
    const nextTargetDir = rebaseIosSandboxPath(task.targetDir, target);
    let filesChanged = false;
    let nextFiles: readonly DownloadFile[] | undefined = task.files;
    if (task.files !== undefined) {
      const mapped = task.files.map((file) => {
        const nextPath = rebaseIosSandboxPath(file.path, target);
        if (nextPath !== file.path) {
          filesChanged = true;
          return { ...file, path: nextPath };
        }
        return file;
      });
      if (filesChanged) nextFiles = mapped;
    }
    if (nextTargetDir !== task.targetDir || filesChanged) {
      const next: DownloadTask = {
        ...task,
        targetDir: nextTargetDir,
        ...(nextFiles !== undefined ? { files: nextFiles } : {}),
      };
      writes.push(downloadsStore.put(next));
      updatedRecords += 1;
    }
  }

  await Promise.all([...writes, tx.done]);
  return { migrated: updatedRecords > 0, updatedRecords };
}
