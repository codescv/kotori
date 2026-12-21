/**
 * Anime library over the Capacitor filesystem + IndexedDB.
 *
 * Import scans a picked directory (or a single video file): video files
 * become episodes (`parseEpisodeName`), sidecar subtitles are attached by
 * basename prefix (falling back to a unique episode-number match), the
 * default track prefers `anime.preferredSubtitleLanguages` (default `ja`).
 * `mediaUrl = convertFileSrc(filePath)`. Parsed cues are cached in an LRU
 * (32 tracks) keyed by `(trackId, mtime, size)`; `delayMs` is applied on read.
 */
import type {
  AnimeApi,
  AnimeEpisode,
  AnimeSeries,
  DownloadRequest,
  DownloadTask,
  JimakuEntry,
  LanguageTag,
  ParsedSubtitleTrack,
  PlaybackProgress,
  SubtitleFormat,
  SubtitleTrack,
  SubtitleTrackOrigin,
  VideoContainer,
} from '@kotori/core';
import {
  KotoriError,
  applyDelay,
  compareNatural,
  createSubtitleSearchClient,
  detectSubtitleLanguageFromName,
  isInFlightDownloadStatus,
  matchJimakuFilesToEpisodes,
  parseEpisodeName,
  parseSubtitle,
} from '../adapters/core';
import { KeyedDebouncer, stableId, uniqueId, type HostContext } from '../context';
import type { FsEntry } from '../deps';
import { basename, dirname, extname, isWithin, joinPath, safeFileName, stem } from '../paths';
import type { StoredEpisode, StoredSeries, StoredTrack } from '../storage/idb';

const VIDEO_EXT: Readonly<Record<string, VideoContainer>> = {
  mp4: 'mp4',
  m4v: 'mp4',
  mov: 'mp4',
  mkv: 'mkv',
  webm: 'webm',
  avi: 'other',
  ts: 'other',
};
const SUBTITLE_EXT: Readonly<Record<string, SubtitleFormat>> = { srt: 'srt', vtt: 'vtt', ass: 'ass', ssa: 'ass' };
const CUE_CACHE_SIZE = 32;
const EXCLUDED_EPISODE_PATHS_KEY = 'excluded_episode_paths';

function stemMatches(subStem: string, videoStem: string): boolean {
  const s = subStem.toLowerCase();
  const v = videoStem.toLowerCase();
  if (!s.startsWith(v)) return false;
  const next = s.charAt(v.length);
  return next === '' || /[.\s_\-[(（【]/.test(next);
}

export interface AddTrackFileOptions {
  readonly path: string;
  readonly fileName: string;
  readonly origin: SubtitleTrackOrigin;
  readonly language?: LanguageTag;
  /** Copy into `subtitles/{episodeId}/` (true for user picks; false when already in app data). */
  readonly copy: boolean;
}

export interface AnimeLibrary extends AnimeApi {
  /** Register a subtitle file already on disk (downloads use this). */
  addTrackFromFile(episodeId: string, options: AddTrackFileOptions): Promise<SubtitleTrack>;
  /** Persist pending (debounced) progress. */
  flush(): Promise<void>;
  autoFetchJimaku(
    seriesId: string,
    options?: { readonly entryId?: number; readonly aliases?: readonly string[]; readonly anilistId?: number },
  ): Promise<readonly DownloadTask[]>;
}

export interface AnimeLibraryHooks {
  readonly startDownload: (request: DownloadRequest) => Promise<DownloadTask>;
  readonly listDownloads?: () => Promise<readonly DownloadTask[]>;
}

interface MediaScan {
  readonly root: string;
  readonly videos: readonly FsEntry[];
  readonly subs: readonly FsEntry[];
}

function isVideo(name: string): boolean {
  return VIDEO_EXT[extname(name)] !== undefined;
}
function isSubtitle(name: string): boolean {
  return SUBTITLE_EXT[extname(name)] !== undefined;
}

/** Attach each subtitle to the video whose stem is its longest boundary-aligned prefix, else to the unique same-episode video. */
export function matchSidecars(videos: readonly FsEntry[], subs: readonly FsEntry[]): Map<string, FsEntry[]> {
  const out = new Map<string, FsEntry[]>(videos.map((v) => [v.path, []]));
  const episodeOf = new Map(videos.map((v) => [v.path, parseEpisodeName(v.name).episode]));
  for (const sub of subs) {
    const subStem = stem(sub.name);
    let best: FsEntry | undefined;
    for (const video of videos) {
      const videoStem = stem(video.name);
      if (stemMatches(subStem, videoStem) && (best === undefined || videoStem.length > stem(best.name).length)) best = video;
    }
    if (best === undefined) {
      const n = parseEpisodeName(sub.name).episode;
      const candidates = n === undefined ? [] : videos.filter((v) => episodeOf.get(v.path) === n);
      if (candidates.length === 1) best = candidates[0];
    }
    if (best !== undefined) out.get(best.path)?.push(sub);
  }
  return out;
}

const FORMAT_RANK: Readonly<Record<SubtitleFormat, number>> = { vtt: 0, ass: 1, srt: 2 };

function trackRank(t: Pick<StoredTrack, 'language' | 'format'>, preferred: readonly LanguageTag[]): number {
  const i = t.language ? preferred.indexOf(t.language) : -1;
  const langRank = (i < 0 ? 100 : i) * 10;
  const formatRank = FORMAT_RANK[t.format] ?? 9;
  return langRank + formatRank;
}

/** Choose a default track: preferred languages in order, preferring `.vtt` over `.ass`/`.srt` within the same language. */
function pickDefault(tracks: readonly StoredTrack[], preferred: readonly LanguageTag[]): string | undefined {
  if (tracks.length === 0) return undefined;
  return [...tracks].sort((a, b) => trackRank(a, preferred) - trackRank(b, preferred))[0]?.id;
}

function sortEpisodes(a: StoredEpisode, b: StoredEpisode): number {
  const ea = a.parsedName.episode ?? Number.MAX_SAFE_INTEGER;
  const eb = b.parsedName.episode ?? Number.MAX_SAFE_INTEGER;
  return ea - eb || compareNatural(a.fileName, b.fileName);
}

export function createAnimeLibrary(ctx: HostContext, hooks: AnimeLibraryHooks): AnimeLibrary {
  const { db, deps, dirs } = ctx;
  const cueCache = new Map<string, { stamp: string; parsed: ParsedSubtitleTrack }>();
  const autoFetchInFlight = new Map<string, Promise<readonly DownloadTask[]>>();
  const subtitleClient = createSubtitleSearchClient({
    fetch: deps.fetch,
    jimakuApiKey: () => ctx.settings.current().anime.jimakuApiKey,
  });

  const progress = new KeyedDebouncer<PlaybackProgress>(deps.progressDebounceMs, async (episodeId, value) => {
    const tx = db.transaction(['episodes', 'series'], 'readwrite');
    const episode = await tx.objectStore('episodes').get(episodeId);
    if (episode) {
      await tx.objectStore('episodes').put({ ...episode, progress: value });
      const series = await tx.objectStore('series').get(episode.seriesId);
      if (series) await tx.objectStore('series').put({ ...series, lastWatchedEpisodeId: episodeId, lastWatchedAt: value.updatedAt });
    }
    await tx.done;
  });

  const requireSeries = async (seriesId: string): Promise<StoredSeries> => {
    const series = await db.get('series', seriesId);
    if (!series) throw new KotoriError('not-found', `series not found: ${seriesId}`);
    return series;
  };
  const requireEpisode = async (episodeId: string): Promise<StoredEpisode> => {
    const episode = await db.get('episodes', episodeId);
    if (!episode) throw new KotoriError('not-found', `episode not found: ${episodeId}`);
    return episode;
  };
  const requireTrack = async (trackId: string): Promise<StoredTrack> => {
    const track = await db.get('tracks', trackId);
    if (!track) throw new KotoriError('not-found', `subtitle track not found: ${trackId}`);
    return track;
  };

  const getExcludedEpisodePaths = async (): Promise<Set<string>> => {
    const raw = await db.get('settings', EXCLUDED_EPISODE_PATHS_KEY);
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.filter((x): x is string => typeof x === 'string' && x.length > 0));
  };

  const saveExcludedEpisodePaths = async (paths: ReadonlySet<string>): Promise<void> => {
    await db.put('settings', [...paths], EXCLUDED_EPISODE_PATHS_KEY);
  };

  const excludeEpisodePath = async (filePath: string): Promise<void> => {
    const cur = await getExcludedEpisodePaths();
    if (!cur.has(filePath)) {
      cur.add(filePath);
      await saveExcludedEpisodePaths(cur);
    }
  };

  const unexcludeEpisodePath = async (rootOrFilePath: string): Promise<void> => {
    const cur = await getExcludedEpisodePaths();
    let changed = false;
    for (const p of [...cur]) {
      if (isWithin(p, rootOrFilePath)) {
        cur.delete(p);
        changed = true;
      }
    }
    if (changed) await saveExcludedEpisodePaths(cur);
  };

  const safeRemoveFile = async (filePath: string): Promise<void> => {
    const st = await deps.fs.stat(filePath).catch(() => undefined);
    if (!st || st.kind !== 'file') return;
    await deps.fs.remove(filePath);
  };

  /** Drop stale excluded episode paths whose parent dir exists on disk while the file itself is gone. */
  const pruneStaleExcludedEpisodes = async (scopeDir?: string): Promise<void> => {
    const cur = await getExcludedEpisodePaths();
    if (cur.size === 0) return;
    let changed = false;
    for (const p of [...cur]) {
      if (scopeDir !== undefined && !isWithin(p, scopeDir)) continue;
      const parentExists = (await deps.fs.stat(dirname(p)).catch(() => undefined)) !== undefined;
      if (!parentExists) continue;
      const fileExists = (await deps.fs.stat(p).catch(() => undefined)) !== undefined;
      if (!fileExists) {
        cur.delete(p);
        changed = true;
      }
    }
    if (changed) await saveExcludedEpisodePaths(cur);
  };

  let opChain: Promise<void> = Promise.resolve();
  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = opChain.then(fn, fn);
    opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const tracksOf = async (episodeId: string): Promise<StoredTrack[]> => {
    const tracks = await db.getAllFromIndex('tracks', 'byEpisode', episodeId);
    return tracks.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || compareNatural(a.label, b.label));
  };

  const hydrate = async (stored: StoredEpisode): Promise<AnimeEpisode> => {
    const pending = progress.peek(stored.id);
    const p = pending ?? stored.progress;
    return {
      ...stored,
      ...(p === undefined ? {} : { progress: p }),
      subtitleTracks: await tracksOf(stored.id),
      mediaUrl: deps.convertFileSrc(stored.filePath),
    };
  };

  /** List videos + subtitles of a directory (up to 4 nested folder levels) or a single video. */
  const scanMedia = async (path: string): Promise<MediaScan> => {
    const entry = await deps.fs.stat(path);
    if (!entry) throw new KotoriError('not-found', `path not found: ${path}`);
    if (entry.kind === 'file') {
      if (!isVideo(entry.name)) throw new KotoriError('invalid-argument', `not a video file: ${entry.name}`);
      const root = dirname(path);
      const siblings = await deps.fs.readdir(root).catch(() => [] as readonly FsEntry[]);
      return { root, videos: [{ ...entry, path }], subs: siblings.filter((s) => s.kind === 'file' && isSubtitle(s.name)) };
    }
    const videos: FsEntry[] = [];
    const subs: FsEntry[] = [];
    const walkDir = async (dirPath: string, depth: number): Promise<void> => {
      const children = await deps.fs.readdir(dirPath).catch(() => [] as readonly FsEntry[]);
      for (const child of children) {
        if (child.name.startsWith('.') || child.name.startsWith('@')) continue;
        if (child.kind === 'file') {
          if (isVideo(child.name)) videos.push(child);
          else if (isSubtitle(child.name)) subs.push(child);
        } else if (depth > 0) {
          await walkDir(child.path, depth - 1);
        }
      }
    };
    await walkDir(path, 4);
    return { root: path, videos, subs };
  };

  /** Scan `sourcePath` and reconcile series/episodes/external tracks in one transaction. */
  const scanSeries = async (
    sourcePath: string,
    titleOverride: string | undefined,
    existing: StoredSeries | undefined,
    anilistId?: number,
    coverUrl?: string,
  ): Promise<AnimeSeries> => {
    const rawScan = await scanMedia(sourcePath);
    // Run sidecar matching across ALL videos on disk BEFORE dropping excluded videos so excluded episodes' subtitles never reattach to siblings.
    const sidecars = matchSidecars(rawScan.videos, rawScan.subs);
    const excluded = await getExcludedEpisodePaths();
    const scan: MediaScan =
      excluded.size === 0
        ? rawScan
        : { ...rawScan, videos: rawScan.videos.filter((v) => !excluded.has(v.path)) };
    if (scan.videos.length === 0) {
      if (existing !== undefined) {
        const oldEpisodes = await db.getAllFromIndex('episodes', 'bySeries', existing.id);
        const oldTracks = (await Promise.all(oldEpisodes.map((e) => db.getAllFromIndex('tracks', 'byEpisode', e.id)))).flat();
        const { lastWatchedEpisodeId: _lwId, lastWatchedAt: _lwAt, ...restSeries } = existing;
        const updatedSeries: StoredSeries = { ...restSeries, episodeCount: 0 };
        const tx = db.transaction(['series', 'episodes', 'tracks'], 'readwrite');
        await Promise.all([
          tx.objectStore('series').put(updatedSeries),
          ...oldEpisodes.map((e) => tx.objectStore('episodes').delete(e.id)),
          ...oldTracks.map((t) => tx.objectStore('tracks').delete(t.id)),
        ]);
        await tx.done;
        for (const t of oldTracks) cueCache.delete(t.id);
        for (const e of oldEpisodes) await deps.fs.remove(joinPath(dirs.subtitles, e.id)).catch(() => undefined);
        ctx.emit({ type: 'library-changed', scope: 'anime' });
        return updatedSeries;
      }
      throw new KotoriError('invalid-argument', `no video files found in ${sourcePath}`);
    }
    const seriesId = existing?.id ?? stableId('ser', sourcePath);
    const now = deps.now();
    const preferred = ctx.settings.current().anime.preferredSubtitleLanguages;
    const oldEpisodes = await db.getAllFromIndex('episodes', 'bySeries', seriesId);
    const oldById = new Map(oldEpisodes.map((e) => [e.id, e]));
    const oldTracks = (await Promise.all(oldEpisodes.map((e) => db.getAllFromIndex('tracks', 'byEpisode', e.id)))).flat();
    const oldTrackById = new Map(oldTracks.map((t) => [t.id, t]));

    const episodes: StoredEpisode[] = [];
    const tracks: StoredTrack[] = [];
    for (const video of scan.videos) {
      const id = stableId('ep', video.path);
      const prev = oldById.get(id);
      const parsedName = parseEpisodeName(video.name);
      const epTitle =
        parsedName.episode !== undefined
          ? `第${parsedName.episode}話`
          : parsedName.title !== ''
            ? parsedName.title
            : stem(video.name);
      const episode: StoredEpisode = {
        id,
        seriesId,
        title: epTitle,
        fileName: video.name,
        filePath: video.path,
        container: VIDEO_EXT[extname(video.name)] ?? 'other',
        sizeBytes: video.sizeBytes,
        parsedName,
        ...(prev?.durationMs === undefined ? {} : { durationMs: prev.durationMs }),
        ...(prev?.progress === undefined ? {} : { progress: prev.progress }),
      };
      episodes.push(episode);
      const episodeTracks: StoredTrack[] = oldTracks.filter((t) => t.episodeId === id && t.origin !== 'external');
      const addedExternalIds = new Set<string>();
      for (const sub of sidecars.get(video.path) ?? []) {
        const trackId = stableId('trk', sub.path);
        const prevTrack = oldTrackById.get(trackId);
        if (!prevTrack) addedExternalIds.add(trackId);
        const language = detectSubtitleLanguageFromName(sub.name);
        const rawSuffix = stem(sub.name).startsWith(stem(video.name))
          ? stem(sub.name).slice(stem(video.name).length).replace(/^[.\s_-]+/, '')
          : '';
        const extUpper = extname(sub.name).toUpperCase();
        const langUpper = language ? language.toUpperCase() : 'External';
        const cleanLabel =
          rawSuffix === '' || rawSuffix.toLowerCase() === (language ?? '').toLowerCase()
            ? `${langUpper} (${extUpper})`
            : `${rawSuffix} · ${extUpper}`;
        episodeTracks.push({
          id: trackId,
          episodeId: id,
          origin: 'external',
          format: SUBTITLE_EXT[extname(sub.name)] ?? 'srt',
          label: cleanLabel,
          ...(language === undefined ? {} : { language }),
          filePath: sub.path,
          isDefault: prevTrack?.isDefault ?? false,
          ...(prevTrack?.cueCount === undefined ? {} : { cueCount: prevTrack.cueCount }),
          delayMs: prevTrack?.delayMs ?? 0,
        });
      }
      const currentDefault = episodeTracks.find((t) => t.isDefault);
      let nextDefaultId: string | undefined;
      if (!currentDefault) {
        nextDefaultId = pickDefault(episodeTracks, preferred);
      } else if (currentDefault.language === undefined) {
        const best = [...episodeTracks].sort((a, b) => trackRank(a, preferred) - trackRank(b, preferred))[0];
        if (best && best.id !== currentDefault.id && trackRank(best, preferred) < trackRank(currentDefault, preferred)) {
          nextDefaultId = best.id;
        }
      } else if (addedExternalIds.size > 0 && currentDefault.origin === 'external' && currentDefault.format === 'srt') {
        const addedVtt = episodeTracks
          .filter(
            (t) =>
              addedExternalIds.has(t.id) &&
              t.origin === 'external' &&
              t.format === 'vtt' &&
              t.language === currentDefault.language,
          )
          .sort((a, b) => trackRank(a, preferred) - trackRank(b, preferred))[0];
        if (addedVtt && addedVtt.id !== currentDefault.id && trackRank(addedVtt, preferred) < trackRank(currentDefault, preferred)) {
          nextDefaultId = addedVtt.id;
        }
      }
      if (nextDefaultId !== undefined) {
        for (let i = 0; i < episodeTracks.length; i++) {
          const t = episodeTracks[i];
          if (t) episodeTracks[i] = { ...t, isDefault: t.id === nextDefaultId };
        }
      }
      tracks.push(...episodeTracks);
    }
    episodes.sort(sortEpisodes);

    const titles = new Map<string, number>();
    for (const e of episodes) {
      const t = e.parsedName.title;
      if (t !== '' && !/^\d{4}$/.test(t)) titles.set(t, (titles.get(t) ?? 0) + 1);
    }
    const commonTitle = [...titles.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const resolvedAnilistId = anilistId ?? existing?.anilistId;
    const resolvedCoverUrl = coverUrl ?? existing?.coverUrl;
    const fallbackRootName = basename(scan.root);
    const cleanedFallbackTitle = parseEpisodeName(fallbackRootName).title || fallbackRootName;
    const series: StoredSeries = {
      ...(existing ?? {}),
      id: seriesId,
      title: titleOverride ?? existing?.title ?? commonTitle ?? cleanedFallbackTitle,
      sourcePath,
      episodeCount: episodes.length,
      addedAt: existing?.addedAt ?? now,
      ...(resolvedAnilistId !== undefined ? { anilistId: resolvedAnilistId } : {}),
      ...(resolvedCoverUrl !== undefined ? { coverUrl: resolvedCoverUrl } : {}),
    };

    const keepEpisode = new Set(episodes.map((e) => e.id));
    const keepTrack = new Set(tracks.map((t) => t.id));
    const tx = db.transaction(['series', 'episodes', 'tracks'], 'readwrite');
    await Promise.all([
      tx.objectStore('series').put(series),
      ...episodes.map((e) => tx.objectStore('episodes').put(e)),
      ...tracks.map((t) => tx.objectStore('tracks').put(t)),
      ...oldEpisodes.filter((e) => !keepEpisode.has(e.id)).map((e) => tx.objectStore('episodes').delete(e.id)),
      ...oldTracks.filter((t) => !keepTrack.has(t.id)).map((t) => tx.objectStore('tracks').delete(t.id)),
    ]);
    await tx.done;
    ctx.emit({ type: 'library-changed', scope: 'anime' });
    return series;
  };

  const syncExistingSeries = async (targetSeriesId?: string): Promise<void> => {
    const targets =
      targetSeriesId !== undefined
        ? [await db.get('series', targetSeriesId)].filter((s): s is StoredSeries => s !== undefined)
        : await db.getAll('series');
    for (const series of targets) {
      const rootStat = await deps.fs.stat(series.sourcePath).catch(() => undefined);
      if (!rootStat) continue;
      await pruneStaleExcludedEpisodes(series.sourcePath);
      const rawScan = await scanMedia(series.sourcePath).catch(() => undefined);
      if (!rawScan) continue;
      // Match sidecars across all on-disk videos BEFORE filtering excluded episodes.
      const sidecars = matchSidecars(rawScan.videos, rawScan.subs);
      const excluded = await getExcludedEpisodePaths();
      const scan: MediaScan =
        excluded.size === 0
          ? rawScan
          : { ...rawScan, videos: rawScan.videos.filter((v) => !excluded.has(v.path)) };
      const oldEpisodes = (await db.getAllFromIndex('episodes', 'bySeries', series.id)).sort(sortEpisodes);
      const oldTracks = (
        await Promise.all(oldEpisodes.map((e) => db.getAllFromIndex('tracks', 'byEpisode', e.id)))
      ).flat();
      const scannedVideos = [...scan.videos].sort((a, b) => {
        const ea = parseEpisodeName(a.name).episode ?? Number.MAX_SAFE_INTEGER;
        const eb = parseEpisodeName(b.name).episode ?? Number.MAX_SAFE_INTEGER;
        return ea - eb || compareNatural(a.name, b.name);
      });
      const changed =
        scannedVideos.length !== oldEpisodes.length ||
        scannedVideos.some((v, i) => {
          const cur = oldEpisodes[i];
          if (!cur) return true;
          if (v.path !== cur.filePath || v.sizeBytes !== cur.sizeBytes) return true;
          const scPaths = (sidecars.get(v.path) ?? []).map((s) => s.path).sort();
          const curPaths = oldTracks
            .filter((t) => t.episodeId === cur.id && t.origin === 'external' && t.filePath !== undefined)
            .map((t) => t.filePath!)
            .sort();
          return scPaths.length !== curPaths.length || scPaths.some((p, k) => p !== curPaths[k]);
        });
      if (!changed) continue;
      await progress.flushAll();
      const freshSeries = (await db.get('series', series.id)) ?? series;
      if (scannedVideos.length === 0) {
        const { lastWatchedEpisodeId: _lwId, lastWatchedAt: _lwAt, ...restSeries } = freshSeries;
        const tx = db.transaction(['series', 'episodes', 'tracks'], 'readwrite');
        await Promise.all([
          tx.objectStore('series').put({ ...restSeries, episodeCount: 0 }),
          ...oldEpisodes.map((e) => tx.objectStore('episodes').delete(e.id)),
          ...oldTracks.map((t) => tx.objectStore('tracks').delete(t.id)),
        ]);
        await tx.done;
        for (const t of oldTracks) cueCache.delete(t.id);
        for (const e of oldEpisodes) await deps.fs.remove(joinPath(dirs.subtitles, e.id)).catch(() => undefined);
        ctx.emit({ type: 'library-changed', scope: 'anime' });
      } else {
        await scanSeries(freshSeries.sourcePath, freshSeries.title, freshSeries);
      }
    }
  };

  const addTrackFromFile = async (episodeId: string, options: AddTrackFileOptions): Promise<SubtitleTrack> => {
    await requireEpisode(episodeId);
    const bytes = await deps.fs.readFile(options.path);
    return addTrackBytes(episodeId, bytes, options.fileName, options.origin, options.language, options.copy ? undefined : options.path);
  };

  /** Validate + (optionally) store bytes under `subtitles/{episodeId}/`, then register the track. */
  const addTrackBytes = async (
    episodeId: string,
    bytes: Uint8Array,
    rawFileName: string,
    origin: SubtitleTrackOrigin,
    language: LanguageTag | undefined,
    existingPath: string | undefined,
  ): Promise<SubtitleTrack> => {
    const fileName = safeFileName(rawFileName);
    let parsed: ParsedSubtitleTrack;
    try {
      parsed = parseSubtitle({ bytes, fileName });
    } catch (error) {
      throw new KotoriError('parse', `cannot parse subtitle ${fileName}: ${KotoriError.wrap(error).message}`, { cause: error });
    }
    if (parsed.cues.length === 0) throw new KotoriError('parse', `no subtitle cues found in ${fileName}`, { details: { warnings: parsed.warnings } });
    let filePath = existingPath;
    if (filePath === undefined) {
      const dir = joinPath(dirs.subtitles, episodeId);
      filePath = joinPath(dir, fileName);
      if (await deps.fs.stat(filePath)) filePath = joinPath(dir, `${deps.now().toString(36)}-${fileName}`);
      await deps.fs.writeFile(filePath, bytes);
    }
    const siblings = await db.getAllFromIndex('tracks', 'byEpisode', episodeId);
    const lang = language ?? detectSubtitleLanguageFromName(fileName);
    const track: StoredTrack = {
      id: uniqueId('trk', deps.now()),
      episodeId,
      origin,
      format: parsed.info.format,
      label: fileName,
      ...(lang === undefined ? {} : { language: lang }),
      filePath,
      isDefault: !siblings.some((t) => t.isDefault),
      cueCount: parsed.cues.length,
      delayMs: 0,
    };
    await db.put('tracks', track);
    ctx.emit({ type: 'library-changed', scope: 'anime' });
    return track;
  };

  return {
    async listSeries() {
      await runSerialized(() => syncExistingSeries()).catch(() => undefined);
      const all = await db.getAll('series');
      return all.sort((a, b) => (b.lastWatchedAt ?? b.addedAt) - (a.lastWatchedAt ?? a.addedAt) || compareNatural(a.title, b.title));
    },
    async getSeries(seriesId) {
      await requireSeries(seriesId);
      await runSerialized(() => syncExistingSeries(seriesId)).catch(() => undefined);
      return requireSeries(seriesId);
    },
    async listEpisodes(seriesId) {
      await requireSeries(seriesId);
      await runSerialized(() => syncExistingSeries(seriesId)).catch(() => undefined);
      const episodes = await db.getAllFromIndex('episodes', 'bySeries', seriesId);
      return Promise.all(episodes.sort(sortEpisodes).map(hydrate));
    },
    async getEpisode(episodeId) {
      return hydrate(await requireEpisode(episodeId));
    },
    async importSeries(request) {
      if (request.path === '') throw new KotoriError('invalid-argument', 'path is required');
      return runSerialized(async () => {
        await unexcludeEpisodePath(request.path);
        const existing = await db.get('series', stableId('ser', request.path));
        return scanSeries(request.path, request.titleOverride, existing, request.anilistId, request.coverUrl);
      });
    },
    async updateSeries(seriesId, patch) {
      const cur = await requireSeries(seriesId);
      const nextTitle = patch.title !== undefined && patch.title.trim() !== '' ? patch.title.trim() : cur.title;
      const nextAnilistId = patch.anilistId === null ? undefined : (patch.anilistId ?? cur.anilistId);
      const nextCoverUrl =
        patch.coverUrl === null || (typeof patch.coverUrl === 'string' && patch.coverUrl.trim() === '')
          ? undefined
          : typeof patch.coverUrl === 'string'
            ? patch.coverUrl.trim()
            : cur.coverUrl;
      const { anilistId: _a, coverUrl: _c, ...rest } = cur;
      const updated: StoredSeries = {
        ...rest,
        title: nextTitle,
        ...(nextAnilistId !== undefined ? { anilistId: nextAnilistId } : {}),
        ...(nextCoverUrl !== undefined ? { coverUrl: nextCoverUrl } : {}),
      };
      await db.put('series', updated);
      ctx.emit({ type: 'library-changed', scope: 'anime' });
      return updated;
    },
    async removeSeries(seriesId, deleteFiles = false) {
      return runSerialized(async () => {
        await requireSeries(seriesId);
        const episodes = await db.getAllFromIndex('episodes', 'bySeries', seriesId);
        const tracks = (await Promise.all(episodes.map((e) => db.getAllFromIndex('tracks', 'byEpisode', e.id)))).flat();
        const tx = db.transaction(['series', 'episodes', 'tracks'], 'readwrite');
        await Promise.all([
          tx.objectStore('series').delete(seriesId),
          ...episodes.map((e) => tx.objectStore('episodes').delete(e.id)),
          ...tracks.map((t) => tx.objectStore('tracks').delete(t.id)),
        ]);
        await tx.done;
        for (const t of tracks) cueCache.delete(t.id);
        for (const e of episodes) {
          await deps.fs.remove(joinPath(dirs.subtitles, e.id));
          if (deleteFiles) await deps.fs.remove(e.filePath);
        }
        if (deleteFiles) for (const t of tracks) if (t.origin === 'external' && t.filePath !== undefined) await deps.fs.remove(t.filePath);
        ctx.emit({ type: 'library-changed', scope: 'anime' });
      });
    },
    async removeEpisode(episodeId, deleteFiles = false) {
      return runSerialized(async () => {
        const episode = await requireEpisode(episodeId);
        await progress.flushKey(episodeId);
        const tracks = await db.getAllFromIndex('tracks', 'byEpisode', episodeId);
        const series = await db.get('series', episode.seriesId);
        const siblingEpisodes = await db.getAllFromIndex('episodes', 'bySeries', episode.seriesId);
        const remainingSeriesEpisodes = siblingEpisodes.filter((e) => e.id !== episodeId);
        const videoDir = dirname(episode.filePath);
        const targetStem = stem(episode.fileName);
        const targetEpNum = parseEpisodeName(episode.fileName).episode;

        // Collect all other sibling videos in `videoDir` (both on disk, including excluded files, and in DB)
        // and discover stem-matching sibling sidecar subtitles BEFORE deleting the video file.
        const otherVideoNames = new Set<string>();
        const siblingSidecarsToDelete: string[] = [];
        if (deleteFiles) {
          const dirEntries = await deps.fs.readdir(videoDir).catch(() => [] as readonly FsEntry[]);
          for (const entry of dirEntries) {
            if (entry.kind === 'file' && isVideo(entry.name) && entry.path !== episode.filePath) {
              otherVideoNames.add(entry.name);
            }
          }
          for (const sib of remainingSeriesEpisodes) {
            if (dirname(sib.filePath) === videoDir && sib.filePath !== episode.filePath) {
              otherVideoNames.add(sib.fileName);
            }
          }
          for (const entry of dirEntries) {
            if (entry.kind !== 'file' || !isSubtitle(entry.name)) continue;
            const subStem = stem(entry.name);
            if (!stemMatches(subStem, targetStem)) continue;
            const claimedByOther = [...otherVideoNames].some((otherName) => {
              const otherStem = stem(otherName);
              return stemMatches(subStem, otherStem) && otherStem.length >= targetStem.length;
            });
            if (claimedByOther) continue;
            siblingSidecarsToDelete.push(entry.path);
          }
        }

        const isSafeExternalSidecarForEpisode = (subPath: string, fromDbTrack: boolean): boolean => {
          if (dirname(subPath) !== videoDir) return false;
          const subName = basename(subPath);
          const subStem = stem(subName);
          if (stemMatches(subStem, targetStem)) {
            const claimedByOther = [...otherVideoNames].some((otherName) => {
              const otherStem = stem(otherName);
              return stemMatches(subStem, otherStem) && otherStem.length >= targetStem.length;
            });
            return !claimedByOther;
          }
          if (fromDbTrack && targetEpNum !== undefined) {
            const subEpNum = parseEpisodeName(subName).episode;
            if (subEpNum === targetEpNum) {
              const claimedByOther = [...otherVideoNames].some(
                (otherName) => stemMatches(subStem, stem(otherName)) || parseEpisodeName(otherName).episode === subEpNum,
              );
              return !claimedByOther;
            }
          }
          return false;
        };

        if (!deleteFiles) {
          await excludeEpisodePath(episode.filePath);
        }

        const tx = db.transaction(['series', 'episodes', 'tracks'], 'readwrite');
        const ops: Promise<unknown>[] = [
          tx.objectStore('episodes').delete(episodeId),
          ...tracks.map((t) => tx.objectStore('tracks').delete(t.id)),
        ];
        if (series) {
          const { lastWatchedEpisodeId: _lwId, lastWatchedAt: _lwAt, ...restSeries } = series;
          let nextSeries: StoredSeries;
          if (series.lastWatchedEpisodeId === episodeId) {
            const latestWatched = remainingSeriesEpisodes
              .filter((e) => e.progress !== undefined)
              .sort((a, b) => (b.progress?.updatedAt ?? 0) - (a.progress?.updatedAt ?? 0))[0];
            nextSeries = {
              ...restSeries,
              episodeCount: remainingSeriesEpisodes.length,
              ...(latestWatched?.progress
                ? { lastWatchedEpisodeId: latestWatched.id, lastWatchedAt: latestWatched.progress.updatedAt }
                : {}),
            };
          } else {
            nextSeries = { ...series, episodeCount: remainingSeriesEpisodes.length };
          }
          ops.push(tx.objectStore('series').put(nextSeries));
        }
        await Promise.all(ops);
        await tx.done;

        for (const t of tracks) cueCache.delete(t.id);

        const deleteErrors: unknown[] = [];
        const attemptDelete = async (targetPath: string): Promise<void> => {
          try {
            await safeRemoveFile(targetPath);
          } catch (err) {
            deleteErrors.push(err);
          }
        };

        try {
          const remainingAllTracks = await db.getAll('tracks');
          const referencedTrackPaths = new Set(
            remainingAllTracks.map((t) => t.filePath).filter((p): p is string => p !== undefined),
          );
          const remainingAllEpisodes = await db.getAll('episodes');
          const referencedEpisodePaths = new Set(remainingAllEpisodes.map((e) => e.filePath));

          const managedDir = joinPath(dirs.subtitles, episodeId);
          const managedReferencedElsewhere = [...referencedTrackPaths].some((p) => isWithin(p, managedDir));
          if (!managedReferencedElsewhere) {
            await deps.fs.remove(managedDir).catch((err: unknown) => {
              deleteErrors.push(err);
            });
          } else {
            for (const t of tracks) {
              if (t.filePath !== undefined && isWithin(t.filePath, managedDir) && !referencedTrackPaths.has(t.filePath)) {
                await attemptDelete(t.filePath);
              }
            }
          }

          if (deleteFiles) {
            if (!referencedEpisodePaths.has(episode.filePath)) {
              await attemptDelete(episode.filePath);
            }
            const subCandidates = new Set<string>();
            for (const t of tracks) {
              if (t.filePath === undefined) continue;
              if (isWithin(t.filePath, dirs.subtitles) || isSafeExternalSidecarForEpisode(t.filePath, true)) {
                subCandidates.add(t.filePath);
              }
            }
            for (const p of siblingSidecarsToDelete) {
              if (isSafeExternalSidecarForEpisode(p, false)) {
                subCandidates.add(p);
              }
            }
            for (const subPath of subCandidates) {
              if (referencedTrackPaths.has(subPath)) continue;
              await attemptDelete(subPath);
            }

            // If the video file still exists on disk (e.g. permission error), exclude it so scans never resurrect it with wiped progress.
            const videoStillExists = (await deps.fs.stat(episode.filePath).catch(() => undefined)) !== undefined;
            if (videoStillExists) {
              await excludeEpisodePath(episode.filePath);
            }
          }
        } finally {
          ctx.emit({ type: 'library-changed', scope: 'anime' });
        }

        if (deleteErrors.length > 0) {
          throw KotoriError.wrap(deleteErrors[0], 'io');
        }
      });
    },
    async rescanSeries(seriesId) {
      return runSerialized(async () => {
        const series = await requireSeries(seriesId);
        return scanSeries(series.sourcePath, undefined, series);
      });
    },
    async getCues(trackId) {
      const track = await requireTrack(trackId);
      if (track.filePath === undefined) throw new KotoriError('unsupported', 'embedded subtitle tracks are not available on Android');
      const st = await deps.fs.stat(track.filePath);
      if (!st) throw new KotoriError('not-found', `subtitle file missing: ${track.filePath}`);
      const stamp = `${st.mtimeMs}:${st.sizeBytes}`;
      let cached = cueCache.get(trackId);
      if (cached?.stamp === stamp) {
        cueCache.delete(trackId); // LRU touch
        cueCache.set(trackId, cached);
      } else {
        const parsed = parseSubtitle({ bytes: await deps.fs.readFile(track.filePath), fileName: basename(track.filePath) });
        cached = { stamp, parsed };
        cueCache.delete(trackId);
        cueCache.set(trackId, cached);
        while (cueCache.size > CUE_CACHE_SIZE) {
          const oldest = cueCache.keys().next().value;
          if (oldest === undefined) break;
          cueCache.delete(oldest);
        }
        if (track.cueCount !== parsed.cues.length) await db.put('tracks', { ...track, cueCount: parsed.cues.length });
      }
      const { parsed } = cached;
      const info = parsed.info.language === undefined && track.language !== undefined ? { ...parsed.info, language: track.language } : parsed.info;
      return { info, cues: applyDelay(parsed.cues, track.delayMs), warnings: parsed.warnings };
    },
    async addSubtitleTrack(episodeId, input) {
      await requireEpisode(episodeId);
      let bytes: Uint8Array;
      if (input.content !== undefined) bytes = new TextEncoder().encode(input.content);
      else if (input.path !== undefined) bytes = await deps.fs.readFile(input.path);
      else throw new KotoriError('invalid-argument', 'either path or content is required');
      return addTrackBytes(episodeId, bytes, input.fileName, 'imported', input.language, undefined);
    },
    extractEmbeddedTrack() {
      return Promise.reject(new KotoriError('unsupported', 'embedded subtitle extraction requires ffmpeg (desktop only)'));
    },
    async removeSubtitleTrack(trackId) {
      const track = await requireTrack(trackId);
      await db.delete('tracks', trackId);
      cueCache.delete(trackId);
      if (track.filePath !== undefined && isWithin(track.filePath, dirs.subtitles)) await deps.fs.remove(track.filePath);
      if (track.isDefault) {
        const rest = await db.getAllFromIndex('tracks', 'byEpisode', track.episodeId);
        const next = pickDefault(rest, ctx.settings.current().anime.preferredSubtitleLanguages);
        const nextTrack = rest.find((t) => t.id === next);
        if (nextTrack) await db.put('tracks', { ...nextTrack, isDefault: true });
      }
      ctx.emit({ type: 'library-changed', scope: 'anime' });
    },
    async setTrackDelay(trackId, delayMs) {
      if (!Number.isFinite(delayMs)) throw new KotoriError('invalid-argument', 'delayMs must be a finite number');
      const track = await requireTrack(trackId);
      const next: StoredTrack = { ...track, delayMs: Math.round(delayMs) };
      await db.put('tracks', next);
      return next;
    },
    async setDefaultTrack(episodeId, trackId) {
      const tracks = await db.getAllFromIndex('tracks', 'byEpisode', episodeId);
      if (!tracks.some((t) => t.id === trackId)) throw new KotoriError('not-found', `track ${trackId} not on episode ${episodeId}`);
      const tx = db.transaction('tracks', 'readwrite');
      await Promise.all(tracks.map((t) => tx.store.put({ ...t, isDefault: t.id === trackId })));
      await tx.done;
    },
    saveProgress(episodeId, value) {
      return progress.schedule(episodeId, value);
    },
    async autoFetchJimaku(seriesId, options) {
      const existing = autoFetchInFlight.get(seriesId);
      if (existing) return existing;
      const run = (async (): Promise<readonly DownloadTask[]> => {
        const series = await requireSeries(seriesId);
        const anilistId = options?.anilistId ?? series.anilistId;
        let entry: JimakuEntry | undefined;
        const entryId = options?.entryId ?? series.jimakuEntryId;
        if (entryId === undefined) {
          const queryCandidates = [series.title, ...(options?.aliases ?? [])]
            .map((s) => s.trim())
            .filter((s, i, a) => s.length > 0 && a.indexOf(s) === i);
          const found = await subtitleClient.searchEntries({
            query: queryCandidates.join('|'),
            ...(anilistId !== undefined ? { anilistId } : {}),
          });
          entry = found[0];
        } else {
          entry = { id: entryId, name: series.title, flags: { anime: true, unverified: false, external: false, movie: false, adult: false } };
        }
        if (entry === undefined) throw new KotoriError('not-found', `no Jimaku entry for "${series.title}"`);
        const files = await subtitleClient.listFiles(entry.id);
        const episodes = await Promise.all((await db.getAllFromIndex('episodes', 'bySeries', seriesId)).map(hydrate));
        const matches = matchJimakuFilesToEpisodes(files, episodes);
        const existingTasks = hooks.listDownloads ? await hooks.listDownloads() : [];
        const activeJimaku = existingTasks.filter((t) => t.source.kind === 'jimaku' && isInFlightDownloadStatus(t.status));
        const hasActiveForEpisode = (episodeId: string, fileUrl: string): boolean =>
          activeJimaku.some(
            (t) => t.source.kind === 'jimaku' && t.source.episodeId === episodeId && t.source.file.url === fileUrl,
          );
        const hasActivePack = (fileUrl: string): boolean =>
          activeJimaku.some(
            (t) =>
              t.source.kind === 'jimaku' &&
              t.source.seriesId === seriesId &&
              t.source.episodeId === undefined &&
              t.source.file.url === fileUrl,
          );
        const tasks: DownloadTask[] = [];
        for (const episode of episodes) {
          const file = matches.get(episode.id);
          if (!file) continue;
          if (episode.subtitleTracks.some((t) => t.origin === 'jimaku' && t.label === safeFileName(file.name))) continue;
          if (hasActiveForEpisode(episode.id, file.url)) continue;
          tasks.push(
            await hooks.startDownload({
              source: { kind: 'jimaku', entry, file, episodeId: episode.id, seriesId },
              title: file.name,
              autoImport: true,
            }),
          );
        }
        const needsSubs = episodes.some((episode) => !episode.subtitleTracks.some((t) => t.origin === 'jimaku'));
        if (tasks.length === 0 && matches.size === 0 && needsSubs) {
          const pack = files.find((f) => f.archiveFormat === 'zip');
          if (pack && !hasActivePack(pack.url)) {
            tasks.push(
              await hooks.startDownload({
                source: { kind: 'jimaku', entry, file: pack, seriesId },
                title: pack.name,
                autoImport: true,
              }),
            );
          }
        }
        if (series.jimakuEntryId !== entry.id || (anilistId !== undefined && series.anilistId !== anilistId)) {
          await db.put('series', { ...series, jimakuEntryId: entry.id, ...(anilistId !== undefined ? { anilistId } : {}) });
        }
        return tasks;
      })();
      autoFetchInFlight.set(seriesId, run);
      try {
        return await run;
      } finally {
        if (autoFetchInFlight.get(seriesId) === run) autoFetchInFlight.delete(seriesId);
      }
    },
    addTrackFromFile,
    flush: () => progress.flushAll(),
  };
}
