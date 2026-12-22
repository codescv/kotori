import { describe, expect, it, vi } from 'vitest';
import type { DownloadRequest, DownloadTask, JimakuEntry, JimakuFile, SubtitleTrack } from '../types';
import {
  buildJimakuQueryCandidates,
  createAutoFetchJimakuCoordinator,
  type AutoFetchEpisodeLike,
  type AutoFetchSeriesLike,
  type AutoFetchSeriesMetaUpdate,
} from './auto-fetch-jimaku';

function makeEntry(overrides: Partial<JimakuEntry> = {}): JimakuEntry {
  return {
    id: 42,
    name: 'Example Show',
    flags: { anime: true, unverified: false, external: false, movie: false, adult: false },
    ...overrides,
  };
}

function makeFile(name: string, overrides: Partial<JimakuFile> = {}): JimakuFile {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  const isZip = ext === 'zip';
  return {
    entryId: 42,
    name,
    url: `https://example.invalid/files/${encodeURIComponent(name)}`,
    extension: ext,
    isTextSubtitle: !isZip,
    ...(isZip ? { archiveFormat: 'zip' as const } : {}),
    ...overrides,
  };
}

function makeEpisode(
  id: string,
  episode: number,
  subtitleTracks: readonly SubtitleTrack[] = [],
): AutoFetchEpisodeLike {
  return {
    id,
    parsedName: { raw: `Example Show - 0${episode}.mkv`, title: 'Example Show', episode, isBatch: false },
    subtitleTracks,
  };
}

function makeTask(id: string, request: DownloadRequest, status: DownloadTask['status'] = 'downloading'): DownloadTask {
  return {
    id,
    kind: 'jimaku-subtitle',
    title: request.title ?? 'sub',
    status,
    progress: status === 'completed' ? 1 : 0.2,
    downloadedBytes: 0,
    speedBps: 0,
    targetDir: '/tmp/subs',
    source: request.source,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('buildJimakuQueryCandidates', () => {
  it('trims, filters blanks, and deduplicates candidates in order', () => {
    expect(buildJimakuQueryCandidates('  Example Show  ', ['Alt Title', 'Example Show', '  ', 'Alt Title', 'JP Title'])).toEqual([
      'Example Show',
      'Alt Title',
      'JP Title',
    ]);
  });
});

describe('createAutoFetchJimakuCoordinator', () => {
  it('coalesces concurrent calls per seriesId and cleans up in-flight lock after completion or failure', async () => {
    let releaseSearch!: () => void;
    const searchGate = new Promise<void>((res) => {
      releaseSearch = res;
    });
    const searchEntries = vi.fn(async () => {
      await searchGate;
      return [makeEntry({ id: 77, anilistId: 12345 })];
    });
    const listFiles = vi.fn(async () => [
      makeFile('Example Show - 01.ass', { entryId: 77, episode: 1 }),
      makeFile('Example Show - 02.ass', { entryId: 77, episode: 2 }),
    ]);
    const started: DownloadTask[] = [];
    const startDownload = vi.fn(async (req: DownloadRequest) => {
      const task = makeTask(`dl_${started.length + 1}`, req, 'queued');
      started.push(task);
      return task;
    });
    const persisted: AutoFetchSeriesMetaUpdate[] = [];
    const series: AutoFetchSeriesLike = { id: 'ser_1', title: 'Example Show' };

    const autoFetch = createAutoFetchJimakuCoordinator({
      client: { searchEntries, listFiles },
      getSeries: () => series,
      listEpisodes: () => [makeEpisode('ep_1', 1), makeEpisode('ep_2', 2)],
      listDownloads: () => started,
      startDownload,
      formatTitle: (s, f) => `${s.title} · ${f.name}`,
      persistSeriesMeta: (update) => {
        persisted.push(update);
      },
      persistSeriesMetaTiming: 'before-list',
    });

    const p1 = autoFetch('ser_1', { aliases: ['Alias One', 'Example Show'] });
    const p2 = autoFetch('ser_1');
    releaseSearch();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(searchEntries).toHaveBeenCalledTimes(1);
    expect(searchEntries).toHaveBeenCalledWith({ query: 'Example Show|Alias One' });
    expect(listFiles).toHaveBeenCalledTimes(1);
    expect(r1).toHaveLength(2);
    expect(r2).toEqual(r1);
    expect(r1.map((t) => t.title)).toEqual([
      'Example Show · Example Show - 01.ass',
      'Example Show · Example Show - 02.ass',
    ]);
    expect(persisted).toEqual([{ series, entryId: 77, anilistId: 12345 }]);

    // Subsequent call while tasks remain in-flight creates 0 duplicate tasks.
    const r3 = await autoFetch('ser_1');
    expect(r3).toEqual([]);
    expect(startDownload).toHaveBeenCalledTimes(2);
  });

  it('preserves entry.anilistId and skips episodes already carrying any origin === jimaku track regardless of label', async () => {
    const existingJimakuTrack: SubtitleTrack = {
      id: 'trk_1',
      episodeId: 'ep_1',
      origin: 'jimaku',
      format: 'srt',
      label: 'DifferentFilename_01.srt',
      filePath: '/tmp/DifferentFilename_01.srt',
      isDefault: true,
      delayMs: 0,
    };
    const persisted: AutoFetchSeriesMetaUpdate[] = [];
    const started: DownloadRequest[] = [];
    const series: AutoFetchSeriesLike = { id: 'ser_2', title: 'Demo' };

    const autoFetch = createAutoFetchJimakuCoordinator({
      client: {
        searchEntries: async () => [makeEntry({ id: 99, anilistId: 54321 })],
        listFiles: async () => [
          makeFile('Demo - 01.ass', { entryId: 99, episode: 1 }),
          makeFile('Demo - 02.ass', { entryId: 99, episode: 2 }),
        ],
      },
      getSeries: () => series,
      listEpisodes: () => [makeEpisode('ep_1', 1, [existingJimakuTrack]), makeEpisode('ep_2', 2)],
      listDownloads: () => [],
      startDownload: async (req) => {
        started.push(req);
        return makeTask(`dl_${started.length}`, req);
      },
      formatTitle: (_s, f) => f.name,
      persistSeriesMeta: (update) => {
        persisted.push(update);
      },
      persistSeriesMetaTiming: 'after-queue',
    });

    const tasks = await autoFetch('ser_2');
    expect(tasks.map((t) => t.title)).toEqual(['Demo - 02.ass']);
    expect(started).toHaveLength(1);
    expect(persisted).toEqual([{ series, entryId: 99, anilistId: 54321 }]);
  });

  it('falls back to a .zip season pack only when no episode files matched and episodes still need Jimaku subs, deduplicating active packs', async () => {
    const pack = makeFile('Demo Season 1.zip', { entryId: 42 });
    const downloads: DownloadTask[] = [];
    const episodes = [makeEpisode('ep_1', 1), makeEpisode('ep_2', 2)];

    const autoFetch = createAutoFetchJimakuCoordinator({
      client: {
        searchEntries: async () => [makeEntry({ id: 42 })],
        listFiles: async () => [pack],
      },
      getSeries: () => ({ id: 'ser_zip', title: 'Demo' }),
      listEpisodes: () => episodes,
      listDownloads: () => downloads,
      startDownload: async (req) => {
        const task = makeTask(`dl_${downloads.length + 1}`, req, 'downloading');
        downloads.push(task);
        return task;
      },
      formatTitle: (_s, f) => f.name,
    });

    const first = await autoFetch('ser_zip');
    expect(first).toHaveLength(1);
    expect(first[0]?.source).toMatchObject({ kind: 'jimaku', seriesId: 'ser_zip', file: pack });

    // Second call while pack is still in-flight queues nothing.
    const second = await autoFetch('ser_zip');
    expect(second).toHaveLength(0);
  });

  it('respects persistSeriesMetaTiming before-list vs after-queue when listFiles fails', async () => {
    const orderBefore: string[] = [];
    const autoFetchBefore = createAutoFetchJimakuCoordinator({
      client: {
        searchEntries: async () => [makeEntry({ id: 10, anilistId: 888 })],
        listFiles: async () => {
          orderBefore.push('listFiles');
          throw new Error('network down');
        },
      },
      getSeries: () => ({ id: 's1', title: 'Test' }),
      listEpisodes: () => [],
      listDownloads: () => [],
      startDownload: async (req) => makeTask('dl_1', req),
      formatTitle: (_s, f) => f.name,
      persistSeriesMeta: () => {
        orderBefore.push('persist');
      },
      persistSeriesMetaTiming: 'before-list',
    });

    await expect(autoFetchBefore('s1')).rejects.toThrow('network down');
    expect(orderBefore).toEqual(['persist', 'listFiles']);

    const orderAfter: string[] = [];
    const autoFetchAfter = createAutoFetchJimakuCoordinator({
      client: {
        searchEntries: async () => [makeEntry({ id: 10, anilistId: 888 })],
        listFiles: async () => {
          orderAfter.push('listFiles');
          throw new Error('network down');
        },
      },
      getSeries: () => ({ id: 's2', title: 'Test' }),
      listEpisodes: () => [],
      listDownloads: () => [],
      startDownload: async (req) => makeTask('dl_1', req),
      formatTitle: (_s, f) => f.name,
      persistSeriesMeta: () => {
        orderAfter.push('persist');
      },
      persistSeriesMetaTiming: 'after-queue',
    });

    await expect(autoFetchAfter('s2')).rejects.toThrow('network down');
    expect(orderAfter).toEqual(['listFiles']);
  });

  it('throws KotoriError not-found when no Jimaku entry matches', async () => {
    const autoFetch = createAutoFetchJimakuCoordinator({
      client: {
        searchEntries: async () => [],
        listFiles: async () => [],
      },
      getSeries: () => ({ id: 's_none', title: 'Unknown Show' }),
      listEpisodes: () => [],
      listDownloads: () => [],
      startDownload: async (req) => makeTask('dl_1', req),
      formatTitle: (_s, f) => f.name,
    });

    await expect(autoFetch('s_none')).rejects.toMatchObject({ code: 'not-found' });
  });
});
