import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DownloadRequest, JimakuFile } from '@kotori/core';
import { HostProvider } from '../../host/HostContext';
import { createMockPlatformHost, type MockPlatformHost } from '../../host/mock-host';
import { useSettingsStore } from '../../stores/settings';
import { JimakuSearch } from './JimakuSearch';
import { MokuroCatalogBrowser } from './MokuroCatalogBrowser';
import { useDownloadsStore } from './useDownloadsStore';

const mount = (host: MockPlatformHost, node: React.ReactNode): void => {
  render(<HostProvider host={host}>{node}</HostProvider>);
};

beforeEach(() => {
  useSettingsStore.getState().reset();
  useDownloadsStore.getState().reset();
});
afterEach(() => cleanup());

describe('JimakuSearch', () => {
  it('without an API key shows the settings call-to-action', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    await useSettingsStore.getState().load(host);
    mount(host, <JimakuSearch />);
    expect(screen.getByText('需要在设置中填写 Jimaku API Key')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '前往设置' })).toBeInTheDocument();
  });

  it('entries → files → download with the jimaku source', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, settings: { anime: { jimakuApiKey: 'jk' } } });
    await useSettingsStore.getState().load(host);
    const start = vi.spyOn(host.downloads, 'start');
    mount(host, <JimakuSearch />);
    fireEvent.change(screen.getByLabelText('搜索 Jimaku 条目（日文/英文名）'), { target: { value: 'kotori' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    fireEvent.click(await screen.findByRole('button', { name: /ことりの約束/ }));
    const files = await screen.findAllByRole('button', { name: '下载' });
    expect(files.length).toBeGreaterThan(3);
    fireEvent.click(files[0] as HTMLElement);
    await waitFor(() => expect(start).toHaveBeenCalled());
    const req = start.mock.calls[0]?.[0] as DownloadRequest;
    expect(req.source.kind).toBe('jimaku');
    if (req.source.kind === 'jimaku') expect(req.source.entry.id).toBe(4242);
    await host.dispose();
  });

  it('sorts Jimaku entries and filters/sorts subtitle files', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, settings: { anime: { jimakuApiKey: 'jk' } } });
    await useSettingsStore.getState().load(host);
    mount(host, <JimakuSearch />);
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    await screen.findByRole('button', { name: /ことりの約束/ });

    fireEvent.click(screen.getByRole('button', { name: '名称 A-Z' }));
    const entryCards = document.querySelectorAll('.k-dl-media-card');
    expect(entryCards[0]).toHaveTextContent('ことりの約束');

    fireEvent.click(entryCards[0] as HTMLElement);
    await screen.findAllByRole('button', { name: '下载' });

    fireEvent.click(screen.getByRole('button', { name: '仅 ASS' }));
    expect(screen.getAllByRole('button', { name: '下载' })).toHaveLength(3);

    fireEvent.click(screen.getByRole('button', { name: '仅 ASS' }));
    expect(screen.getAllByRole('button', { name: '下载' })).toHaveLength(7);
    await host.dispose();
  });

  it('discards stale out-of-order subtitle file lists when rapidly switching Jimaku entries', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, settings: { anime: { jimakuApiKey: 'jk' } } });
    await useSettingsStore.getState().load(host);

    let resolveA!: (files: readonly JimakuFile[]) => void;
    let resolveB!: (files: readonly JimakuFile[]) => void;
    const promiseA = new Promise<readonly JimakuFile[]>((res) => {
      resolveA = res;
    });
    const promiseB = new Promise<readonly JimakuFile[]>((res) => {
      resolveB = res;
    });

    const listSpy = vi.spyOn(host.downloads, 'listJimakuFiles').mockImplementation((id) => {
      if (id === 4242) return promiseA;
      return promiseB;
    });

    mount(host, <JimakuSearch />);
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    const entryA = await screen.findByRole('button', { name: /ことりの約束/ });

    // Open Entry A, then before it finishes click Back and open Entry B.
    fireEvent.click(entryA);
    expect(listSpy).toHaveBeenCalledWith(4242);
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByRole('button', { name: '搜索' })).not.toBeDisabled();

    const cards = Array.from(document.querySelectorAll<HTMLButtonElement>('.k-dl-media-card'));
    const entryB = cards.find((c) => !c.textContent?.includes('ことりの約束'))!;
    expect(entryB).toBeTruthy();
    fireEvent.click(entryB);

    // Resolve Entry B first.
    await act(async () => {
      resolveB([
        {
          entryId: 4243,
          name: 'EntryB_01.ja.ass',
          url: 'https://jimaku.cc/entry_b_01.ass',
          sizeBytes: 24_000,
          lastModifiedAt: 1_700_000_000_000,
          extension: 'ass',
          isTextSubtitle: true,
          episode: 1,
        },
      ]);
      await Promise.resolve();
    });

    expect(await screen.findByText('EntryB_01.ja.ass')).toBeInTheDocument();

    // Now resolve the slower Entry A response — it MUST NOT overwrite Entry B's files.
    await act(async () => {
      resolveA([
        {
          entryId: 4242,
          name: 'EntryA_STALE_01.ja.ass',
          url: 'https://jimaku.cc/entry_a_stale_01.ass',
          sizeBytes: 18_000,
          lastModifiedAt: 1_700_000_000_000,
          extension: 'ass',
          isTextSubtitle: true,
          episode: 1,
        },
      ]);
      await Promise.resolve();
    });

    expect(screen.getByText('EntryB_01.ja.ass')).toBeInTheDocument();
    expect(screen.queryByText('EntryA_STALE_01.ja.ass')).toBeNull();
    await host.dispose();
  });

  it('prevents duplicate subtitle download tasks on rapid double-click and unlocks on failure', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, settings: { anime: { jimakuApiKey: 'jk' } } });
    await useSettingsStore.getState().load(host);

    const realStart = host.downloads.start.bind(host.downloads);
    let resolveFirst!: (task: Awaited<ReturnType<typeof realStart>>) => void;
    let rejectRetry!: (err: unknown) => void;
    let callIdx = 0;
    const startSpy = vi.spyOn(host.downloads, 'start').mockImplementation((req) => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise((res) => {
          resolveFirst = res;
        });
      }
      if (callIdx === 2) {
        return new Promise((_, rej) => {
          rejectRetry = rej;
        });
      }
      return realStart(req);
    });

    mount(host, <JimakuSearch />);
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    fireEvent.click(await screen.findByRole('button', { name: /ことりの約束/ }));
    const buttons = await screen.findAllByRole('button', { name: '下载' });
    const firstBtn = buttons[0] as HTMLButtonElement;
    const secondBtn = buttons[1] as HTMLButtonElement;

    // Rapid double-click on first subtitle button while start() is pending -> only 1 call, button disabled.
    fireEvent.click(firstBtn);
    fireEvent.click(firstBtn);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(firstBtn).toBeDisabled();
    expect(firstBtn).toHaveAttribute('aria-busy', 'true');

    const createdTask = await realStart(startSpy.mock.calls[0]![0]);
    await act(async () => {
      resolveFirst(createdTask);
      await Promise.resolve();
    });

    expect(firstBtn).toBeDisabled();
    expect(firstBtn).not.toHaveAttribute('aria-busy');
    expect(useDownloadsStore.getState().tasks.size).toBe(1);

    // Failed start on second subtitle unlocks the button so retrying succeeds.
    fireEvent.click(secondBtn);
    expect(secondBtn).toBeDisabled();
    await act(async () => {
      rejectRetry(new Error('network blip'));
      await Promise.resolve();
    });
    expect(secondBtn).not.toBeDisabled();

    fireEvent.click(secondBtn);
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(secondBtn).toBeDisabled());
    await host.dispose();
  });
});

describe('MokuroCatalogBrowser', () => {
  it('navigates directories via breadcrumbs, renders rich metadata badges, and starts a volume download', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const start = vi.spyOn(host.downloads, 'start');
    mount(host, <MokuroCatalogBrowser />);
    const houkago = await screen.findByRole('button', { name: /放課後ノート/ });
    expect(houkago).toHaveTextContent('★ 84%');
    expect(houkago).toHaveTextContent('4 卷');
    expect(houkago).toHaveTextContent('720 页');
    expect(houkago).toHaveTextContent('5.8万字');
    expect(houkago).toHaveTextContent('Slice of Life');
    // The library already holds 放課後ノート 第1巻 → series card shows an owned badge.
    await waitFor(() => expect(houkago).toHaveTextContent('已入库 1 卷'));
    expect(screen.getAllByTestId('mokuro-series-owned')).toHaveLength(1);
    fireEvent.click(houkago);
    const dl = await screen.findAllByRole('button', { name: '下载并导入' });
    expect(dl).toHaveLength(4);
    expect(screen.getByText('180 页')).toBeInTheDocument();
    fireEvent.click(dl[0] as HTMLElement);
    await waitFor(() => expect(start).toHaveBeenCalled());
    const req = start.mock.calls[0]?.[0] as DownloadRequest;
    expect(req.source.kind).toBe('mokuro-moe');
    if (req.source.kind === 'mokuro-moe') expect(req.source.volume.mokuroUrl).toMatch(/\.mokuro$/);
    fireEvent.click(screen.getByRole('button', { name: 'mokuro.moe' }));
    expect(await screen.findByRole('button', { name: /よつばと/ })).toBeInTheDocument();
    await host.dispose();
  });

  it('sorts series by score, latest, volumes and chars, and sorts volumes inside a series', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    mount(host, <MokuroCatalogBrowser />);
    await screen.findByRole('button', { name: /放課後ノート/ });

    fireEvent.click(screen.getByRole('button', { name: '评分最高' }));
    const byScore = document.querySelectorAll('.k-dl-media-card');
    expect(byScore[0]).toHaveTextContent('葬送のフリーレン');

    fireEvent.click(screen.getByRole('button', { name: '最近更新' }));
    const byLatest = document.querySelectorAll('.k-dl-media-card');
    expect(byLatest[0]).toHaveTextContent('ゆるキャン△');

    fireEvent.click(screen.getByRole('button', { name: '卷数最多' }));
    const byVols = document.querySelectorAll('.k-dl-media-card');
    expect(byVols[0]).toHaveTextContent('ハイキュー!!');

    fireEvent.click(screen.getByRole('button', { name: '字数最多' }));
    const byChars = document.querySelectorAll('.k-dl-media-card');
    expect(byChars[0]).toHaveTextContent('ハイキュー!!');

    fireEvent.click(byChars[0] as HTMLElement);
    await screen.findAllByRole('button', { name: '下载并导入' });
    expect(screen.getByTestId('mokuro-download-all')).toHaveTextContent('一键下载全部未拥有分卷（4 卷）');
    fireEvent.click(screen.getByRole('button', { name: '倒序 (N→1)' }));
    const volCards = document.querySelectorAll('.k-dl-volume-card');
    expect(volCards[0]).toHaveTextContent('第04巻');
    await host.dispose();
  });

  it('prevents duplicate mokuro volume tasks on rapid double-click (single & batch) and unlocks on error', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const realStart = host.downloads.start.bind(host.downloads);
    const pendingResolvers: Array<() => Promise<void>> = [];
    let failNext = false;

    const startSpy = vi.spyOn(host.downloads, 'start').mockImplementation((req) => {
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error('temporary mokuro error'));
      }
      return new Promise((resolve) => {
        pendingResolvers.push(async () => {
          resolve(await realStart(req));
        });
      });
    });

    mount(host, <MokuroCatalogBrowser />);
    fireEvent.click(await screen.findByRole('button', { name: /放課後ノート/ }));
    const buttons = await screen.findAllByRole('button', { name: '下载并导入' });
    const volBtn0 = buttons[0] as HTMLButtonElement;
    const volBtn1 = buttons[1] as HTMLButtonElement;

    // Rapid double-click on volume 1 while in-flight -> button locks immediately and only 1 start() call fires.
    fireEvent.click(volBtn0);
    fireEvent.click(volBtn0);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(volBtn0).toBeDisabled();
    expect(volBtn0).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      await pendingResolvers.shift()?.();
    });
    expect(volBtn0).toBeDisabled();
    expect(volBtn0).not.toHaveAttribute('aria-busy');
    expect(useDownloadsStore.getState().tasks.size).toBe(1);

    // Failed start on volume 2 unlocks the button for retry.
    failNext = true;
    fireEvent.click(volBtn1);
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(volBtn1).not.toBeDisabled());

    // Rapid double-click on "Download all unowned" locks the batch button and never duplicates remaining volumes.
    const batchBtn = screen.getByTestId('mokuro-download-all') as HTMLButtonElement;
    fireEvent.click(batchBtn);
    fireEvent.click(batchBtn);
    expect(batchBtn).toBeDisabled();
    expect(batchBtn).toHaveAttribute('aria-busy', 'true');

    // Drain all remaining volumes queued by downloadAllUnowned (3 remaining unowned volumes).
    while (pendingResolvers.length > 0) {
      await act(async () => {
        await pendingResolvers.shift()?.();
      });
    }
    // 1 initial + 1 failed retry + 3 remaining = 5 start calls, 4 unique tasks created.
    expect(startSpy).toHaveBeenCalledTimes(5);
    expect(useDownloadsStore.getState().tasks.size).toBe(4);
    await host.dispose();
  });
});
