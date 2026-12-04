/**
 * Navigation state (zustand): the active tab, per-tab view params, route
 * history stack, and LIFO back-navigation interceptors for Android system
 * back gestures / hardware back button and browser history `popstate`.
 */
import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import type { Id } from '@kotori/core';
import { useBreakdownStore } from '../stores/breakdown';
import { useIsInactiveTabSlide } from '../components/m3/tabSlideContext';

export type Tab = 'anime' | 'manga' | 'downloads' | 'settings';

export type AnimeView =
  | { readonly kind: 'library' }
  | { readonly kind: 'series'; readonly seriesId: Id }
  | { readonly kind: 'player'; readonly seriesId: Id; readonly episodeId: Id };

export type MangaView = { readonly kind: 'library' } | { readonly kind: 'reader'; readonly volumeId: Id };

export type DownloadsTab = 'tasks' | 'anime' | 'subtitles' | 'manga';

export interface RouteSnapshot {
  readonly tab: Tab;
  readonly anime: AnimeView;
  readonly manga: MangaView;
  readonly downloadsTab: DownloadsTab;
}

/** Options for top-level / Downloads sub-tab switches. */
export interface TabNavOptions {
  /** Downloads sub-tab to land on when switching to `downloads` (one history entry, not two). */
  readonly downloadsTab?: DownloadsTab;
  /**
   * Set for horizontal swipe gestures: swiping back onto the snapshot at the top of
   * the history stack pops it instead of pushing, so swiping back and forth across
   * tabs never bloats the Android back stack.
   */
  readonly gesture?: boolean;
}

export interface RouteState extends RouteSnapshot {
  readonly personaOpen: boolean;
  readonly readerImmersive: boolean;
  readonly history: readonly RouteSnapshot[];
  setTab(tab: Tab, options?: TabNavOptions): void;
  openAnime(view: AnimeView): void;
  openManga(view: MangaView): void;
  setDownloadsTab(tab: DownloadsTab, options?: Pick<TabNavOptions, 'gesture'>): void;
  setPersonaOpen(open: boolean): void;
  setReaderImmersive(immersive: boolean): void;
  toggleReaderImmersive(): void;
  /** Strip any active view or history entries referencing a deleted anime series. */
  pruneAnimeSeries(seriesId: Id): void;
  /** Strip any active player view or history entries referencing a deleted episode. */
  pruneAnimeEpisode(episodeId: Id): void;
  /** Unwinds one navigation level; returns `true` if handled or `false` if already at root. */
  goBack(): boolean;
  reset(): void;
}

const MAX_HISTORY = 40;

const snapshotOf = (s: RouteSnapshot): RouteSnapshot => ({
  tab: s.tab,
  anime: s.anime,
  manga: s.manga,
  downloadsTab: s.downloadsTab,
});

const sameAnimeView = (a: AnimeView, b: AnimeView): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'series' && b.kind === 'series') return a.seriesId === b.seriesId;
  if (a.kind === 'player' && b.kind === 'player') return a.seriesId === b.seriesId && a.episodeId === b.episodeId;
  return true;
};

const referencesAnimeSeries = (view: AnimeView, seriesId: Id): boolean =>
  (view.kind === 'series' || view.kind === 'player') && view.seriesId === seriesId;

const referencesAnimeEpisode = (view: AnimeView, episodeId: Id): boolean =>
  view.kind === 'player' && view.episodeId === episodeId;

const sameMangaView = (a: MangaView, b: MangaView): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'reader' && b.kind === 'reader') return a.volumeId === b.volumeId;
  return true;
};

export const sameSnapshot = (a: RouteSnapshot, b: RouteSnapshot): boolean =>
  a.tab === b.tab &&
  a.downloadsTab === b.downloadsTab &&
  sameAnimeView(a.anime, b.anime) &&
  sameMangaView(a.manga, b.manga);

const pushSnapshot = (history: readonly RouteSnapshot[], prev: RouteSnapshot, next: RouteSnapshot): readonly RouteSnapshot[] => {
  if (sameSnapshot(prev, next)) return history;
  const last = history[history.length - 1];
  const base = last && sameSnapshot(last, prev) ? history : [...history, snapshotOf(prev)];
  return base.length > MAX_HISTORY ? base.slice(base.length - MAX_HISTORY) : base;
};

/** `pushSnapshot`, except a gesture returning to the top-of-stack snapshot pops it. */
const navigateSnapshot = (
  history: readonly RouteSnapshot[],
  prev: RouteSnapshot,
  next: RouteSnapshot,
  gesture: boolean | undefined,
): readonly RouteSnapshot[] => {
  if (sameSnapshot(prev, next)) return history;
  const last = history[history.length - 1];
  if (gesture && last && sameSnapshot(last, next)) return history.slice(0, -1);
  return pushSnapshot(history, prev, next);
};

const initial = {
  tab: 'anime' as Tab,
  anime: { kind: 'library' } as AnimeView,
  manga: { kind: 'library' } as MangaView,
  downloadsTab: 'tasks' as DownloadsTab,
  personaOpen: false,
  readerImmersive: false,
  history: [] as readonly RouteSnapshot[],
};

export type BackInterceptor = () => boolean;

const backInterceptors: BackInterceptor[] = [];

/** Registers a LIFO back-button interceptor; returns an unregister callback. */
export function registerBackInterceptor(fn: BackInterceptor): () => void {
  backInterceptors.push(fn);
  return () => {
    const idx = backInterceptors.lastIndexOf(fn);
    if (idx >= 0) backInterceptors.splice(idx, 1);
  };
}

/**
 * React hook that registers a component-level back interceptor while mounted and `enabled`.
 * Never registers inside a peeked / exiting `<TabPager>` slide: only the visible page
 * may consume Android back.
 */
export function useBackInterceptor(fn: BackInterceptor, enabled = true): void {
  const fnRef = useRef<BackInterceptor>(fn);
  fnRef.current = fn;
  const inactiveSlide = useIsInactiveTabSlide();
  const active = enabled && !inactiveSlide;
  useEffect(() => {
    if (!active) return;
    return registerBackInterceptor(() => fnRef.current());
  }, [active]);
}

/**
 * Dispatches a system/browser back navigation across fullscreen, dialogs,
 * active component interceptors (LIFO), and `useRouteStore.getState().goBack()`.
 * Returns `true` if a layer consumed the back action, or `false` if already at root.
 */
export function dispatchBackNavigation(): boolean {
  if (useRouteStore.getState().personaOpen) {
    useRouteStore.getState().setPersonaOpen(false);
    return true;
  }

  for (let i = backInterceptors.length - 1; i >= 0; i--) {
    const interceptor = backInterceptors[i];
    if (interceptor && interceptor()) {
      return true;
    }
  }

  if (typeof document !== 'undefined' && document.fullscreenElement && typeof document.exitFullscreen === 'function') {
    void document.exitFullscreen().catch(() => {});
    return true;
  }

  return useRouteStore.getState().goBack();
}

export const useRouteStore = create<RouteState>()((set, get) => ({
  ...initial,
  setTab: (tab, options) =>
    set((s) => {
      const downloadsTab = tab === 'downloads' && options?.downloadsTab ? options.downloadsTab : s.downloadsTab;
      const next: RouteSnapshot = { tab, anime: s.anime, manga: s.manga, downloadsTab };
      return {
        tab,
        downloadsTab,
        readerImmersive: tab === 'manga' && s.manga.kind === 'reader' ? s.readerImmersive : false,
        history: navigateSnapshot(s.history, s, next, options?.gesture),
      };
    }),
  openAnime: (anime) =>
    set((s) => {
      const next: RouteSnapshot = { tab: 'anime', anime, manga: s.manga, downloadsTab: s.downloadsTab };
      return {
        tab: 'anime',
        anime,
        readerImmersive: false,
        history: pushSnapshot(s.history, s, next),
      };
    }),
  openManga: (manga) =>
    set((s) => {
      const next: RouteSnapshot = { tab: 'manga', anime: s.anime, manga, downloadsTab: s.downloadsTab };
      return {
        tab: 'manga',
        manga,
        readerImmersive: false,
        history: pushSnapshot(s.history, s, next),
      };
    }),
  setDownloadsTab: (downloadsTab, options) =>
    set((s) => {
      const next: RouteSnapshot = { tab: 'downloads', anime: s.anime, manga: s.manga, downloadsTab };
      return {
        tab: 'downloads',
        downloadsTab,
        readerImmersive: false,
        history: navigateSnapshot(s.history, s, next, options?.gesture),
      };
    }),
  setPersonaOpen: (personaOpen) => set({ personaOpen }),
  setReaderImmersive: (readerImmersive) => set({ readerImmersive }),
  toggleReaderImmersive: () => set((s) => ({ readerImmersive: !s.readerImmersive })),
  pruneAnimeSeries: (seriesId) =>
    set((s) => {
      const nextAnime: AnimeView = referencesAnimeSeries(s.anime, seriesId) ? { kind: 'library' } : s.anime;
      const cleaned: RouteSnapshot[] = [];
      for (const snap of s.history) {
        if (snap.tab === 'anime' && referencesAnimeSeries(snap.anime, seriesId)) continue;
        const normalized: RouteSnapshot = referencesAnimeSeries(snap.anime, seriesId)
          ? { ...snap, anime: { kind: 'library' } }
          : snap;
        const prev = cleaned[cleaned.length - 1];
        if (prev && sameSnapshot(prev, normalized)) continue;
        cleaned.push(normalized);
      }
      const currentSnap: RouteSnapshot = {
        tab: s.tab,
        anime: nextAnime,
        manga: s.manga,
        downloadsTab: s.downloadsTab,
      };
      while (cleaned.length > 0 && sameSnapshot(cleaned[cleaned.length - 1]!, currentSnap)) {
        cleaned.pop();
      }
      return {
        anime: nextAnime,
        history: cleaned,
      };
    }),
  pruneAnimeEpisode: (episodeId) =>
    set((s) => {
      const nextAnime: AnimeView =
        s.anime.kind === 'player' && s.anime.episodeId === episodeId
          ? { kind: 'series', seriesId: s.anime.seriesId }
          : s.anime;
      const cleaned: RouteSnapshot[] = [];
      for (const snap of s.history) {
        if (snap.tab === 'anime' && referencesAnimeEpisode(snap.anime, episodeId)) continue;
        const normalized: RouteSnapshot =
          snap.anime.kind === 'player' && snap.anime.episodeId === episodeId
            ? { ...snap, anime: { kind: 'series', seriesId: snap.anime.seriesId } }
            : snap;
        const prev = cleaned[cleaned.length - 1];
        if (prev && sameSnapshot(prev, normalized)) continue;
        cleaned.push(normalized);
      }
      const currentSnap: RouteSnapshot = {
        tab: s.tab,
        anime: nextAnime,
        manga: s.manga,
        downloadsTab: s.downloadsTab,
      };
      while (cleaned.length > 0 && sameSnapshot(cleaned[cleaned.length - 1]!, currentSnap)) {
        cleaned.pop();
      }
      return {
        anime: nextAnime,
        history: cleaned,
      };
    }),
  goBack: () => {
    const s = get();
    if (s.personaOpen) {
      set({ personaOpen: false });
      return true;
    }
    if (useBreakdownStore.getState().isOpen) {
      useBreakdownStore.getState().close();
      return true;
    }
    if (s.tab === 'anime' && s.anime.kind === 'player') {
      const target: AnimeView = { kind: 'series', seriesId: s.anime.seriesId };
      const top = s.history[s.history.length - 1];
      const nextHistory =
        top && top.tab === 'anime' && sameAnimeView(top.anime, target) ? s.history.slice(0, -1) : s.history;
      set({ anime: target, history: nextHistory });
      return true;
    }
    if (s.tab === 'anime' && s.anime.kind === 'series') {
      const target: AnimeView = { kind: 'library' };
      const top = s.history[s.history.length - 1];
      const nextHistory =
        top && top.tab === 'anime' && sameAnimeView(top.anime, target) ? s.history.slice(0, -1) : s.history;
      set({ anime: target, history: nextHistory });
      return true;
    }
    if (s.tab === 'manga' && s.manga.kind === 'reader') {
      const target: MangaView = { kind: 'library' };
      const top = s.history[s.history.length - 1];
      const nextHistory =
        top && top.tab === 'manga' && sameMangaView(top.manga, target) ? s.history.slice(0, -1) : s.history;
      set({ manga: target, readerImmersive: false, history: nextHistory });
      return true;
    }
    if (s.history.length > 0) {
      const prev = s.history[s.history.length - 1]!;
      set({
        tab: prev.tab,
        anime: prev.anime,
        manga: prev.manga,
        downloadsTab: prev.downloadsTab,
        readerImmersive: false,
        history: s.history.slice(0, -1),
      });
      return true;
    }
    if (s.tab === 'downloads' && s.downloadsTab !== 'tasks') {
      set({ downloadsTab: 'tasks' });
      return true;
    }
    if (s.tab !== 'anime') {
      set({ tab: 'anime', readerImmersive: false });
      return true;
    }
    return false;
  },
  reset: () => {
    set(initial);
  },
}));
