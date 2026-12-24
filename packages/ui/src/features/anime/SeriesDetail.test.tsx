import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRouteStore } from '../../app/routes';
import { HostProvider } from '../../host/HostContext';
import { createMockPlatformHost } from '../../host/mock-host';
import { useSnackbarStore } from '../../stores/snackbar';
import { useAiCacheStore, type AiCacheJob } from '../ai-cache/useAiCacheStore';
import { AnimePage } from './AnimePage';
import { ImportSeriesDialog } from './ImportSeriesDialog';
import { SeriesDetail } from './SeriesDetail';
import { useAnimeStore } from './useAnimeStore';

const playerCss = readFileSync(resolve(import.meta.dirname, './player/player.css'), 'utf8');
const themeCss = readFileSync(resolve(import.meta.dirname, '../../theme/styles.css'), 'utf8');

beforeEach(() => {
  useAnimeStore.getState().reset();
  useRouteStore.getState().reset();
  useAiCacheStore.getState().reset();
  useSnackbarStore.getState().reset();
});
afterEach(cleanup);

describe('SeriesDetail & EditSeriesDialog', () => {
  it('requires user confirmation before linking AniList on unlinked series, and supports editing & unlinking in EditSeriesDialog', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const imported = await host.anime.importSeries({ path: '/home/kotori/Videos/Bocchi the Rock!' });
    expect(imported.anilistId).toBeUndefined();
    await useAnimeStore.getState().loadSeries(host);

    render(
      <HostProvider host={host}>
        <SeriesDetail seriesId={imported.id} />
      </HostProvider>,
    );

    // Unlinked series shows its folder/user title and a non-intrusive confirmation banner rather than silently overwriting
    expect(await screen.findByRole('heading', { name: 'Bocchi the Rock!' })).toBeInTheDocument();
    const banner = await screen.findByTestId('anilist-confirm-banner');
    expect(banner).toHaveTextContent('ぼっち・ざ・ろっく！');

    // Open EditSeriesDialog via edit-series-btn
    fireEvent.click(screen.getByTestId('edit-series-btn'));
    const dialog = await screen.findByTestId('edit-series-dialog');
    expect(dialog).toBeInTheDocument();

    // Search AniList and link a candidate + customize title
    const searchInput = screen.getByTestId('edit-series-search-input');
    fireEvent.change(searchInput, { target: { value: 'Frieren' } });
    fireEvent.click(screen.getByTestId('edit-series-search-btn'));
    const candidate = await screen.findByTestId('edit-series-candidate-154587');
    fireEvent.click(candidate);

    const titleInput = screen.getByTestId('edit-series-title-input');
    fireEvent.change(titleInput, { target: { value: '葬送のフリーレン（收藏版）' } });
    fireEvent.click(screen.getByTestId('edit-series-save-btn'));

    await waitFor(() => expect(screen.queryByTestId('edit-series-dialog')).toBeNull());
    expect(await screen.findByRole('heading', { name: '葬送のフリーレン（收藏版）' })).toBeInTheDocument();
    expect(screen.queryByTestId('anilist-confirm-banner')).toBeNull();
    expect((await host.anime.getSeries(imported.id)).anilistId).toBe(154587);

    // Reopen EditSeriesDialog and unlink AniList
    fireEvent.click(screen.getByTestId('edit-series-btn'));
    await screen.findByTestId('edit-series-dialog');
    fireEvent.change(screen.getByTestId('edit-series-title-input'), { target: { value: 'NogiKouji' } });
    fireEvent.click(screen.getByTestId('edit-series-unlink-btn'));
    fireEvent.click(screen.getByTestId('edit-series-save-btn'));

    await waitFor(() => expect(screen.queryByTestId('edit-series-dialog')).toBeNull());
    expect(await screen.findByRole('heading', { name: 'NogiKouji' })).toBeInTheDocument();
    const afterUnlink = await host.anime.getSeries(imported.id);
    expect(afterUnlink.anilistId).toBeUndefined();
    expect(afterUnlink.coverUrl).toBeUndefined();
  });

  it('ImportSeriesDialog defaults to NOT linking AniList unless a candidate is explicitly selected', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    render(
      <HostProvider host={host}>
        <ImportSeriesDialog open onClose={() => {}} />
      </HostProvider>,
    );

    // Select folder via PathBrowser and enter title that matches Bocchi in AniList
    fireEvent.click(await screen.findByRole('button', { name: '选择此文件夹' }));
    const titleField = screen.getByRole('textbox');
    fireEvent.change(titleField, { target: { value: 'Bocchi the Rock!' } });

    const picker = await screen.findByTestId('import-anilist-candidates');
    expect(picker).toBeInTheDocument();
    const noneOption = screen.getByTestId('import-anilist-none');
    expect(noneOption).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(screen.getByRole('button', { name: '导入' }));
    await waitFor(async () => {
      const list = await host.anime.listSeries();
      expect(list.some((s) => s.title === 'Bocchi the Rock!' && s.anilistId === undefined)).toBe(true);
    });
  });

  it('ImportSeriesDialog locks synchronously so a same-frame double click imports exactly once', async () => {
    const host = createMockPlatformHost({ latencyMs: 20 });
    const onClose = vi.fn();
    render(
      <HostProvider host={host}>
        <ImportSeriesDialog open onClose={onClose} />
      </HostProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '选择此文件夹' }));
    const confirm = screen.getByTestId('anime-import-confirm-btn');
    expect(confirm).toBeEnabled();
    act(() => {
      fireEvent.click(confirm);
      fireEvent.click(confirm);
    });
    expect(confirm).toBeDisabled();
    expect(confirm).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('anime-import-cancel-btn')).toBeDisabled();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(host.calls.get('anime.importSeries')).toBe(1);
  });

  it('removes an open series cleanly without triggering "Series ... not found" on invalidate or leaving stale back history', async () => {
    const host = createMockPlatformHost({ latencyMs: 5 });
    const initial = await host.anime.listSeries();
    const target = initial[0]!;

    render(
      <HostProvider host={host}>
        <AnimePage />
      </HostProvider>,
    );

    // Open SeriesDetail from AnimeLibrary so episodes[target.id] is populated and route history records library -> series
    const card = await screen.findByTestId(`series-${target.id}`);
    fireEvent.click(card);
    await waitFor(() => expect(useAnimeStore.getState().episodes[target.id]?.length).toBeGreaterThan(0));

    // Click remove ("移出库")
    fireEvent.click(await screen.findByTestId('remove-series-btn'));

    // Returns to AnimeLibrary with zero error banner and removed series evicted from store + route history
    await waitFor(() => expect(useRouteStore.getState().anime.kind).toBe('library'));
    await waitFor(async () => {
      const remaining = await host.anime.listSeries();
      expect(remaining.some((s) => s.id === target.id)).toBe(false);
    });
    await useAnimeStore.getState().invalidate(host);

    expect(useAnimeStore.getState().error).toBeUndefined();
    expect(useAnimeStore.getState().episodes[target.id]).toBeUndefined();
    expect(document.querySelector('.k-error-text')).toBeNull();
    expect(screen.queryByTestId(`series-${target.id}`)).toBeNull();

    // Pressing Back must NOT navigate back to the deleted series
    expect(useRouteStore.getState().goBack()).toBe(false);
    expect(useRouteStore.getState().anime).toEqual({ kind: 'library' });

    // Even if loadEpisodes is called directly for a vanished seriesId, not-found does not pollute global error
    await useAnimeStore.getState().loadEpisodes(host, 'sr_607d98a31fe5a05e');
    expect(useAnimeStore.getState().error).toBeUndefined();
  });

  it('supports single-episode deletion via M3 dialog (keep files & delete files flows), prunes route history, and handles 0 remaining episodes cleanly', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const removeSpy = vi.spyOn(host.anime, 'removeEpisode');
    const [targetSeries] = await host.anime.listSeries();
    expect(targetSeries).toBeDefined();
    const initialEps = await host.anime.listEpisodes(targetSeries!.id);
    expect(initialEps.length).toBeGreaterThanOrEqual(2);
    const [ep1, ep2, ...restEps] = initialEps;

    // Put a stale player snapshot for ep1 into route history to verify pruneAnimeEpisode strips it.
    useRouteStore.getState().openAnime({ kind: 'series', seriesId: targetSeries!.id });
    useRouteStore.getState().openAnime({ kind: 'player', seriesId: targetSeries!.id, episodeId: ep1!.id });
    useRouteStore.getState().openAnime({ kind: 'series', seriesId: targetSeries!.id });
    await useAnimeStore.getState().loadSeries(host);

    render(
      <HostProvider host={host}>
        <SeriesDetail seriesId={targetSeries!.id} />
      </HostProvider>,
    );

    // 1. Delete ep1 keeping files (default switch unchecked).
    const deleteBtn1 = await screen.findByTestId(`delete-episode-btn-${ep1!.id}`);
    fireEvent.click(deleteBtn1);

    const dialog1 = await screen.findByTestId('delete-episode-dialog');
    expect(dialog1).toBeInTheDocument();
    expect(screen.getByTestId('delete-episode-filename')).toHaveTextContent(ep1!.fileName);
    const switch1 = within(dialog1).getByRole('switch');
    expect(switch1).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByTestId('delete-episode-warning')).toBeNull();

    fireEvent.click(screen.getByTestId('delete-episode-confirm-btn'));

    await waitFor(() => expect(screen.queryByTestId('delete-episode-dialog')).toBeNull());
    expect(removeSpy).toHaveBeenCalledWith(ep1!.id, false);
    expect(screen.queryByTestId(`delete-episode-btn-${ep1!.id}`)).toBeNull();
    expect(useRouteStore.getState().history.some((h) => h.anime.kind === 'player' && h.anime.episodeId === ep1!.id)).toBe(false);
    expect(useSnackbarStore.getState().queue.at(-1)?.text).toBeTruthy();

    // 2. Delete ep2 with deleteFiles toggled ON.
    fireEvent.click(await screen.findByTestId(`delete-episode-btn-${ep2!.id}`));
    const dialog2 = await screen.findByTestId('delete-episode-dialog');
    const switch2 = within(dialog2).getByRole('switch');
    expect(switch2).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(switch2);
    expect(switch2).toHaveAttribute('aria-checked', 'true');
    const warning = screen.getByTestId('delete-episode-warning');
    expect(warning).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('delete-episode-confirm-btn'));
    await waitFor(() => expect(screen.queryByTestId('delete-episode-dialog')).toBeNull());
    expect(removeSpy).toHaveBeenCalledWith(ep2!.id, true);
    expect(screen.queryByTestId(`delete-episode-btn-${ep2!.id}`)).toBeNull();

    // 3. Delete any remaining episodes and verify 0-episode empty state renders cleanly with parent series intact.
    for (const ep of restEps) {
      fireEvent.click(await screen.findByTestId(`delete-episode-btn-${ep.id}`));
      fireEvent.click(await screen.findByTestId('delete-episode-confirm-btn'));
      await waitFor(() => expect(screen.queryByTestId('delete-episode-dialog')).toBeNull());
    }
    expect(await screen.findByTestId('series-episodes-empty')).toBeInTheDocument();
    expect(await host.anime.getSeries(targetSeries!.id)).toMatchObject({ id: targetSeries!.id, episodeCount: 0 });
  });

  it('counts only external sidecar subtitle tracks in the delete-files warning and invalidates the store on delete error', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const [targetSeries] = await host.anime.listSeries();
    const [ep1] = await host.anime.listEpisodes(targetSeries!.id);
    expect(ep1).toBeDefined();

    // Add a managed imported track and extract an embedded track if present — neither should be counted as an external sidecar file.
    await host.anime.addSubtitleTrack(ep1!.id, {
      fileName: 'managed-import.ja.srt',
      content: '1\n00:00:01,000 --> 00:00:02,000\n管理字幕\n',
      language: 'ja',
    });
    const embeddedTrack = ep1!.subtitleTracks.find((tr) => tr.origin === 'embedded' && tr.streamIndex !== undefined);
    if (embeddedTrack?.streamIndex !== undefined) {
      await host.anime.extractEmbeddedTrack(ep1!.id, embeddedTrack.streamIndex);
    }

    const refreshedEp1 = await host.anime.getEpisode(ep1!.id);
    const externalCount = refreshedEp1.subtitleTracks.filter((tr) => tr.origin === 'external' && Boolean(tr.filePath)).length;
    const totalWithPath = refreshedEp1.subtitleTracks.filter((tr) => Boolean(tr.filePath)).length;
    expect(totalWithPath).toBeGreaterThan(externalCount);

    await useAnimeStore.getState().loadSeries(host);
    render(
      <HostProvider host={host}>
        <SeriesDetail seriesId={targetSeries!.id} />
      </HostProvider>,
    );

    fireEvent.click(await screen.findByTestId(`delete-episode-btn-${ep1!.id}`));
    const dialog = await screen.findByTestId('delete-episode-dialog');
    fireEvent.click(within(dialog).getByRole('switch'));

    const warning = screen.getByTestId('delete-episode-warning');
    if (externalCount > 0) {
      expect(warning.textContent).toContain(String(externalCount));
      expect(warning.textContent).not.toContain(String(totalWithPath));
    }

    // Simulate a host error during removeEpisode -> snackbar shows error AND store.invalidate(host) runs to keep list fresh.
    vi.spyOn(host.anime, 'removeEpisode').mockRejectedValueOnce(new Error('EACCES: read-only filesystem'));
    const invalidateSpy = vi.spyOn(useAnimeStore.getState(), 'invalidate');

    fireEvent.click(screen.getByTestId('delete-episode-confirm-btn'));

    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith(host));
    expect(useSnackbarStore.getState().queue.at(-1)?.tone).toBe('error');
    expect(useSnackbarStore.getState().queue.at(-1)?.text).toContain('EACCES');
  });

  describe('mobile proportions (v0.1.49 「ui比例不协调 按钮直接做成图标吧」)', () => {
    async function renderKotori() {
      const host = createMockPlatformHost({ latencyMs: 0 });
      await useAnimeStore.getState().loadSeries(host);
      render(
        <HostProvider host={host}>
          <SeriesDetail seriesId="series-kotori" />
        </HostProvider>,
      );
      return { host, cacheBtn: await screen.findByTestId('episode-cache-explain-series-kotori-ep1') };
    }

    function job(episodeId: string, phase: AiCacheJob['phase'], completedItems: number): AiCacheJob {
      return { key: `anime:${episodeId}`, target: { kind: 'anime', episodeId }, title: episodeId, phase, totalItems: 100, cachedInitially: 0, completedItems, failedItems: 0, ocrTotal: 0, ocrDone: 0, startedAt: 0 };
    }

    it('episode rows carry a small cache-AI icon (not a text pill) matching the small delete icon beside it', async () => {
      const { cacheBtn } = await renderKotori();
      const actions = cacheBtn.closest('.k-episode-actions') as HTMLElement;
      expect(actions).not.toBeNull();
      expect(actions.closest('.k-list-item__action')).not.toBeNull();
      const del = within(actions).getByTestId('delete-episode-btn-series-kotori-ep1');
      expect([...actions.children]).toEqual([cacheBtn, del]);
      for (const b of [cacheBtn, del]) {
        expect(b).toHaveClass('k-icon-btn', 'k-icon-btn--small');
        expect(b.querySelector('svg.k-icon')).toHaveAttribute('width', '20');
      }
      expect(cacheBtn).not.toHaveClass('k-ai-cache-btn');
      expect(cacheBtn).toHaveTextContent('');
      expect(cacheBtn).toHaveAttribute('aria-label', '缓存AI解读');
      expect(cacheBtn).toHaveAttribute('data-phase', 'idle');
      // The row's own button (▶) is not nested with the actions, so the title column only shares width with 2 icons.
      expect(cacheBtn.closest('button.k-list-item')).toBeNull();
      expect(cacheBtn.closest('li')!.querySelector('.k-list-item__leading .k-episode-num')).toHaveTextContent('1');
    });

    it('episode cache icons reflect active / complete / error jobs and clicking never opens the player', async () => {
      const { cacheBtn } = await renderKotori();
      act(() =>
        useAiCacheStore.setState({
          jobs: {
            'anime:series-kotori-ep1': job('series-kotori-ep1', 'explaining', 42),
            'anime:series-kotori-ep2': job('series-kotori-ep2', 'done', 100),
            'anime:series-kotori-ep3': job('series-kotori-ep3', 'error', 0),
          },
        }),
      );
      expect(cacheBtn).toHaveClass('is-active');
      expect(cacheBtn).toHaveAttribute('data-phase', 'explaining');
      expect(cacheBtn.querySelector('svg.k-circular-progress')).toHaveAttribute('width', '22');
      expect(cacheBtn.querySelector('.k-ai-cache-icon__pct')).toHaveTextContent('42');
      expect(cacheBtn).toHaveAttribute('aria-label', '取消缓存 · 缓存中 42/100 (取消)');
      const done = screen.getByTestId('episode-cache-explain-series-kotori-ep2');
      expect(done).toHaveClass('is-complete');
      expect(done).toHaveAttribute('aria-label', '已缓存 100/100');
      const failed = screen.getByTestId('episode-cache-explain-series-kotori-ep3');
      expect(failed).toHaveClass('is-error');
      expect(failed).toHaveAttribute('data-phase', 'error');
      const cancel = vi.fn();
      act(() => useAiCacheStore.setState({ cancel }));
      fireEvent.click(cacheBtn);
      expect(cancel).toHaveBeenCalledWith('anime:series-kotori-ep1');
      expect(useRouteStore.getState().anime.kind).not.toBe('player');
    });

    it('hero actions are a grid sibling of cover + text, spanning the full width on phones', async () => {
      await renderKotori();
      const actions = screen.getByTestId('series-hero-actions');
      const hero = actions.closest('.k-series-hero') as HTMLElement;
      expect(actions.parentElement).toBe(hero);
      expect(hero.querySelector('.k-series-hero__text')!.contains(actions)).toBe(false);
      for (const id of ['edit-series-btn', 'series-cache-explain-all', 'remove-series-btn']) expect(within(actions).getByTestId(id)).toBeInTheDocument();
      expect(playerCss).toMatch(/\.k-series-hero\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*148px minmax\(0, 1fr\);/s);
      expect(playerCss).toMatch(/\.k-series-hero__cover\s*\{[^}]*grid-row:\s*1 \/ span 2;/s);
      expect(playerCss).toMatch(/\.k-series-hero__actions\s*\{[^}]*grid-column:\s*2;[^}]*grid-row:\s*2;/s);
      expect(playerCss).toMatch(/\.k-shell--compact \.k-series-hero__actions\s*\{[^}]*grid-column:\s*1 \/ -1;/s);
      expect(playerCss).toMatch(/\.k-shell--compact \.k-series-hero__actions \.k-btn\s*\{[^}]*flex:\s*1 1 auto;[^}]*height:\s*36px;/s);
    });

    it('compact list rows give the text column the width (tight insets, 32px trailing box, flush actions)', () => {
      expect(themeCss).toMatch(/\.k-shell--compact \.k-list-li--with-action > \.k-list-item\s*\{[^}]*padding-right:\s*0;/s);
      expect(themeCss).toMatch(/\.k-shell--compact \.k-list-li--with-action \.k-list-item__trailing\s*\{[^}]*min-width:\s*32px;/s);
      expect(themeCss).toMatch(/\.k-shell--compact \.k-list-item__action\s*\{[^}]*padding-right:\s*0;/s);
      expect(playerCss).toMatch(/\.k-shell--compact \.k-episode-actions\s*\{[^}]*gap:\s*0;/s);
    });
  });

  describe('EditSeriesDialog IME composition & monochrome cover placeholders', () => {
    it('does not dismiss on IME composing Escape, does not trigger AniList search on IME composing Enter, and uses monochrome SVG icons', async () => {
      const host = createMockPlatformHost({ latencyMs: 0 });
      const [series] = await host.anime.listSeries();
      expect(series).toBeDefined();
      await useAnimeStore.getState().loadSeries(host);

      const anilistMod = await import('../downloads/anilist');
      const searchSpy = vi.spyOn(anilistMod, 'searchAniListMediaList').mockResolvedValue([
        {
          id: 130003,
          nativeTitle: 'ぼっち・ざ・ろっく！',
          romajiTitle: 'Bocchi the Rock!',
          englishTitle: 'BOCCHI THE ROCK!',
          chineseTitle: '孤独摇滚！',
          seasonYear: 2022,
          // Deliberately omit coverUrl to verify monochrome placeholder icon instead of color emoji.
        },
      ]);

      try {
        render(
          <HostProvider host={host}>
            <SeriesDetail seriesId={series!.id} />
          </HostProvider>,
        );

        fireEvent.click(await screen.findByTestId('edit-series-btn'));
        const dialog = await screen.findByTestId('edit-series-dialog');
        await waitFor(() => expect(searchSpy).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.getByTestId('edit-series-candidate-130003')).toBeInTheDocument());

        // No-cover candidate uses monochrome SVG icon (zero color emojis inside dialog).
        const candThumb = screen.getByTestId('edit-series-candidate-130003').querySelector('.k-anilist-candidate__thumb--none');
        expect(candThumb).not.toBeNull();
        expect(candThumb?.querySelector('svg.k-icon')).not.toBeNull();
        expect(dialog.textContent).not.toMatch(/[\p{Extended_Pictographic}]/u);

        // Edit title and press Escape while IME is composing -> dialog must stay open with edits intact.
        const titleInput = screen.getByTestId('edit-series-title-input') as HTMLInputElement;
        fireEvent.focus(titleInput);
        fireEvent.change(titleInput, { target: { value: 'ことりの約束（改）' } });

        fireEvent.compositionStart(titleInput);
        const composingEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true });
        act(() => {
          titleInput.dispatchEvent(composingEsc);
        });
        expect(screen.getByTestId('edit-series-dialog')).toBeInTheDocument();
        expect(titleInput).toHaveValue('ことりの約束（改）');
        fireEvent.compositionEnd(titleInput);

        // In AniList search field, Enter while IME composing (isComposing, keyCode 229, or active composition) must NOT trigger search.
        const searchInput = screen.getByTestId('edit-series-search-input') as HTMLInputElement;
        fireEvent.focus(searchInput);
        fireEvent.change(searchInput, { target: { value: 'フリーレン' } });
        searchSpy.mockClear();

        const composingEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true });
        act(() => {
          searchInput.dispatchEvent(composingEnter);
        });
        const webkitEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        Object.defineProperty(webkitEnter, 'keyCode', { value: 229 });
        act(() => {
          searchInput.dispatchEvent(webkitEnter);
        });
        fireEvent.compositionStart(searchInput);
        fireEvent.keyDown(searchInput, { key: 'Enter' });
        expect(searchSpy).not.toHaveBeenCalled();

        // Once composition ends, regular Enter triggers AniList search.
        fireEvent.compositionEnd(searchInput);
        fireEvent.keyDown(searchInput, { key: 'Enter' });
        await waitFor(() => expect(searchSpy).toHaveBeenCalledTimes(1));
        expect(searchSpy).toHaveBeenCalledWith('フリーレン', 6);

        // Regular Escape after composition ends closes the dialog cleanly.
        fireEvent.keyDown(searchInput, { key: 'Escape' });
        await waitFor(() => expect(screen.queryByTestId('edit-series-dialog')).toBeNull());
      } finally {
        searchSpy.mockRestore();
      }
    });

    it('discards stale out-of-order AniList search responses (both manual searches and initial open search)', async () => {
      const host = createMockPlatformHost({ latencyMs: 0 });
      const [series] = await host.anime.listSeries();
      expect(series).toBeDefined();
      await useAnimeStore.getState().loadSeries(host);

      const anilistMod = await import('../downloads/anilist');
      type AniListList = Awaited<ReturnType<typeof anilistMod.searchAniListMediaList>>;
      const makeDeferred = () => {
        let resolve!: (value: AniListList) => void;
        const promise = new Promise<AniListList>((res) => {
          resolve = res;
        });
        return { promise, resolve };
      };

      const initialOpen = makeDeferred();
      const slowOld = makeDeferred();
      const fastNew = makeDeferred();
      const slowBeforeClear = makeDeferred();

      const searchSpy = vi.spyOn(anilistMod, 'searchAniListMediaList').mockImplementation((query) => {
        if (query === 'SlowOldQuery') return slowOld.promise;
        if (query === 'FastNewQuery') return fastNew.promise;
        if (query === 'SlowBeforeClear') return slowBeforeClear.promise;
        return initialOpen.promise;
      });

      try {
        render(
          <HostProvider host={host}>
            <SeriesDetail seriesId={series!.id} />
          </HostProvider>,
        );

        fireEvent.click(await screen.findByTestId('edit-series-btn'));
        await screen.findByTestId('edit-series-dialog');

        const searchInput = screen.getByTestId('edit-series-search-input');
        const searchBtn = screen.getByTestId('edit-series-search-btn');

        // Start a slow search, then immediately switch to a fast search before either settles.
        fireEvent.change(searchInput, { target: { value: 'SlowOldQuery' } });
        fireEvent.click(searchBtn);

        fireEvent.change(searchInput, { target: { value: 'FastNewQuery' } });
        fireEvent.click(searchBtn);

        // FastNewQuery resolves first.
        await act(async () => {
          fastNew.resolve([
            {
              id: 20002,
              nativeTitle: '最新検索作品',
              romajiTitle: 'FastNewAnime',
              seasonYear: 2025,
            },
          ]);
          await Promise.resolve();
        });

        expect(await screen.findByTestId('edit-series-candidate-20002')).toHaveTextContent('最新検索作品');

        // Both the earlier slow search AND the initial open search resolve late — both MUST be ignored.
        await act(async () => {
          slowOld.resolve([
            {
              id: 20001,
              nativeTitle: '旧搜索结果作品',
              romajiTitle: 'OldStaleAnime',
              seasonYear: 2021,
            },
          ]);
          initialOpen.resolve([
            {
              id: 20000,
              nativeTitle: '初期検索作品',
              romajiTitle: 'InitialOpenAnime',
              seasonYear: 2020,
            },
          ]);
          await Promise.resolve();
        });

        expect(screen.getByTestId('edit-series-candidate-20002')).toHaveTextContent('最新検索作品');
        expect(screen.queryByTestId('edit-series-candidate-20001')).toBeNull();
        expect(screen.queryByTestId('edit-series-candidate-20000')).toBeNull();

        // Clearing the query while another slow search is in flight must also invalidate that slow search.
        fireEvent.change(searchInput, { target: { value: 'SlowBeforeClear' } });
        fireEvent.click(searchBtn);
        fireEvent.change(searchInput, { target: { value: '' } });
        fireEvent.click(searchBtn);

        await act(async () => {
          slowBeforeClear.resolve([
            {
              id: 20003,
              nativeTitle: '清空前旧结果',
              romajiTitle: 'StaleBeforeClear',
              seasonYear: 2019,
            },
          ]);
          await Promise.resolve();
        });

        expect(screen.queryByTestId('edit-series-candidate-20003')).toBeNull();
      } finally {
        searchSpy.mockRestore();
      }
    });
  });

  describe('autoFetchJimaku in-flight lock', () => {
    it('synchronously locks series-auto-jimaku-btn on rapid double-clicks, shows busy state, and unlocks on error for retry', async () => {
      const host = createMockPlatformHost({ latencyMs: 0 });
      await useAnimeStore.getState().loadSeries(host);

      type AutoTasks = Awaited<ReturnType<typeof host.anime.autoFetchJimaku>>;
      let resolveFirst!: (tasks: AutoTasks) => void;
      let rejectSecond!: (err: Error) => void;
      let call = 0;
      const autoSpy = vi.spyOn(host.anime, 'autoFetchJimaku').mockImplementation(() => {
        call += 1;
        if (call === 1) {
          return new Promise<AutoTasks>((res) => {
            resolveFirst = res;
          });
        }
        if (call === 2) {
          return new Promise<AutoTasks>((_res, rej) => {
            rejectSecond = rej;
          });
        }
        return Promise.resolve([]);
      });

      render(
        <HostProvider host={host}>
          <SeriesDetail seriesId="series-kotori" />
        </HostProvider>,
      );

      const btn = await screen.findByTestId('series-auto-jimaku-btn');
      expect(btn).toBeEnabled();
      expect(btn).toHaveTextContent('自动获取 Jimaku 字幕');

      // Rapid double-click within the same tick before React finishes disabling the button.
      fireEvent.click(btn);
      fireEvent.click(btn);

      expect(autoSpy).toHaveBeenCalledTimes(1);
      expect(autoSpy).toHaveBeenCalledWith('series-kotori');
      expect(btn).toBeDisabled();
      expect(btn).toHaveAttribute('aria-busy', 'true');
      expect(btn).toHaveTextContent('正在获取字幕…');

      // Third click while disabled is ignored.
      fireEvent.click(btn);
      expect(autoSpy).toHaveBeenCalledTimes(1);

      // Resolve first fetch -> button re-enables and snackbar reports task count.
      await act(async () => {
        resolveFirst([
          {
            id: 'dl-1',
            kind: 'jimaku-subtitle',
            source: { kind: 'http', url: 'https://example.invalid/1.ass' },
            title: 'ep1.ass',
            status: 'queued',
            progress: 0,
            downloadedBytes: 0,
            speedBps: 0,
            targetDir: '/tmp',
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
        await Promise.resolve();
      });

      await waitFor(() => expect(btn).toBeEnabled());
      expect(btn).not.toHaveAttribute('aria-busy');
      expect(btn).toHaveTextContent('自动获取 Jimaku 字幕');
      expect(useSnackbarStore.getState().queue.at(-1)?.text).toContain('1');

      // Failure unlocks cleanly so the user can retry.
      fireEvent.click(btn);
      expect(autoSpy).toHaveBeenCalledTimes(2);
      expect(btn).toBeDisabled();

      await act(async () => {
        rejectSecond(new Error('Jimaku 503'));
        await Promise.resolve();
      });

      await waitFor(() => expect(btn).toBeEnabled());
      expect(useSnackbarStore.getState().queue.at(-1)?.tone).toBe('error');
      expect(useSnackbarStore.getState().queue.at(-1)?.text).toContain('Jimaku 503');

      fireEvent.click(btn);
      await waitFor(() => expect(autoSpy).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(btn).toBeEnabled());
    });
  });

  describe('synchronous double-click locks on delete episode & edit series dialogs', () => {
    it('locks delete-episode-confirm-btn synchronously so same-frame double clicks call removeEpisode once without not-found errors', async () => {
      const host = createMockPlatformHost({ latencyMs: 0 });
      const [targetSeries] = await host.anime.listSeries();
      const [ep1, ep2] = await host.anime.listEpisodes(targetSeries!.id);
      await useAnimeStore.getState().loadSeries(host);

      const realRemove = host.anime.removeEpisode.bind(host.anime);
      let resolveFirst!: () => void;
      let rejectSecond!: (err: Error) => void;
      let call = 0;
      const removeSpy = vi.spyOn(host.anime, 'removeEpisode').mockImplementation((id, delFiles) => {
        call += 1;
        if (call === 1) {
          return new Promise<void>((res) => {
            resolveFirst = () => {
              void realRemove(id, delFiles).then(res);
            };
          });
        }
        if (call === 2) {
          return new Promise<void>((_res, rej) => {
            rejectSecond = rej;
          });
        }
        return realRemove(id, delFiles);
      });

      render(
        <HostProvider host={host}>
          <SeriesDetail seriesId={targetSeries!.id} />
        </HostProvider>,
      );

      fireEvent.click(await screen.findByTestId(`delete-episode-btn-${ep1!.id}`));
      const confirm = await screen.findByTestId('delete-episode-confirm-btn');
      const cancel = screen.getByTestId('delete-episode-cancel-btn');

      act(() => {
        fireEvent.click(confirm);
        fireEvent.click(confirm);
      });

      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(confirm).toBeDisabled();
      expect(confirm).toHaveAttribute('aria-busy', 'true');
      expect(cancel).toBeDisabled();

      // Escape cannot dismiss while delete is in flight.
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.getByTestId('delete-episode-dialog')).toBeInTheDocument();

      await act(async () => {
        resolveFirst();
        await Promise.resolve();
      });

      await waitFor(() => expect(screen.queryByTestId('delete-episode-dialog')).toBeNull());
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(useSnackbarStore.getState().queue).toHaveLength(1);
      expect(useSnackbarStore.getState().queue[0]?.tone).toBe('info');

      // Error unlocks confirm/cancel cleanly for retry on the next episode.
      fireEvent.click(await screen.findByTestId(`delete-episode-btn-${ep2!.id}`));
      const confirm2 = await screen.findByTestId('delete-episode-confirm-btn');
      act(() => {
        fireEvent.click(confirm2);
        fireEvent.click(confirm2);
      });
      expect(removeSpy).toHaveBeenCalledTimes(2);
      expect(confirm2).toBeDisabled();

      await act(async () => {
        rejectSecond(new Error('EBUSY'));
        await Promise.resolve();
      });
      await waitFor(() => expect(confirm2).toBeEnabled());
      expect(useSnackbarStore.getState().queue.at(-1)?.tone).toBe('error');

      fireEvent.click(confirm2);
      await waitFor(() => expect(screen.queryByTestId('delete-episode-dialog')).toBeNull());
      expect(removeSpy).toHaveBeenCalledTimes(3);
    });

    it('locks edit-series-save-btn synchronously so same-frame double clicks call updateSeries once and error unlocks retry', async () => {
      const host = createMockPlatformHost({ latencyMs: 0 });
      const [series] = await host.anime.listSeries();
      await useAnimeStore.getState().loadSeries(host);

      const realUpdate = host.anime.updateSeries.bind(host.anime);
      let resolveFirst!: () => void;
      let rejectSecond!: (err: Error) => void;
      let call = 0;
      const updateSpy = vi.spyOn(host.anime, 'updateSeries').mockImplementation((id, patch) => {
        call += 1;
        if (call === 1) {
          return new Promise((res) => {
            resolveFirst = () => {
              void realUpdate(id, patch).then(res);
            };
          });
        }
        if (call === 2) {
          return new Promise((_res, rej) => {
            rejectSecond = rej;
          });
        }
        return realUpdate(id, patch);
      });

      render(
        <HostProvider host={host}>
          <SeriesDetail seriesId={series!.id} />
        </HostProvider>,
      );

      fireEvent.click(await screen.findByTestId('edit-series-btn'));
      await screen.findByTestId('edit-series-dialog');
      fireEvent.change(screen.getByTestId('edit-series-title-input'), { target: { value: 'ことりの約束（新装版）' } });

      const saveBtn = screen.getByTestId('edit-series-save-btn');
      const cancelBtn = screen.getByTestId('edit-series-cancel-btn');
      act(() => {
        fireEvent.click(saveBtn);
        fireEvent.click(saveBtn);
      });

      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(saveBtn).toBeDisabled();
      expect(saveBtn).toHaveAttribute('aria-busy', 'true');
      expect(cancelBtn).toBeDisabled();

      // Escape cannot close while saving is in flight.
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.getByTestId('edit-series-dialog')).toBeInTheDocument();

      await act(async () => {
        resolveFirst();
        await Promise.resolve();
      });

      await waitFor(() => expect(screen.queryByTestId('edit-series-dialog')).toBeNull());
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(useSnackbarStore.getState().queue).toHaveLength(1);

      // Reopen and verify error unlocks save & cancel for retry.
      fireEvent.click(screen.getByTestId('edit-series-btn'));
      await screen.findByTestId('edit-series-dialog');
      fireEvent.change(screen.getByTestId('edit-series-title-input'), { target: { value: 'ことりの約束（再試行）' } });
      const saveBtn2 = screen.getByTestId('edit-series-save-btn');
      act(() => {
        fireEvent.click(saveBtn2);
        fireEvent.click(saveBtn2);
      });
      expect(updateSpy).toHaveBeenCalledTimes(2);
      expect(saveBtn2).toBeDisabled();

      await act(async () => {
        rejectSecond(new Error('SQLITE_BUSY'));
        await Promise.resolve();
      });
      await waitFor(() => expect(saveBtn2).toBeEnabled());
      expect(screen.getByText('SQLITE_BUSY')).toBeInTheDocument();

      fireEvent.click(saveBtn2);
      await waitFor(() => expect(screen.queryByTestId('edit-series-dialog')).toBeNull());
      expect(updateSpy).toHaveBeenCalledTimes(3);
    });
  });
});
