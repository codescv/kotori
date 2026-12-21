/**
 * Anime library store: series list + episodes per series, cached and
 * invalidated by `library-changed` (scope `anime`) host events.
 */
import { create } from 'zustand';
import type { AnimeEpisode, AnimeSeries, DownloadTask, Id, PlatformHost } from '@kotori/core';

export interface AnimeState {
  readonly series: readonly AnimeSeries[] | undefined;
  readonly episodes: Readonly<Record<Id, readonly AnimeEpisode[]>>;
  readonly autoJimakuPending: ReadonlySet<Id>;
  readonly loading: boolean;
  readonly error: string | undefined;
  loadSeries(host: PlatformHost): Promise<void>;
  loadEpisodes(host: PlatformHost, seriesId: Id): Promise<void>;
  /**
   * Synchronously lock and run `host.anime.autoFetchJimaku(seriesId)`.
   * Returns `undefined` when a fetch for `seriesId` is already in flight.
   */
  autoFetchJimaku(host: PlatformHost, seriesId: Id): Promise<readonly DownloadTask[] | undefined>;
  /** Immediately evict a removed series from cached `series` and `episodes` without firing 404 requests. */
  forgetSeries(seriesId: Id): void;
  /** Immediately evict a removed episode from cached `episodes` and update its parent series count. */
  forgetEpisode(seriesId: Id, episodeId: Id): void;
  /** Drop caches and reload what is currently displayed. */
  invalidate(host: PlatformHost): Promise<void>;
  reset(): void;
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const isNotFoundError = (e: unknown): boolean =>
  (typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'not-found') ||
  /\bnot[- ]found\b/i.test(msg(e));

export const useAnimeStore = create<AnimeState>()((set, get) => ({
  series: undefined,
  episodes: {},
  autoJimakuPending: new Set<Id>(),
  loading: false,
  error: undefined,
  async loadSeries(host) {
    set({ loading: true, error: undefined });
    try {
      const series = await host.anime.listSeries();
      set({ series, loading: false, error: undefined });
    } catch (e) {
      set({ loading: false, error: msg(e) });
    }
  },
  async loadEpisodes(host, seriesId) {
    try {
      const list = await host.anime.listEpisodes(seriesId);
      set((s) => ({ episodes: { ...s.episodes, [seriesId]: list } }));
    } catch (e) {
      if (isNotFoundError(e)) {
        set((s) => {
          const { [seriesId]: _removed, ...rest } = s.episodes;
          return { episodes: rest };
        });
        return;
      }
      set({ error: msg(e) });
    }
  },
  async autoFetchJimaku(host, seriesId) {
    if (get().autoJimakuPending.has(seriesId)) return undefined;
    const next = new Set(get().autoJimakuPending);
    next.add(seriesId);
    set({ autoJimakuPending: next });
    try {
      return await host.anime.autoFetchJimaku(seriesId);
    } finally {
      set((s) => {
        if (!s.autoJimakuPending.has(seriesId)) return s;
        const after = new Set(s.autoJimakuPending);
        after.delete(seriesId);
        return { autoJimakuPending: after };
      });
    }
  },
  forgetSeries(seriesId) {
    set((s) => {
      const { [seriesId]: _removed, ...restEpisodes } = s.episodes;
      return {
        episodes: restEpisodes,
        series: s.series ? s.series.filter((item) => item.id !== seriesId) : s.series,
        error: undefined,
      };
    });
  },
  forgetEpisode(seriesId, episodeId) {
    set((s) => {
      const existing = s.episodes[seriesId];
      const nextList = existing ? existing.filter((ep) => ep.id !== episodeId) : undefined;
      const nextSeries = s.series
        ? s.series.map((item) => {
            if (item.id !== seriesId) return item;
            const episodeCount = nextList ? nextList.length : Math.max(0, item.episodeCount - 1);
            if (item.lastWatchedEpisodeId === episodeId) {
              const { lastWatchedEpisodeId: _lwId, lastWatchedAt: _lwAt, ...rest } = item;
              return { ...rest, episodeCount };
            }
            return { ...item, episodeCount };
          })
        : s.series;
      return {
        episodes: nextList ? { ...s.episodes, [seriesId]: nextList } : s.episodes,
        series: nextSeries,
        error: undefined,
      };
    });
  },
  async invalidate(host) {
    const loaded = Object.keys(get().episodes);
    await get().loadSeries(host);
    const validIds = new Set((get().series ?? []).map((s) => s.id));
    const toReload = loaded.filter((id) => validIds.has(id));
    set((s) => {
      const pruned: Record<Id, readonly AnimeEpisode[]> = {};
      for (const id of toReload) {
        const existing = s.episodes[id];
        if (existing) pruned[id] = existing;
      }
      return { episodes: pruned };
    });
    await Promise.all(toReload.map((id) => get().loadEpisodes(host, id)));
  },
  reset() {
    set({ series: undefined, episodes: {}, autoJimakuPending: new Set<Id>(), loading: false, error: undefined });
  },
}));
