import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DownloadRequest, JimakuEntry, JimakuFile, NyaaTorrentItem } from '@kotori/core';
import { HostProvider } from '../../host/HostContext';
import { createMockPlatformHost, type MockPlatformHost } from '../../host/mock-host';
import { NyaaSearch } from './NyaaSearch';
import { useDownloadsStore } from './useDownloadsStore';

const baseCss = readFileSync(resolve(import.meta.dirname, '../../theme/styles.css'), 'utf8');

function setup(opts: Parameters<typeof createMockPlatformHost>[0] = {}): MockPlatformHost {
  const host = createMockPlatformHost({ latencyMs: 0, ...opts });
  render(
    <HostProvider host={host}>
      <NyaaSearch />
    </HostProvider>,
  );
  return host;
}

const searchDirect = async (q: string): Promise<HTMLElement[]> => {
  fireEvent.click(screen.getByRole('radio', { name: '直接搜种子' }));
  fireEvent.change(screen.getByLabelText('搜索 Nyaa（如：Frieren 1080p）'), { target: { value: q } });
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  return screen.findAllByTestId('nyaa-result');
};

beforeEach(() => useDownloadsStore.getState().reset());
afterEach(() => cleanup());

describe('NyaaSearch', () => {
  it('separates browse mode segmented control from series sort bar and adapts search placeholder per mode', () => {
    setup();

    const modeBar = screen.getByTestId('nyaa-mode-bar');
    const modeGroup = within(modeBar).getByRole('radiogroup', { name: '浏览模式' });
    const seriesRadio = within(modeGroup).getByRole('radio', { name: '番剧系列探索' });
    const directRadio = within(modeGroup).getByRole('radio', { name: '直接搜种子' });
    expect(seriesRadio).toHaveAttribute('aria-checked', 'true');
    expect(directRadio).toHaveAttribute('aria-checked', 'false');

    // Discovery mode shows anime-oriented placeholder & secondary series sort bar
    expect(screen.getByLabelText('搜索番剧（如：芙莉莲、孤独摇滚）')).toBeInTheDocument();
    expect(screen.queryByLabelText('搜索 Nyaa（如：Frieren 1080p）')).not.toBeInTheDocument();

    const sortBar = screen.getByTestId('nyaa-series-sort-bar');
    const byPopularity = within(sortBar).getByRole('button', { name: '按热度' });
    const byScore = within(sortBar).getByRole('button', { name: '评分最高' });
    expect(byPopularity).toHaveAttribute('aria-pressed', 'true');
    expect(byScore).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(byScore);
    expect(byScore).toHaveAttribute('aria-pressed', 'true');
    expect(byPopularity).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getAllByTestId('anime-series-card')[0]).toHaveTextContent('葬送のフリーレン');

    // Switching to direct mode updates search placeholder to torrent format and hides series sort bar
    fireEvent.click(directRadio);
    expect(directRadio).toHaveAttribute('aria-checked', 'true');
    expect(seriesRadio).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByLabelText('搜索 Nyaa（如：Frieren 1080p）')).toBeInTheDocument();
    expect(screen.queryByLabelText('搜索番剧（如：芙莉莲、孤独摇滚）')).not.toBeInTheDocument();
    expect(screen.queryByTestId('nyaa-series-sort-bar')).not.toBeInTheDocument();

    // Switching back restores discovery placeholder & sort bar
    fireEvent.click(seriesRadio);
    expect(screen.getByLabelText('搜索番剧（如：芙莉莲、孤独摇滚）')).toBeInTheDocument();
    expect(screen.getByTestId('nyaa-series-sort-bar')).toBeInTheDocument();
  });

  it('uses outlined vector icons and unified unselected foreground weight on nyaa-mode-bar', () => {
    setup();

    const modeBar = screen.getByTestId('nyaa-mode-bar');
    const seriesRadio = within(modeBar).getByRole('radio', { name: '番剧系列探索' });
    const directRadio = within(modeBar).getByRole('radio', { name: '直接搜种子' });

    // Default state: series selected (check) + direct unselected (outlined magnet with hollow subpaths)
    const seriesSvg = seriesRadio.querySelector('svg.k-icon');
    const directSvg = directRadio.querySelector('svg.k-icon');
    expect(seriesSvg).toHaveAttribute('width', '18');
    expect(seriesSvg).toHaveAttribute('height', '18');
    expect(directSvg).toHaveAttribute('width', '18');
    expect(directSvg).toHaveAttribute('height', '18');

    const magnetD = directSvg?.querySelector('path')?.getAttribute('d') ?? '';
    // Outlined horseshoe magnet includes outer shell + hollow pole cap cutouts + hollow U-arch interior
    expect(magnetD).toContain('a7.2 7.2');
    expect(magnetD).toContain('a4.8 4.8');

    // Switched state: direct selected (check) + series unselected (outlined movie with hollow frame cutout)
    fireEvent.click(directRadio);
    const seriesUnselectedD = seriesRadio.querySelector('svg.k-icon path')?.getAttribute('d') ?? '';
    expect(seriesUnselectedD).toContain('M4 6.47L5.76 10H20v8H4V6.47');

    // Unselected segmented items use muted on-surface-variant foreground matching sibling controls
    expect(baseCss).toMatch(/\.k-segmented__item\s*\{[^}]*color:\s*var\(--md-sys-color-on-surface-variant\);/s);
    expect(baseCss).toMatch(/\.k-segmented__item\.is-selected\s*\{[^}]*color:\s*var\(--md-sys-color-on-secondary-container\);/s);
  });

  it('Stage 1 -> Stage 2: searches Bocchi series list, opens Series Detail, and ranks [Judas] Bocchi the Rock! #1', async () => {
    const host = setup({ settings: { anime: { jimakuApiKey: 'jk' } } });
    const spy = vi.spyOn(host.downloads, 'searchNyaa');

    // Stage 1: Search for 'bocchi' -> narrows from 12 trending cards to 2 matching Bocchi series cards
    expect(screen.getAllByTestId('anime-series-card')).toHaveLength(12);
    fireEvent.change(screen.getByLabelText('搜索番剧（如：芙莉莲、孤独摇滚）'), { target: { value: 'bocchi' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));

    await screen.findByText('匹配 2 部番剧');
    const seriesCards = screen.getAllByTestId('anime-series-card');
    expect(seriesCards).toHaveLength(2);
    expect(seriesCards[0]).toHaveTextContent('ぼっち・ざ・ろっく！');
    expect(seriesCards[0]).toHaveTextContent('Bocchi the Rock!');
    expect(seriesCards[0]).toHaveTextContent('★ 87%');

    // Stage 2: Click the Bocchi series card -> opens Series Detail and searches Nyaa across aliases with category 1_0
    fireEvent.click(seriesCards[0] as HTMLElement);
    const detailBanner = await screen.findByTestId('series-detail-banner');
    expect(detailBanner).toHaveTextContent('CloverWorks');
    expect(detailBanner).toHaveTextContent('孤独摇滚！');

    const rows = await screen.findAllByTestId('nyaa-result');
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ query: 'Bocchi the Rock!', category: '1_0' }));
    expect(rows[0]).toHaveTextContent('[Judas] Bocchi the Rock! (Season 1) [BD 1080p][HEVC x265 10bit][Multi-Subs] (Batch)');

    // Filter by Batch only
    fireEvent.click(screen.getByRole('button', { name: '仅合集' }));
    const batchRows = screen.getAllByTestId('nyaa-result');
    expect(batchRows.length).toBe(5);
    expect(batchRows[0]).toHaveTextContent('[Judas] Bocchi the Rock!');

    // Compact viewport: category / trust / sort rows are collapsed behind one toggle chip.
    expect(screen.queryByRole('button', { name: '仅可信' })).toBeNull();
    expect(screen.queryByRole('button', { name: '多语/英译' })).toBeNull();
    const filtersToggle = screen.getByTestId('nyaa-filters-toggle');
    expect(filtersToggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(filtersToggle);
    expect(filtersToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: '仅可信' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '多语/英译' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '按体积' }));
    expect(screen.getByTestId('nyaa-filters-toggle')).toHaveTextContent('筛选与排序 (1)');

    // Switch to integrated Jimaku Subtitles tab inside Series Detail
    fireEvent.click(screen.getByRole('button', { name: /日语字幕 Jimaku/ }));
    const subFiles = await screen.findAllByTestId('series-jimaku-file');
    expect(subFiles.length).toBeGreaterThan(0);

    // Return to Series List
    fireEvent.click(screen.getByTestId('back-to-series-list'));
    expect(await screen.findAllByTestId('anime-series-card')).toHaveLength(seriesCards.length);
  });

  it('renders direct torrent results with parsed episode, seeders and size', async () => {
    const host = setup();
    const spy = vi.spyOn(host.downloads, 'searchNyaa');
    const rows = await searchDirect('Frieren');
    expect(rows).toHaveLength(12);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ query: 'Frieren', category: '1_0', filter: 'none' }));
    expect(rows[0]).toHaveTextContent('[SubsPlease] Frieren - 12');
    expect(rows[0]).toHaveTextContent('第 12 集');
    expect(rows[0]).toHaveTextContent('▲ 480');
    expect(rows[11]).toHaveTextContent('合集 1–12');
  });

  it('filter chips re-run the search', async () => {
    const host = setup();
    await searchDirect('Frieren');
    const spy = vi.spyOn(host.downloads, 'searchNyaa');
    fireEvent.click(screen.getByRole('button', { name: '仅可信' }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith(expect.objectContaining({ filter: 'trusted-only' })));
    await waitFor(() => expect(screen.getAllByTestId('nyaa-result')).toHaveLength(9));
  });

  it('sort chips reorder results client-side by seeders, date, size and downloads', async () => {
    setup();
    await searchDirect('Frieren');
    fireEvent.click(screen.getByRole('button', { name: '按体积' }));
    expect(screen.getAllByTestId('nyaa-result')[0]).toHaveTextContent('14.2 GiB');

    fireEvent.click(screen.getByRole('button', { name: '按完成量' }));
    expect(screen.getAllByTestId('nyaa-result')[0]).toHaveTextContent('✓ 9400');

    fireEvent.click(screen.getByRole('button', { name: '按时间' }));
    expect(screen.getAllByTestId('nyaa-result')[0]).toHaveTextContent('[Kotori-Raws] Frieren - 11');

    fireEvent.click(screen.getByRole('button', { name: '按做种' }));
    expect(screen.getAllByTestId('nyaa-result')[0]).toHaveTextContent('▲ 480');
  });

  it('1-click download starts a torrent task with the nyaa item as source', async () => {
    const host = setup();
    const start = vi.spyOn(host.downloads, 'start');
    const rows = await searchDirect('Frieren');
    const first = rows[0];
    if (!first) throw new Error('no rows');
    fireEvent.click(first.querySelector('button') as HTMLButtonElement);
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const req = start.mock.calls[0]?.[0] as DownloadRequest;
    expect(req.autoImport).toBe(true);
    expect(req.source.kind).toBe('torrent');
    if (req.source.kind !== 'torrent') throw new Error('unreachable');
    expect(req.source.infoHash).toMatch(/^[0-9a-f]{40}$/);
    expect(req.source.magnet).toMatch(/^magnet:\?xt=urn:btih:/);
    expect(req.source.torrentUrl).toMatch(/\.torrent$/);
    expect(req.source.nyaa?.title).toContain('Frieren - 12');
    await waitFor(() =>
      expect([...useDownloadsStore.getState().tasks.values()].some((t) => t.title.includes('Frieren - 12'))).toBe(true),
    );
    await host.dispose();
  });

  it('without a torrent engine offers "open magnet externally"', async () => {
    const host = setup({ capabilities: { torrent: false } });
    const open = vi.spyOn(host.files, 'openExternal');
    await searchDirect('Frieren');
    expect(screen.queryByRole('button', { name: '下载' })).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: '用外部应用打开磁力链接' })[0] as HTMLElement);
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/^magnet:\?xt=urn:btih:/));
  });

  it('discards stale out-of-order torrent and Jimaku responses when rapidly switching series', async () => {
    const host = setup({ settings: { anime: { jimakuApiKey: 'jk' } } });

    interface Deferred<T> {
      promise: Promise<T>;
      resolve: (value: T) => void;
      reject: (err: unknown) => void;
    }
    const deferred = <T,>(): Deferred<T> => {
      let resolve!: (value: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const makeItem = (title: string, hashChar: string): NyaaTorrentItem => ({
      title,
      infoHash: hashChar.repeat(40),
      magnet: `magnet:?xt=urn:btih:${hashChar.repeat(40)}`,
      torrentUrl: `https://nyaa.si/download/${hashChar}.torrent`,
      pageUrl: `https://nyaa.si/view/${hashChar}`,
      categoryId: '1_2',
      sizeText: '1.2 GiB',
      sizeBytes: 1_200_000_000,
      seeders: 120,
      leechers: 4,
      downloads: 500,
      publishedAt: 1_700_000_000_000,
      trusted: true,
      remake: false,
      parsedName: { raw: title, title, episode: 1, isBatch: false },
    });

    const slowNyaaA: Deferred<readonly NyaaTorrentItem[]>[] = [];
    const fastNyaaB: Deferred<readonly NyaaTorrentItem[]>[] = [];
    vi.spyOn(host.downloads, 'searchNyaa').mockImplementation((q) => {
      const d = deferred<readonly NyaaTorrentItem[]>();
      if (/bocchi|ぼっち/i.test(q.query)) slowNyaaA.push(d);
      else fastNyaaB.push(d);
      return d.promise;
    });

    const slowJimakuA = deferred<readonly JimakuEntry[]>();
    const fastJimakuB = deferred<readonly JimakuEntry[]>();
    vi.spyOn(host.downloads, 'searchJimaku').mockImplementation((q) => {
      if (q.anilistId === 130003) return slowJimakuA.promise;
      return fastJimakuB.promise;
    });

    const slowFilesA = deferred<readonly JimakuFile[]>();
    const fastFilesB = deferred<readonly JimakuFile[]>();
    vi.spyOn(host.downloads, 'listJimakuFiles').mockImplementation((id) =>
      id === 1001 ? slowFilesA.promise : fastFilesB.promise,
    );

    const cardA = screen.getAllByTestId('anime-series-card').find((c) => c.textContent?.includes('ぼっち・ざ・ろっく！'))!;

    // 1. Open Series A (requests remain pending), then immediately return to list.
    fireEvent.click(cardA);
    expect(screen.getByTestId('series-detail-banner')).toHaveTextContent('ぼっち・ざ・ろっく！');
    fireEvent.click(screen.getByTestId('back-to-series-list'));
    // Leaving Stage 2 clears loading so Stage 1 search stays usable.
    expect(screen.getByRole('button', { name: '搜索' })).not.toBeDisabled();

    // 2. Open Series B (re-queried from the newly mounted Stage 1 list) and resolve B's torrents + Jimaku files first.
    const cardB = screen.getAllByTestId('anime-series-card').find((c) => c.textContent?.includes('葬送のフリーレン'))!;
    fireEvent.click(cardB);
    expect(screen.getByTestId('series-detail-banner')).toHaveTextContent('葬送のフリーレン');
    expect(fastNyaaB.length).toBeGreaterThan(0);

    const flags = { anime: true, unverified: false, external: false, movie: false, adult: false } as const;
    await act(async () => {
      for (const d of fastNyaaB) d.resolve([makeItem('[SubsPlease] Frieren - 01 (1080p).mkv', 'b')]);
      fastJimakuB.resolve([{ id: 2002, name: 'Sousou no Frieren', japaneseName: '葬送のフリーレン', flags }]);
      await Promise.resolve();
      fastFilesB.resolve([
        {
          entryId: 2002,
          name: 'Frieren_01.ja.ass',
          url: 'https://jimaku.cc/frieren_01.ass',
          sizeBytes: 42_000,
          lastModifiedAt: 1_700_000_000_000,
          extension: 'ass',
          isTextSubtitle: true,
          episode: 1,
        },
      ]);
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getAllByTestId('nyaa-result')).toHaveLength(1));
    expect(screen.getAllByTestId('nyaa-result')[0]).toHaveTextContent('[SubsPlease] Frieren - 01');

    // 3. Now let the slower Series A responses arrive late — they MUST be discarded.
    await act(async () => {
      for (const d of slowNyaaA) d.resolve([makeItem('[Judas] Bocchi the Rock! (STALE)', 'a')]);
      slowJimakuA.resolve([{ id: 1001, name: 'Bocchi the Rock!', japaneseName: 'ぼっち・ざ・ろっく！', flags }]);
      await Promise.resolve();
      slowFilesA.resolve([
        {
          entryId: 1001,
          name: 'Bocchi_01_STALE.ja.ass',
          url: 'https://jimaku.cc/bocchi_01.ass',
          sizeBytes: 31_000,
          lastModifiedAt: 1_700_000_000_000,
          extension: 'ass',
          isTextSubtitle: true,
          episode: 1,
        },
      ]);
      await Promise.resolve();
    });

    expect(screen.getByTestId('series-detail-banner')).toHaveTextContent('葬送のフリーレン');
    expect(screen.getAllByTestId('nyaa-result')).toHaveLength(1);
    expect(screen.getAllByTestId('nyaa-result')[0]).toHaveTextContent('[SubsPlease] Frieren - 01');
    expect(screen.queryByText(/Bocchi the Rock! \(STALE\)/)).toBeNull();

    // Switch to integrated Jimaku Subtitles tab and confirm only Series B's subtitle is displayed.
    fireEvent.click(screen.getByRole('button', { name: /日语字幕 Jimaku/ }));
    const subFiles = await screen.findAllByTestId('series-jimaku-file');
    expect(subFiles).toHaveLength(1);
    expect(subFiles[0]).toHaveTextContent('Frieren_01.ja.ass');
    expect(screen.queryByText(/Bocchi_01_STALE/)).toBeNull();
  });

  it('prevents duplicate torrent and integrated subtitle download tasks on rapid double-click and unlocks on error', async () => {
    const host = setup({ settings: { anime: { jimakuApiKey: 'jk' } } });
    const realStart = host.downloads.start.bind(host.downloads);
    const pendingResolvers: Array<() => Promise<void>> = [];
    let failNext = false;

    const startSpy = vi.spyOn(host.downloads, 'start').mockImplementation((req) => {
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error('start failed'));
      }
      return new Promise((resolve) => {
        pendingResolvers.push(async () => {
          resolve(await realStart(req));
        });
      });
    });

    // Open a series detail to test both torrent and integrated Jimaku subtitle download locks.
    fireEvent.click(screen.getAllByTestId('anime-series-card')[0] as HTMLElement);
    const torrentRows = await screen.findAllByTestId('nyaa-result');
    const torrentBtn0 = within(torrentRows[0] as HTMLElement).getByRole('button', { name: '下载' });
    const torrentBtn1 = within(torrentRows[1] as HTMLElement).getByRole('button', { name: '下载' });

    fireEvent.click(torrentBtn0);
    fireEvent.click(torrentBtn0);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(torrentBtn0).toBeDisabled();
    expect(torrentBtn0).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      await pendingResolvers.shift()?.();
    });
    expect(torrentBtn0).toBeDisabled();
    expect(torrentBtn0).not.toHaveAttribute('aria-busy');

    // Failed torrent start unlocks button for retry.
    failNext = true;
    fireEvent.click(torrentBtn1);
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(torrentBtn1).not.toBeDisabled());

    // Switch to integrated Jimaku Subtitles tab and verify rapid double-click lock.
    fireEvent.click(screen.getByRole('button', { name: /日语字幕 Jimaku/ }));
    const subRows = await screen.findAllByTestId('series-jimaku-file');
    const subBtn = within(subRows[0] as HTMLElement).getByRole('button', { name: '下载' });

    fireEvent.click(subBtn);
    fireEvent.click(subBtn);
    expect(startSpy).toHaveBeenCalledTimes(3);
    expect(subBtn).toBeDisabled();
    expect(subBtn).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      await pendingResolvers.shift()?.();
    });
    expect(subBtn).toBeDisabled();
    expect(subBtn).not.toHaveAttribute('aria-busy');
    expect(useDownloadsStore.getState().tasks.size).toBe(2);
    await host.dispose();
  });
});
