import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRouteStore } from '../../app/routes';
import { HostProvider } from '../../host/HostContext';
import { createMockPlatformHost } from '../../host/mock-host';
import { useSnackbarStore } from '../../stores/snackbar';
import { useAiCacheStore } from '../ai-cache/useAiCacheStore';
import { AnimePage } from './AnimePage';
import { ImportSeriesDialog } from './ImportSeriesDialog';
import { SeriesDetail } from './SeriesDetail';
import { useAnimeStore } from './useAnimeStore';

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
});
