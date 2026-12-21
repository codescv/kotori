import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnimeEpisode, DownloadTask, SubtitleTrack } from '@kotori/core';
import { DEFAULT_SETTINGS } from '../../../app/default-settings';
import { HostProvider } from '../../../host/HostContext';
import { createTranslator } from '../../../i18n';
import { useSettingsStore } from '../../../stores/settings';
import { useSnackbarStore } from '../../../stores/snackbar';
import { renderWithHost, resetStores } from '../../../test/utils';
import { formatSubtitleTrackLabel, SubtitleTrackMenu } from './SubtitleTrackMenu';

const tZh = createTranslator('zh-CN');
const tEn = createTranslator('en');
const tJa = createTranslator('ja');

const EPISODE: AnimeEpisode = {
  id: 'ep-1',
  seriesId: 'sr-1',
  title: '第1話',
  fileName: '[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].mkv',
  filePath: '/anime/frieren/ep01.mkv',
  container: 'mkv',
  sizeBytes: 1024,
  parsedName: { raw: '[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].mkv', title: 'Sousou no Frieren', episode: 1, isBatch: false },
  mediaUrl: '/media/ep-1',
  subtitleTracks: [
    {
      id: 'tr-vtt',
      episodeId: 'ep-1',
      origin: 'external',
      format: 'vtt',
      label: 'JA (vtt)',
      language: 'ja',
      filePath: '/anime/frieren/ep01.ja.vtt',
      isDefault: true,
      delayMs: 0,
    },
    {
      id: 'tr-srt',
      episodeId: 'ep-1',
      origin: 'external',
      format: 'srt',
      label: 'JA (srt)',
      language: 'ja',
      filePath: '/anime/frieren/ep01.ja.srt',
      isDefault: false,
      delayMs: 0,
    },
  ],
};

describe('SubtitleTrackMenu · formatSubtitleTrackLabel & furigana mode switcher', () => {
  beforeEach(() => {
    resetStores();
    useSettingsStore.setState({ settings: DEFAULT_SETTINGS });
  });

  it('formats .ja.vtt and sidecar tracks cleanly without redundant format suffixes', () => {
    const vttTrack: SubtitleTrack = EPISODE.subtitleTracks[0]!;
    expect(formatSubtitleTrackLabel(vttTrack, EPISODE, tZh)).toBe('日语 · VTT · 外挂');
    expect(formatSubtitleTrackLabel(vttTrack, EPISODE, tEn)).toBe('Japanese · VTT · External');
    expect(formatSubtitleTrackLabel(vttTrack, EPISODE, tJa)).toBe('日本語 · VTT · 外部');

    expect(
      formatSubtitleTrackLabel({ ...vttTrack, label: 'JA (VTT)' }, EPISODE, tZh),
    ).toBe('日语 · VTT · 外挂');
    expect(
      formatSubtitleTrackLabel(
        { ...vttTrack, label: '[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].ja.vtt' },
        EPISODE,
        tZh,
      ),
    ).toBe('日语 · VTT · 外挂');
    const { language: _lang, ...untaggedBase } = vttTrack;
    expect(
      formatSubtitleTrackLabel(
        { ...untaggedBase, format: 'srt', label: 'External (srt)' },
        EPISODE,
        tZh,
      ),
    ).toBe('SRT · 外挂');
    expect(
      formatSubtitleTrackLabel(
        { ...vttTrack, format: 'srt', language: 'ja', label: 'JA ja-proofread (srt)' },
        EPISODE,
        tZh,
      ),
    ).toBe('日语 · SRT · 外挂 · ja-proofread');
  });

  it('renders a compact furigana mode switcher bound to settings.anime.furiganaMode', async () => {
    const { host } = renderWithHost(
      <SubtitleTrackMenu
        episode={EPISODE}
        trackId="tr-vtt"
        secondaryTrackId={undefined}
        onSelectTrack={vi.fn()}
        onSelectSecondaryTrack={vi.fn()}
        onTracksChanged={vi.fn()}
        t={tZh}
      />,
    );

    // Open the track menu
    fireEvent.click(screen.getByRole('button', { name: tZh('player.tracks') }));
    const row = screen.getByTestId('track-furigana-mode');
    expect(within(row).getByText(tZh('player.furigana'))).toBeInTheDocument();

    const btnAll = screen.getByTestId('track-furigana-all');
    const btnTap = screen.getByTestId('track-furigana-tap');
    const btnOff = screen.getByTestId('track-furigana-off');
    expect(btnAll).toHaveAttribute('aria-checked', 'true');
    expect(btnTap).toHaveAttribute('aria-checked', 'false');
    expect(btnOff).toHaveAttribute('aria-checked', 'false');

    // Switch to 'tap' — menu stays open and settings persist to host
    fireEvent.click(btnTap);
    await waitFor(() => expect(useSettingsStore.getState().settings.anime.furiganaMode).toBe('tap'));
    expect(btnTap).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect((await host.settings.get()).anime.furiganaMode).toBe('tap');

    // Switch to 'off'
    fireEvent.click(btnOff);
    await waitFor(() => expect(useSettingsStore.getState().settings.anime.furiganaMode).toBe('off'));
    expect(btnOff).toHaveAttribute('aria-checked', 'true');
    expect((await host.settings.get()).anime.furiganaMode).toBe('off');
  });

  it('locks auto-fetch Jimaku menu item while in flight and unlocks on settle or error', async () => {
    const { host } = renderWithHost(
      <SubtitleTrackMenu
        episode={EPISODE}
        trackId="tr-vtt"
        secondaryTrackId={undefined}
        onSelectTrack={vi.fn()}
        onSelectSecondaryTrack={vi.fn()}
        onTracksChanged={vi.fn()}
        t={tZh}
      />,
    );

    let resolveFirst!: (tasks: readonly DownloadTask[]) => void;
    let rejectSecond!: (err: Error) => void;
    let calls = 0;
    const autoSpy = vi.spyOn(host.anime, 'autoFetchJimaku').mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<readonly DownloadTask[]>((res) => {
          resolveFirst = res;
        });
      }
      return new Promise<readonly DownloadTask[]>((_res, rej) => {
        rejectSecond = rej;
      });
    });

    const trigger = screen.getByRole('button', { name: tZh('player.tracks') });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('track-auto-jimaku'));
    expect(autoSpy).toHaveBeenCalledTimes(1);
    expect(autoSpy).toHaveBeenCalledWith(EPISODE.seriesId);

    // Reopening menu while in-flight shows disabled/busy item and ignores clicks.
    fireEvent.click(trigger);
    const busyItem = screen.getByTestId('track-auto-jimaku');
    expect(busyItem).toBeDisabled();
    expect(busyItem).toHaveAttribute('aria-busy', 'true');
    expect(busyItem).toHaveTextContent(tZh('anime.series.autoJimakuFetching'));
    fireEvent.click(busyItem);
    expect(autoSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst([]);
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByTestId('track-auto-jimaku')).toBeEnabled());
    expect(screen.getByTestId('track-auto-jimaku')).toHaveTextContent(tZh('player.autoJimaku'));

    // Error unlocks cleanly as well.
    fireEvent.click(screen.getByTestId('track-auto-jimaku'));
    expect(autoSpy).toHaveBeenCalledTimes(2);
    await act(async () => {
      rejectSecond(new Error('network down'));
      await Promise.resolve();
    });
    expect(useSnackbarStore.getState().queue.at(-1)?.tone).toBe('error');
    fireEvent.click(trigger);
    expect(screen.getByTestId('track-auto-jimaku')).toBeEnabled();
  });

  it('synchronously locks add-subtitle import button on rapid double-clicks, blocks dismiss while busy, and unlocks on error for retry', async () => {
    const onTracksChanged = vi.fn();
    const { host } = renderWithHost(
      <SubtitleTrackMenu
        episode={EPISODE}
        trackId="tr-vtt"
        secondaryTrackId={undefined}
        onSelectTrack={vi.fn()}
        onSelectSecondaryTrack={vi.fn()}
        onTracksChanged={onTracksChanged}
        t={tZh}
      />,
    );

    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: (track: SubtitleTrack) => void;
    let calls = 0;
    const addSpy = vi.spyOn(host.anime, 'addSubtitleTrack').mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<SubtitleTrack>((_res, rej) => {
          rejectFirst = rej;
        });
      }
      return new Promise<SubtitleTrack>((res) => {
        resolveSecond = res;
      });
    });

    // Open menu -> Add subtitle file dialog -> browse to Anime/Natsuzora Diary/01.ja.ass
    fireEvent.click(screen.getByRole('button', { name: tZh('player.tracks') }));
    fireEvent.click(screen.getByTestId('track-add-file'));
    const dialog = await screen.findByTestId('add-subtitle-dialog');
    expect(dialog).toBeInTheDocument();

    const animeDir = await within(dialog).findByRole('button', { name: /Anime/ });
    fireEvent.doubleClick(animeDir);
    const showDir = await within(dialog).findByRole('button', { name: /Natsuzora Diary/ });
    fireEvent.doubleClick(showDir);
    const subFile = await within(dialog).findByRole('button', { name: /\.ja\.ass/ });
    fireEvent.click(subFile);

    const confirmBtn = screen.getByTestId('add-subtitle-confirm-btn');
    const cancelBtn = screen.getByTestId('add-subtitle-cancel-btn');
    expect(confirmBtn).toBeEnabled();
    expect(confirmBtn).toHaveTextContent(tZh('common.import'));

    // Rapid double-click within the same tick -> only one addSubtitleTrack call.
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(confirmBtn).toBeDisabled();
    expect(confirmBtn).toHaveAttribute('aria-busy', 'true');
    expect(confirmBtn).toHaveTextContent(tZh('common.importing'));
    expect(cancelBtn).toBeDisabled();

    // Escape must not dismiss while import is in flight.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('add-subtitle-dialog')).toBeInTheDocument();

    // First attempt fails -> error snackbar, dialog stays open with buttons unlocked for retry.
    await act(async () => {
      rejectFirst(new Error('parse failed'));
      await Promise.resolve();
    });

    await waitFor(() => expect(confirmBtn).toBeEnabled());
    expect(cancelBtn).toBeEnabled();
    expect(confirmBtn).not.toHaveAttribute('aria-busy');
    expect(confirmBtn).toHaveTextContent(tZh('common.import'));
    expect(useSnackbarStore.getState().queue.at(-1)?.tone).toBe('error');
    expect(onTracksChanged).not.toHaveBeenCalled();

    // Retry with rapid double-click -> still fires only once, then closes cleanly on success.
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(addSpy).toHaveBeenCalledTimes(2);
    expect(confirmBtn).toBeDisabled();

    const importedTrack: SubtitleTrack = {
      id: 'tr-imported-1',
      episodeId: EPISODE.id,
      origin: 'imported',
      format: 'ass',
      label: '01.ja.ass',
      language: 'ja',
      filePath: '/tmp/01.ja.ass',
      isDefault: false,
      delayMs: 0,
    };
    await act(async () => {
      resolveSecond(importedTrack);
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.queryByTestId('add-subtitle-dialog')).toBeNull());
    expect(onTracksChanged).toHaveBeenCalledTimes(1);
    expect(onTracksChanged).toHaveBeenCalledWith({ primary: 'tr-imported-1' });
  });

  it('discards stale add-subtitle completion if the active episode changes while importing', async () => {
    const onTracksChanged = vi.fn();
    const { host, rerender } = renderWithHost(
      <SubtitleTrackMenu
        episode={EPISODE}
        trackId="tr-vtt"
        secondaryTrackId={undefined}
        onSelectTrack={vi.fn()}
        onSelectSecondaryTrack={vi.fn()}
        onTracksChanged={onTracksChanged}
        t={tZh}
      />,
    );

    let resolveImport!: (track: SubtitleTrack) => void;
    vi.spyOn(host.anime, 'addSubtitleTrack').mockImplementation(
      () =>
        new Promise<SubtitleTrack>((res) => {
          resolveImport = res;
        }),
    );

    fireEvent.click(screen.getByRole('button', { name: tZh('player.tracks') }));
    fireEvent.click(screen.getByTestId('track-add-file'));
    const dialog = await screen.findByTestId('add-subtitle-dialog');
    fireEvent.doubleClick(await within(dialog).findByRole('button', { name: /Anime/ }));
    fireEvent.doubleClick(await within(dialog).findByRole('button', { name: /Natsuzora Diary/ }));
    fireEvent.click(await within(dialog).findByRole('button', { name: /\.ja\.ass/ }));
    fireEvent.click(screen.getByTestId('add-subtitle-confirm-btn'));

    // Switch to episode 2 while episode 1 import is still in flight.
    rerender(
      <HostProvider host={host}>
        <SubtitleTrackMenu
          episode={{ ...EPISODE, id: 'ep-2', title: '第2話' }}
          trackId="tr-vtt"
          secondaryTrackId={undefined}
          onSelectTrack={vi.fn()}
          onSelectSecondaryTrack={vi.fn()}
          onTracksChanged={onTracksChanged}
          t={tZh}
        />
      </HostProvider>,
    );
    expect(screen.queryByTestId('add-subtitle-dialog')).toBeNull();

    await act(async () => {
      resolveImport({
        id: 'tr-stale',
        episodeId: 'ep-1',
        origin: 'imported',
        format: 'ass',
        label: '01.ja.ass',
        language: 'ja',
        isDefault: false,
        delayMs: 0,
      });
      await Promise.resolve();
    });

    expect(onTracksChanged).not.toHaveBeenCalled();
  });
});
