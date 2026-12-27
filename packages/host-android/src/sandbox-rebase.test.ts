import { afterEach, describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { Directory } from './storage/native-filesystem';
import type { DownloadTask, JimakuEntry, JimakuFile } from '@kotori/core';
import { createNativeDownload, type NativeDownloadFilesystemPlugin } from './native-download';
import { migrateIosSandboxPaths, parseIosKotoriDataRoot, rebaseIosSandboxPath } from './sandbox-rebase';
import { openKotoriDb } from './storage/idb';
import { createTestHost, pngHeader, type MemoryFs, type TestHost } from './testing/harness';

const OLD_UUID = '11111111-2222-3333-4444-555555555555';
const NEW_UUID = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
const OLD_IOS_ROOT = `file:///var/mobile/Containers/Data/Application/${OLD_UUID}/Library/Application Support/KotoriData`;
const NEW_IOS_ROOT = `file:///var/mobile/Containers/Data/Application/${NEW_UUID}/Library/Application Support/KotoriData`;

const open: TestHost[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((t) => t.host.dispose()));
});

/** Simulate iOS moving the app's sandbox container to a new UUID on app update. */
function rotateContainerFs(fs: MemoryFs, oldRoot: string, newRoot: string): void {
  const entries = [...fs.nodes.entries()];
  fs.nodes.clear();
  for (const [key, node] of entries) {
    if (key === oldRoot || key.startsWith(`${oldRoot}/`)) {
      fs.nodes.set(`${newRoot}${key.slice(oldRoot.length)}`, node);
    } else {
      fs.nodes.set(key, node);
    }
  }
}

/** Minimal in-memory Filesystem plugin backed by `MemoryFs` to exercise real `createNativeDownload` + `isWithin`. */
function makeMemoryNativePlugin(fs: MemoryFs, root: string, payload: Uint8Array): NativeDownloadFilesystemPlugin {
  const cleanRoot = root.replace(/\/+$/, '');
  const resolveRel = (rel: string): string => `${cleanRoot}/${rel.replace(/^\/+/, '')}`;
  return {
    async downloadFile(options) {
      expect(options.directory).toBe(Directory.Data);
      const target = resolveRel(options.path);
      await fs.writeFile(target, payload);
      return { path: target };
    },
    async rename(options) {
      const from = resolveRel(options.from);
      const to = resolveRel(options.to);
      const bytes = await fs.readFile(from);
      await fs.writeFile(to, bytes);
      await fs.remove(from);
    },
    async addListener() {
      return { remove: async () => undefined };
    },
  };
}

describe('parseIosKotoriDataRoot & rebaseIosSandboxPath', () => {
  it('parses real device and simulator iOS KotoriData roots and rejects non-iOS roots', () => {
    expect(parseIosKotoriDataRoot(NEW_IOS_ROOT)).toEqual({
      scheme: 'file://',
      prefixBeforeUuid: '/var/mobile/Containers/Data/Application/',
      uuid: NEW_UUID,
      kotoriSuffix: '/Library/Application Support/KotoriData',
      posixRoot: `/var/mobile/Containers/Data/Application/${NEW_UUID}/Library/Application Support/KotoriData`,
    });

    const simRoot = `/Users/dev/Library/Developer/CoreSimulator/Devices/00000000-0000-0000-0000-000000000000/data/Containers/Data/Application/${NEW_UUID}/Library/Application Support/KotoriData/`;
    expect(parseIosKotoriDataRoot(simRoot)?.uuid).toBe(NEW_UUID);

    expect(parseIosKotoriDataRoot('file:///data/user/0/dev.kotori.app/files')).toBeUndefined();
    expect(parseIosKotoriDataRoot('file:///storage/emulated/0/KotoriData')).toBeUndefined();
    expect(parseIosKotoriDataRoot(`/var/mobile/Containers/Data/Application/${NEW_UUID}/Documents`)).toBeUndefined();
    expect(parseIosKotoriDataRoot(`${NEW_IOS_ROOT}/subtitles`)).toBeUndefined();
  });

  it('rebases only older iOS KotoriData paths and leaves same-UUID, Android, external, and partial-name paths intact', () => {
    const target = parseIosKotoriDataRoot(NEW_IOS_ROOT)!;

    expect(rebaseIosSandboxPath(`${OLD_IOS_ROOT}/subtitles/ep_1/a.srt`, target)).toBe(
      `${NEW_IOS_ROOT}/subtitles/ep_1/a.srt`,
    );
    expect(rebaseIosSandboxPath(OLD_IOS_ROOT, target)).toBe(NEW_IOS_ROOT);
    // Raw POSIX paths (no file:// scheme) keep their raw POSIX form while updating UUID.
    expect(
      rebaseIosSandboxPath(
        `/var/mobile/Containers/Data/Application/${OLD_UUID}/Library/Application Support/KotoriData/downloads/ep1.mkv`,
        target,
      ),
    ).toBe(`/var/mobile/Containers/Data/Application/${NEW_UUID}/Library/Application Support/KotoriData/downloads/ep1.mkv`);
    // Nested folder also named KotoriData preserves the inner segment.
    expect(rebaseIosSandboxPath(`${OLD_IOS_ROOT}/imports/KotoriData/ep01.mkv`, target)).toBe(
      `${NEW_IOS_ROOT}/imports/KotoriData/ep01.mkv`,
    );

    // Same UUID is untouched (idempotent).
    const alreadyNew = `${NEW_IOS_ROOT}/manga/vol_1`;
    expect(rebaseIosSandboxPath(alreadyNew, target)).toBe(alreadyNew);

    // Non-KotoriData / Android / external / prefix-collision paths are NEVER altered.
    const untouched = [
      'file:///data/user/0/dev.kotori.app/files/manga/vol_1',
      'file:///storage/emulated/0/Anime/Sample',
      'content://tree/primary%3AAnime',
      `file:///var/mobile/Containers/Data/Application/${OLD_UUID}/Documents/video.mkv`,
      `file:///var/mobile/Containers/Data/Application/${OLD_UUID}/Library/Application Support/KotoriDataBackup/a.srt`,
      'external',
      'https://example.com/file.mkv',
    ];
    for (const p of untouched) {
      expect(rebaseIosSandboxPath(p, target)).toBe(p);
    }
  });
});

describe('iOS container UUID rotation startup migration', () => {
  it('rebases all stores, preserves watch progress & Jimaku/imported tracks across scanSeries rescan, and restores disk cleanup + nativeDownload resume', async () => {
    const enc = new TextEncoder();
    const srtBytes = enc.encode('1\n00:00:01,000 --> 00:00:02,000\nこんにちは\n');
    const jimakuBytes = enc.encode('1\n00:00:02,000 --> 00:00:03,000\n字幕テスト\n');
    const importedBytes = enc.encode('1\n00:00:03,000 --> 00:00:04,000\n手動字幕\n');
    const downloadPayload = enc.encode('resumed-file-content');

    // Phase 1: Populate library, progress, subtitles, exclusions, manga, downloads, and settings under OLD_UUID.
    const t1 = await createTestHost({
      platform: 'ios',
      dataRoot: OLD_IOS_ROOT,
      fetch: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('jimaku-ep1.ja.srt')) return new Response(jimakuBytes);
        return new Response(downloadPayload);
      },
    });
    open.push(t1);

    // Anime series with 2 episodes + sidecar; exclude ep2; add watch progress, delay, Jimaku track, and imported track on ep1.
    const oldSeriesDir = `${OLD_IOS_ROOT}/imports/SampleShow`;
    await t1.fs.writeFile(`${oldSeriesDir}/SampleShow - 01.mkv`, new Uint8Array(256));
    await t1.fs.writeFile(`${oldSeriesDir}/SampleShow - 01.ja.srt`, srtBytes);
    await t1.fs.writeFile(`${oldSeriesDir}/SampleShow - 02.mkv`, new Uint8Array(256));
    const series = await t1.host.anime.importSeries({ path: oldSeriesDir, titleOverride: 'Sample Show' });
    const [ep1, ep2] = await t1.host.anime.listEpisodes(series.id);
    if (!ep1 || !ep2) throw new Error('expected 2 episodes');

    const externalTrack = ep1.subtitleTracks[0]!;
    await t1.host.anime.setTrackDelay(externalTrack.id, 350);
    await t1.host.anime.saveProgress(ep1.id, { positionMs: 42_000, durationMs: 1_440_000, updatedAt: 999 });
    const importedTrack = await t1.host.anime.addSubtitleTrack(ep1.id, {
      fileName: 'manual.ja.srt',
      content: new TextDecoder().decode(importedBytes),
      language: 'ja',
    });

    const jimakuEntry: JimakuEntry = {
      id: 101,
      name: 'Sample Show',
      flags: { anime: true, unverified: false, external: false, movie: false, adult: false },
    };
    const jimakuFile: JimakuFile = {
      entryId: 101,
      name: 'jimaku-ep1.ja.srt',
      url: 'https://example.com/jimaku-ep1.ja.srt',
      extension: 'srt',
      isTextSubtitle: true,
      episode: 1,
    };
    const jimakuTask = await t1.host.downloads.start({
      source: { kind: 'jimaku', entry: jimakuEntry, file: jimakuFile, episodeId: ep1.id },
      autoImport: true,
    });
    await new Promise<void>((resolve) => {
      const off = t1.host.subscribe((e) => {
        if (e.type === 'download-updated' && e.task.id === jimakuTask.id && e.task.status === 'completed') {
          off();
          resolve();
        }
      });
      void t1.host.downloads.get(jimakuTask.id).then((d) => {
        if (d.status === 'completed') {
          off();
          resolve();
        }
      });
    });
    const ep1Before = await t1.host.anime.getEpisode(ep1.id);
    const jimakuTrack = ep1Before.subtitleTracks.find((tr) => tr.origin === 'jimaku')!;
    expect(jimakuTrack).toBeDefined();
    // Choose Jimaku track as default so we verify manual default choice survives rescan.
    await t1.host.anime.setDefaultTrack(ep1.id, jimakuTrack.id);

    // Exclude ep2 (keep on disk) so excluded_episode_paths stores an OLD_UUID path.
    await t1.host.anime.removeEpisode(ep2.id, false);

    // Manga CBZ volume extracted into OLD_IOS_ROOT/manga/{volId}.
    const cbzPath = `${OLD_IOS_ROOT}/imports/SampleManga v01.cbz`;
    const zip = zipSync({ '001.png': pngHeader(800, 1200), '002.png': pngHeader(800, 1200) });
    await t1.fs.writeFile(cbzPath, zip);
    const vol = await t1.host.manga.importVolume({ path: cbzPath });
    await t1.host.manga.saveProgress(vol.id, { pageIndex: 1, updatedAt: 555 });

    // Settings with both iOS sandbox roots and an external path (external path must stay untouched).
    const externalRoot = 'file:///external/user/Anime';
    await t1.host.settings.update({
      downloads: { downloadDir: `${OLD_IOS_ROOT}/downloads` },
      library: {
        animeRoots: [oldSeriesDir, externalRoot],
        mangaRoots: [`${OLD_IOS_ROOT}/imports`],
      },
    });

    // Persist a paused HTTP download task pointing to OLD_IOS_ROOT/downloads.
    const pausedTask: DownloadTask = {
      id: 'dl_paused_ios',
      kind: 'http-file',
      source: { kind: 'http', url: 'https://example.com/archive.bin', fileName: 'archive.bin' },
      title: 'archive.bin',
      status: 'paused',
      progress: 0,
      downloadedBytes: 0,
      speedBps: 0,
      targetDir: `${OLD_IOS_ROOT}/downloads`,
      files: [{ index: 0, path: `${OLD_IOS_ROOT}/downloads/archive.bin`, sizeBytes: 0, downloadedBytes: 0, selected: true }],
      createdAt: 100,
      updatedAt: 100,
    };
    await t1.host.dispose();
    open.pop();

    // Seed the paused download directly into IDB before simulating UUID rotation.
    const rawDb = await openKotoriDb(t1.idbFactory, 'kotori-test');
    await rawDb.put('downloads', pausedTask);
    rawDb.close();

    // Phase 2: Rotate iOS container UUID on disk and relaunch host with NEW_IOS_ROOT.
    rotateContainerFs(t1.fs, OLD_IOS_ROOT, NEW_IOS_ROOT);
    const nativePlugin = makeMemoryNativePlugin(t1.fs, NEW_IOS_ROOT, downloadPayload);
    const t2 = await createTestHost(
      {
        platform: 'ios',
        dataRoot: NEW_IOS_ROOT,
        downloadToFile: createNativeDownload(t1.fs, NEW_IOS_ROOT, nativePlugin),
      },
      { fs: t1.fs, idbFactory: t1.idbFactory, clock: t1.clock },
    );
    open.push(t2);

    // 1. Verify settings were rebased while external paths stayed untouched.
    const settings = await t2.host.settings.get();
    expect(settings.downloads.downloadDir).toBe(`${NEW_IOS_ROOT}/downloads`);
    expect(settings.library.animeRoots).toEqual([`${NEW_IOS_ROOT}/imports/SampleShow`, externalRoot]);
    expect(settings.library.mangaRoots).toEqual([`${NEW_IOS_ROOT}/imports`]);

    // 2. Verify series, episodes, tracks, volumes, and downloads were rebased.
    const rebasedSeries = await t2.host.anime.getSeries(series.id);
    expect(rebasedSeries.sourcePath).toBe(`${NEW_IOS_ROOT}/imports/SampleShow`);
    expect(rebasedSeries.lastWatchedEpisodeId).toBe(ep1.id);

    const rebasedVol = await t2.host.manga.getVolume(vol.id);
    expect(rebasedVol.sourcePath).toBe(`${NEW_IOS_ROOT}/imports/SampleManga v01.cbz`);
    expect(rebasedVol.progress).toEqual({ pageIndex: 1, updatedAt: 555 });

    const rebasedDl = await t2.host.downloads.get(pausedTask.id);
    expect(rebasedDl.targetDir).toBe(`${NEW_IOS_ROOT}/downloads`);
    expect(rebasedDl.files?.[0]?.path).toBe(`${NEW_IOS_ROOT}/downloads/archive.bin`);

    // 3. CRITICAL RED-TEAM CHECK: scanSeries rescan after UUID rotation preserves episode id,
    // watch progress, external track delay, Jimaku + imported tracks, default choice, and exclusions!
    const newSeriesDir = `${NEW_IOS_ROOT}/imports/SampleShow`;
    await t2.fs.writeFile(`${newSeriesDir}/SampleShow - 03.mkv`, new Uint8Array(256));
    const rescanned = await t2.host.anime.rescanSeries(series.id);
    expect(rescanned.episodeCount).toBe(2); // ep1 + ep3 (ep2 stays excluded!)
    expect(rescanned.lastWatchedEpisodeId).toBe(ep1.id);
    expect(rescanned.lastWatchedAt).toBe(999);

    const epsAfterRescan = await t2.host.anime.listEpisodes(series.id);
    expect(epsAfterRescan.map((e) => e.parsedName.episode)).toEqual([1, 3]);
    const ep1After = await t2.host.anime.getEpisode(ep1.id);
    expect(ep1After.id).toBe(ep1.id);
    expect(ep1After.filePath).toBe(`${newSeriesDir}/SampleShow - 01.mkv`);
    expect(ep1After.progress).toEqual({ positionMs: 42_000, durationMs: 1_440_000, updatedAt: 999 });
    expect(ep1After.subtitleTracks).toHaveLength(3);

    const extAfter = ep1After.subtitleTracks.find((tr) => tr.id === externalTrack.id);
    expect(extAfter).toMatchObject({
      origin: 'external',
      delayMs: 350,
      isDefault: false,
      filePath: `${newSeriesDir}/SampleShow - 01.ja.srt`,
    });
    const jimakuAfter = ep1After.subtitleTracks.find((tr) => tr.id === jimakuTrack.id);
    expect(jimakuAfter).toMatchObject({
      origin: 'jimaku',
      isDefault: true,
      filePath: `${NEW_IOS_ROOT}/subtitles/jimaku/101/jimaku-ep1.ja.srt`,
    });
    const importedAfter = ep1After.subtitleTracks.find((tr) => tr.id === importedTrack.id);
    expect(importedAfter).toMatchObject({
      origin: 'imported',
      filePath: `${NEW_IOS_ROOT}/subtitles/${ep1.id}/manual.ja.srt`,
    });
    expect((await t2.host.anime.getCues(jimakuTrack.id)).cues[0]?.text).toBe('字幕テスト');

    // Re-importing the rebased series & manga volume matches existing IDs (no duplicates).
    const reimportedSeries = await t2.host.anime.importSeries({ path: newSeriesDir });
    expect(reimportedSeries.id).toBe(series.id);
    expect(await t2.host.anime.listSeries()).toHaveLength(1);
    const reimportedVol = await t2.host.manga.importVolume({ path: `${NEW_IOS_ROOT}/imports/SampleManga v01.cbz` });
    expect(reimportedVol.id).toBe(vol.id);
    expect(await t2.host.manga.listVolumes()).toHaveLength(1);

    // 4. Verify `isWithin` checks pass for removeSubtitleTrack, removeEpisode(..., true), removeVolume, and nativeDownload resume!
    await t2.host.anime.removeSubtitleTrack(jimakuTrack.id);
    expect(await t2.fs.stat(`${NEW_IOS_ROOT}/subtitles/jimaku/101/jimaku-ep1.ja.srt`)).toBeUndefined();

    await t2.host.anime.removeEpisode(ep1.id, true);
    expect(await t2.fs.stat(`${newSeriesDir}/SampleShow - 01.mkv`)).toBeUndefined();
    expect(await t2.fs.stat(`${newSeriesDir}/SampleShow - 01.ja.srt`)).toBeUndefined();
    expect(await t2.fs.stat(`${NEW_IOS_ROOT}/subtitles/${ep1.id}/manual.ja.srt`)).toBeUndefined();

    const extractedMangaDir = `${NEW_IOS_ROOT}/manga/${vol.id}`;
    expect(await t2.fs.stat(extractedMangaDir)).toBeDefined();
    await t2.host.manga.removeVolume(vol.id);
    expect(await t2.fs.stat(extractedMangaDir)).toBeUndefined();

    await t2.host.downloads.resume(pausedTask.id);
    const completedResume = await new Promise<DownloadTask>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for resumed download')), 3000);
      const off = t2.host.subscribe((e) => {
        if (e.type === 'download-updated' && e.task.id === pausedTask.id && (e.task.status === 'completed' || e.task.status === 'failed')) {
          clearTimeout(timer);
          off();
          resolve(e.task);
        }
      });
      void t2.host.downloads.get(pausedTask.id).then((d) => {
        if (d.status === 'completed' || d.status === 'failed') {
          clearTimeout(timer);
          off();
          resolve(d);
        }
      });
    });
    expect(completedResume.status).toBe('completed');
    expect(t2.fs.readTextSync(`${NEW_IOS_ROOT}/downloads/archive.bin`)).toBe('resumed-file-content');

    // 5. Idempotency: running migration again with NEW_IOS_ROOT makes zero writes.
    await t2.host.dispose();
    open.pop();
    const checkDb = await openKotoriDb(t1.idbFactory, 'kotori-test');
    const secondPass = await migrateIosSandboxPaths(checkDb, NEW_IOS_ROOT);
    checkDb.close();
    expect(secondPass).toEqual({ migrated: false, updatedRecords: 0 });
  });

  it('never alters any records when dataRoot is an Android path', async () => {
    const t = await createTestHost({ platform: 'android', dataRoot: 'file:///data/user/0/dev.kotori.app/files' });
    open.push(t);
    await t.host.dispose();
    open.pop();

    const db = await openKotoriDb(t.idbFactory, 'kotori-test');
    await db.put('series', {
      id: 'ser_ios_like',
      title: 'Foreign',
      sourcePath: `${OLD_IOS_ROOT}/imports/Show`,
      episodeCount: 0,
      addedAt: 1,
    });
    const result = await migrateIosSandboxPaths(db, 'file:///data/user/0/dev.kotori.app/files');
    expect(result).toEqual({ migrated: false, updatedRecords: 0 });
    expect((await db.get('series', 'ser_ios_like'))?.sourcePath).toBe(`${OLD_IOS_ROOT}/imports/Show`);
    db.close();
  });
});
