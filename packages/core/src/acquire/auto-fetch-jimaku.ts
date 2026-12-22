/**
 * Cross-host `autoFetchJimaku` orchestration shared between `@kotori/host-node`
 * and `@kotori/host-android`.
 *
 * Encapsulates per-series single-flight coalescing, query-candidate
 * deduplication, episode ⇄ file matching, in-flight download deduplication,
 * `.zip` season-pack fallback, and resolved `jimakuEntryId` / `anilistId`
 * persistence hooks.
 */
import type {
  AnimeEpisode,
  AnimeSeries,
  DownloadRequest,
  DownloadTask,
  Id,
  JimakuEntry,
  JimakuFile,
} from '../types';
import { KotoriError } from '../util/errors';
import { isInFlightDownloadStatus } from './dedup';
import { matchJimakuFilesToEpisodes, type JimakuClient } from './jimaku';

export interface AutoFetchJimakuOptions {
  readonly entryId?: number;
  readonly aliases?: readonly string[];
  readonly anilistId?: number;
}

export type AutoFetchSeriesLike = Pick<AnimeSeries, 'id' | 'title' | 'jimakuEntryId' | 'anilistId'>;
export type AutoFetchEpisodeLike = Pick<AnimeEpisode, 'id' | 'parsedName' | 'subtitleTracks'>;

export interface AutoFetchSeriesMetaUpdate<TSeries extends AutoFetchSeriesLike = AutoFetchSeriesLike> {
  readonly series: TSeries;
  readonly entryId: number;
  readonly anilistId?: number;
}

export interface AutoFetchJimakuAdapter<
  TSeries extends AutoFetchSeriesLike = AnimeSeries,
  TEpisode extends AutoFetchEpisodeLike = AnimeEpisode,
> {
  readonly client: Pick<JimakuClient, 'searchEntries' | 'listFiles'>;
  readonly getSeries: (seriesId: Id) => TSeries | Promise<TSeries>;
  readonly listEpisodes: (seriesId: Id) => readonly TEpisode[] | Promise<readonly TEpisode[]>;
  readonly listDownloads: () => readonly DownloadTask[] | Promise<readonly DownloadTask[]>;
  readonly startDownload: (request: DownloadRequest) => Promise<DownloadTask>;
  /** Host-specific download task display title (e.g. `file.name` vs `${series.title} · ${file.name}`). */
  readonly formatTitle: (series: TSeries, file: JimakuFile) => string;
  /** Persist resolved `jimakuEntryId` (and `anilistId` when known) onto the host series store. */
  readonly persistSeriesMeta?: (update: AutoFetchSeriesMetaUpdate<TSeries>) => void | Promise<void>;
  /**
   * When to invoke `persistSeriesMeta`:
   * - `'before-list'` (default, Node): right after resolving the Jimaku entry, before `listFiles`.
   * - `'after-queue'` (Android): after matching episodes and queueing downloads.
   */
  readonly persistSeriesMetaTiming?: 'before-list' | 'after-queue';
}

export type AutoFetchJimakuCoordinator = (
  seriesId: Id,
  options?: AutoFetchJimakuOptions,
) => Promise<readonly DownloadTask[]>;

/** Trim, filter empties, and deduplicate search query candidates while preserving order. */
export function buildJimakuQueryCandidates(title: string, aliases?: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [title, ...(aliases ?? [])]) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Create a per-series single-flight `autoFetchJimaku` coordinator backed by
 * host-specific storage and download hooks.
 */
export function createAutoFetchJimakuCoordinator<
  TSeries extends AutoFetchSeriesLike = AnimeSeries,
  TEpisode extends AutoFetchEpisodeLike = AnimeEpisode,
>(adapter: AutoFetchJimakuAdapter<TSeries, TEpisode>): AutoFetchJimakuCoordinator {
  const inFlight = new Map<Id, Promise<readonly DownloadTask[]>>();

  return async function autoFetchJimaku(
    seriesId: Id,
    options?: AutoFetchJimakuOptions,
  ): Promise<readonly DownloadTask[]> {
    const existing = inFlight.get(seriesId);
    if (existing) return existing;

    const run = (async (): Promise<readonly DownloadTask[]> => {
      const series = await adapter.getSeries(seriesId);
      const requestedAnilistId = options?.anilistId ?? series.anilistId;
      const requestedEntryId = options?.entryId ?? series.jimakuEntryId;

      let entry: JimakuEntry | undefined;
      if (requestedEntryId === undefined) {
        const queryCandidates = buildJimakuQueryCandidates(series.title, options?.aliases);
        const found = await adapter.client.searchEntries({
          query: queryCandidates.join('|'),
          ...(requestedAnilistId !== undefined ? { anilistId: requestedAnilistId } : {}),
        });
        entry = found[0];
        if (!entry) {
          throw new KotoriError('not-found', `No Jimaku entry found for "${series.title}"`);
        }
      } else {
        entry = {
          id: requestedEntryId,
          name: series.title,
          flags: { anime: true, unverified: false, external: false, movie: false, adult: false },
        };
      }

      const resolvedAnilistId = entry.anilistId ?? requestedAnilistId;
      const persistTiming = adapter.persistSeriesMetaTiming ?? 'before-list';
      const persistMeta = async (): Promise<void> => {
        if (!adapter.persistSeriesMeta) return;
        await adapter.persistSeriesMeta({
          series,
          entryId: entry.id,
          ...(resolvedAnilistId !== undefined ? { anilistId: resolvedAnilistId } : {}),
        });
      };

      if (persistTiming === 'before-list') {
        await persistMeta();
      }

      const files = await adapter.client.listFiles(entry.id);
      const episodes = await adapter.listEpisodes(seriesId);
      const matches = matchJimakuFilesToEpisodes(files, episodes);

      const existingTasks = await adapter.listDownloads();
      const activeJimaku = existingTasks.filter(
        (t) => t.source.kind === 'jimaku' && isInFlightDownloadStatus(t.status),
      );
      const hasActiveForEpisode = (episodeId: Id, fileUrl: string): boolean =>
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
        if (episode.subtitleTracks.some((t) => t.origin === 'jimaku')) continue;
        if (hasActiveForEpisode(episode.id, file.url)) continue;
        tasks.push(
          await adapter.startDownload({
            source: { kind: 'jimaku', entry, file, episodeId: episode.id, seriesId },
            title: adapter.formatTitle(series, file),
            autoImport: true,
          }),
        );
      }

      const needsSubs = episodes.some((episode) => !episode.subtitleTracks.some((t) => t.origin === 'jimaku'));
      if (tasks.length === 0 && matches.size === 0 && needsSubs) {
        const pack = files.find((f) => f.archiveFormat === 'zip');
        if (pack && !hasActivePack(pack.url)) {
          tasks.push(
            await adapter.startDownload({
              source: { kind: 'jimaku', entry, file: pack, seriesId },
              title: adapter.formatTitle(series, pack),
              autoImport: true,
            }),
          );
        }
      }

      if (persistTiming === 'after-queue') {
        await persistMeta();
      }

      return tasks;
    })();

    inFlight.set(seriesId, run);
    try {
      return await run;
    } finally {
      if (inFlight.get(seriesId) === run) inFlight.delete(seriesId);
    }
  };
}
