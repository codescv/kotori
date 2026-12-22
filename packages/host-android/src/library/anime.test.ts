import { afterEach, describe, expect, it } from 'vitest';
import type { HostEvent } from '@kotori/core';
import { createTestHost, type TestHost } from '../testing/harness';
import { fixtureBytes } from '../testing/fixtures';

const open: TestHost[] = [];
async function makeHost(): Promise<TestHost> {
  const t = await createTestHost();
  open.push(t);
  return t;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((t) => t.host.dispose()));
});

const ROOT = 'file:///storage/emulated/0/Anime/Frieren';
const video = (name: string): string => `${ROOT}/${name}`;

async function seedSeries(t: TestHost): Promise<void> {
  const fake = new Uint8Array(1024);
  await t.fs.writeFile(video('[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].mkv'), fake);
  await t.fs.writeFile(video('[SubsPlease] Sousou no Frieren - 02 (1080p) [BCDE2345].mkv'), fake);
  await t.fs.writeFile(video('[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].en.srt'), fixtureBytes('subs/sample.srt'));
  await t.fs.writeFile(video('[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].ja.ass'), fixtureBytes('subs/sample.ja.ass'));
  // Unprefixed sidecar matched by episode number.
  await t.fs.writeFile(video('Frieren_02.ja.srt'), fixtureBytes('subs/sample.srt'));
  await t.fs.writeFile(video('notes.txt'), new Uint8Array([1]));
}

describe('anime library', () => {
  it('imports a folder: episodes, sidecar tracks (ja default), mediaUrl via convertFileSrc', async () => {
    const t = await makeHost();
    await seedSeries(t);
    const events: HostEvent[] = [];
    t.host.subscribe((e) => events.push(e));
    const series = await t.host.anime.importSeries({ path: ROOT });
    expect(series).toMatchObject({ title: 'Sousou no Frieren', sourcePath: ROOT, episodeCount: 2 });
    expect(events).toContainEqual({ type: 'library-changed', scope: 'anime' });
    expect(await t.host.anime.listSeries()).toHaveLength(1);

    const episodes = await t.host.anime.listEpisodes(series.id);
    expect(episodes.map((e) => e.parsedName.episode)).toEqual([1, 2]);
    const [ep1, ep2] = episodes;
    expect(ep1?.title).toBe('第1話');
    expect(ep2?.title).toBe('第2話');
    expect(ep1?.container).toBe('mkv');
    expect(ep1?.mediaUrl).toBe('https://localhost/_capacitor_file_/storage/emulated/0/Anime/Frieren/[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].mkv');
    expect(ep1?.subtitleTracks).toHaveLength(2);
    const def = ep1?.subtitleTracks.find((tr) => tr.isDefault);
    expect(def).toMatchObject({ language: 'ja', format: 'ass', origin: 'external' });
    expect(ep2?.subtitleTracks).toHaveLength(1);
    expect(ep2?.subtitleTracks[0]).toMatchObject({ language: 'ja', format: 'srt', isDefault: true });

    // Re-import of the same path is idempotent (same id).
    const again = await t.host.anime.importSeries({ path: ROOT });
    expect(again.id).toBe(series.id);
  });

  it('getCues parses once and applies the track delay', async () => {
    const t = await makeHost();
    await seedSeries(t);
    const series = await t.host.anime.importSeries({ path: ROOT });
    const [ep1] = await t.host.anime.listEpisodes(series.id);
    const track = ep1?.subtitleTracks.find((tr) => tr.format === 'ass');
    if (!track) throw new Error('missing ass track');
    const parsed = await t.host.anime.getCues(track.id);
    expect(parsed.info.format).toBe('ass');
    expect(parsed.cues[0]).toMatchObject({ startMs: 1000, endMs: 3500, text: '食べてんじゃねぇよ' });
    expect(parsed.cues[1]?.text).toBe('おい、\nちょっと待て');
    expect(parsed.cues[2]?.markup?.posFraction?.xFraction).toBeCloseTo(461 / 1920);
    expect(parsed.cues[3]?.markup?.isComment).toBe(true);
    expect(parsed.cues[4]?.markup?.isDrawing).toBe(true);

    const delayed = await t.host.anime.setTrackDelay(track.id, 1500);
    expect(delayed.delayMs).toBe(1500);
    const shifted = await t.host.anime.getCues(track.id);
    expect(shifted.cues[0]).toMatchObject({ startMs: 2500, endMs: 5000 });
    const negative = await t.host.anime.setTrackDelay(track.id, -2000);
    expect(negative.delayMs).toBe(-2000);
    expect((await t.host.anime.getCues(track.id)).cues[0]).toMatchObject({ startMs: 0, endMs: 1500 });
    expect((await t.host.anime.getEpisode(ep1?.id ?? '')).subtitleTracks.find((tr) => tr.id === track.id)?.cueCount).toBe(5);
  });

  it('addSubtitleTrack stores content under subtitles/{episodeId} and can be removed', async () => {
    const t = await makeHost();
    await seedSeries(t);
    const series = await t.host.anime.importSeries({ path: ROOT });
    const [, ep2] = await t.host.anime.listEpisodes(series.id);
    if (!ep2) throw new Error('missing ep2');
    const added = await t.host.anime.addSubtitleTrack(ep2.id, {
      fileName: 'mine.vtt',
      content: 'WEBVTT\n\n00:00.500 --> 00:01.000\n<ruby>字<rt>じ</rt></ruby>幕\n',
      language: 'ja',
    });
    expect(added).toMatchObject({ origin: 'imported', format: 'vtt', language: 'ja', isDefault: false, cueCount: 1, delayMs: 0 });
    expect(added.filePath).toBe(`${t.deps.dataRoot}/subtitles/${ep2.id}/mine.vtt`);
    const cues = await t.host.anime.getCues(added.id);
    expect(cues.cues[0]).toMatchObject({ startMs: 500, endMs: 1000, text: '字幕' });

    await t.host.anime.setDefaultTrack(ep2.id, added.id);
    let episode = await t.host.anime.getEpisode(ep2.id);
    expect(episode.subtitleTracks.filter((tr) => tr.isDefault).map((tr) => tr.id)).toEqual([added.id]);

    await t.host.anime.removeSubtitleTrack(added.id);
    episode = await t.host.anime.getEpisode(ep2.id);
    expect(episode.subtitleTracks).toHaveLength(1);
    expect(episode.subtitleTracks[0]?.isDefault).toBe(true);
    expect(await t.fs.stat(added.filePath ?? '')).toBeUndefined();

    await expect(t.host.anime.addSubtitleTrack(ep2.id, { fileName: 'bad.srt', content: 'nothing here' })).rejects.toMatchObject({ code: 'parse' });
    await expect(t.host.anime.addSubtitleTrack(ep2.id, { fileName: 'x.srt' })).rejects.toMatchObject({ code: 'invalid-argument' });
  });

  it('rescan picks up new episodes, keeps progress and imported tracks', async () => {
    const t = await makeHost();
    await seedSeries(t);
    const series = await t.host.anime.importSeries({ path: ROOT, titleOverride: 'フリーレン' });
    const [ep1] = await t.host.anime.listEpisodes(series.id);
    if (!ep1) throw new Error('missing ep1');
    await t.host.anime.saveProgress(ep1.id, { positionMs: 1234, durationMs: 1_440_000, updatedAt: 42 });
    await t.host.anime.addSubtitleTrack(ep1.id, { fileName: 'x.srt', content: '1\n00:00:01,000 --> 00:00:02,000\nhi\n' });
    await t.fs.writeFile(video('[SubsPlease] Sousou no Frieren - 03 (1080p) [CDEF3456].mkv'), new Uint8Array(10));
    const rescanned = await t.host.anime.rescanSeries(series.id);
    expect(rescanned).toMatchObject({ title: 'フリーレン', episodeCount: 3, lastWatchedEpisodeId: ep1.id, lastWatchedAt: 42 });
    const episode = await t.host.anime.getEpisode(ep1.id);
    expect(episode.progress).toEqual({ positionMs: 1234, durationMs: 1_440_000, updatedAt: 42 });
    expect(episode.subtitleTracks).toHaveLength(3);
  });

  it('imports a single video file and removes a series', async () => {
    const t = await makeHost();
    await seedSeries(t);
    const single = await t.host.anime.importSeries({ path: video('[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].mkv') });
    expect(single.episodeCount).toBe(1);
    const [ep] = await t.host.anime.listEpisodes(single.id);
    expect(ep?.subtitleTracks).toHaveLength(2);
    await t.host.anime.removeSeries(single.id);
    expect(await t.host.anime.listSeries()).toEqual([]);
    expect(await t.fs.stat(video('[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].mkv'))).toBeDefined();
    await expect(t.host.anime.importSeries({ path: `${ROOT}/missing` })).rejects.toMatchObject({ code: 'not-found' });
  });

  it('autoFetchJimaku requires an API key', async () => {
    const t = await makeHost();
    await seedSeries(t);
    const series = await t.host.anime.importSeries({ path: ROOT });
    await expect(t.host.anime.autoFetchJimaku(series.id)).rejects.toMatchObject({ code: 'invalid-argument' });
  });

  it('auto-syncs added/deleted episodes on listEpisodes and supports updateSeries', async () => {
    const t = await makeHost();
    await seedSeries(t);
    const series = await t.host.anime.importSeries({ path: ROOT });
    expect(series.episodeCount).toBe(2);

    // Add episode 3 without calling rescanSeries
    const ep3Uri = video('[SubsPlease] Sousou no Frieren - 03 (1080p) [CDEF3456].mkv');
    await t.fs.writeFile(ep3Uri, new Uint8Array(512));
    const epsAfterAdd = await t.host.anime.listEpisodes(series.id);
    expect(epsAfterAdd.map((e) => e.parsedName.episode)).toEqual([1, 2, 3]);
    expect((await t.host.anime.getSeries(series.id)).episodeCount).toBe(3);

    // Delete episode 2 and verify listSeries updates automatically
    await t.fs.remove(video('[SubsPlease] Sousou no Frieren - 02 (1080p) [BCDE2345].mkv'));
    expect((await t.host.anime.listSeries())[0]?.episodeCount).toBe(2);

    // Update series title, link AniList, then unlink
    const linked = await t.host.anime.updateSeries(series.id, {
      title: '葬送のフリーレン',
      anilistId: 154587,
      coverUrl: 'https://example.com/frieren.jpg',
    });
    expect(linked).toMatchObject({
      title: '葬送のフリーレン',
      anilistId: 154587,
      coverUrl: 'https://example.com/frieren.jpg',
    });

    const unlinked = await t.host.anime.updateSeries(series.id, {
      anilistId: null,
      coverUrl: null,
    });
    expect(unlinked.anilistId).toBeUndefined();
    expect(unlinked.coverUrl).toBeUndefined();
    expect(unlinked.title).toBe('葬送のフリーレン');
  });

  it('prefers .ja.vtt over .ja.srt/.ja.ass, upgrades .ja.srt on newly synced .ja.vtt, and preserves manual override', async () => {
    const t = await makeHost();
    const enc = new TextEncoder();
    const dir = 'file:///storage/emulated/0/Anime/NogiVtt';
    const jaSrt = enc.encode('1\n00:00:01,000 --> 00:00:02,500\n漢字を読む\n');
    const jaVtt = enc.encode('WEBVTT\n\n00:00:01.000 --> 00:00:02.500\n<ruby>漢字<rt>かんじ</rt></ruby>を<ruby>読<rt>よ</rt></ruby>む\n');

    // Episode 1 has .ja.vtt + .ja.ass + .ja.srt + .en.vtt at import time → .ja.vtt is default.
    await t.fs.writeFile(`${dir}/Show - 01.mp4`, new Uint8Array(512));
    await t.fs.writeFile(`${dir}/Show - 01.ja.srt`, jaSrt);
    await t.fs.writeFile(`${dir}/Show - 01.ja.ass`, fixtureBytes('subs/sample.ja.ass'));
    await t.fs.writeFile(`${dir}/Show - 01.ja.vtt`, jaVtt);
    await t.fs.writeFile(`${dir}/Show - 01.en.vtt`, enc.encode('WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nRead\n'));

    // Episode 2 starts with only .ja.srt.
    await t.fs.writeFile(`${dir}/Show - 02.mp4`, new Uint8Array(512));
    await t.fs.writeFile(`${dir}/Show - 02.ja.srt`, jaSrt);

    const series = await t.host.anime.importSeries({ path: dir });
    const [ep1, ep2] = await t.host.anime.listEpisodes(series.id);
    const ep1Def = ep1?.subtitleTracks.find((tr) => tr.isDefault);
    expect(ep1Def).toMatchObject({ language: 'ja', format: 'vtt', origin: 'external' });
    expect((await t.host.anime.getCues(ep1Def!.id)).cues[0]?.ruby).toEqual([
      { base: '漢字', ruby: 'かんじ', charSpan: [0, 2] },
      { base: '読', ruby: 'よ', charSpan: [3, 4] },
    ]);

    const ep2Srt = ep2?.subtitleTracks.find((tr) => tr.format === 'srt');
    expect(ep2Srt?.isDefault).toBe(true);

    // Add .ja.vtt for episode 2 → auto-sync upgrades default from .ja.srt to .ja.vtt.
    await t.fs.writeFile(`${dir}/Show - 02.ja.vtt`, jaVtt);
    const [, ep2Upgraded] = await t.host.anime.listEpisodes(series.id);
    const ep2Vtt = ep2Upgraded?.subtitleTracks.find((tr) => tr.format === 'vtt');
    expect(ep2Vtt?.isDefault).toBe(true);
    expect(ep2Upgraded?.subtitleTracks.find((tr) => tr.id === ep2Srt!.id)?.isDefault).toBe(false);

    // User manually switches default back to .ja.srt → subsequent sync keeps manual choice.
    await t.host.anime.setDefaultTrack(ep2Upgraded!.id, ep2Srt!.id);
    await t.fs.writeFile(`${dir}/Show - 02.zh-CN.srt`, enc.encode('1\n00:00:01,000 --> 00:00:02,500\n阅读汉字\n'));
    const [, ep2AfterManual] = await t.host.anime.listEpisodes(series.id);
    expect(ep2AfterManual?.subtitleTracks.find((tr) => tr.isDefault)?.id).toBe(ep2Srt!.id);
  });

  it('removeEpisode(id, false) removes episode from IDB, prevents sync/rescan resurrection, updates series stats, and allows re-import', async () => {
    const t = await makeHost();
    await seedSeries(t);
    const series = await t.host.anime.importSeries({ path: ROOT });
    const [ep1, ep2] = await t.host.anime.listEpisodes(series.id);
    if (!ep1 || !ep2) throw new Error('missing episodes');

    await t.host.anime.saveProgress(ep2.id, { positionMs: 5000, durationMs: 60_000, updatedAt: 100 });
    await t.host.anime.saveProgress(ep1.id, { positionMs: 9000, durationMs: 60_000, updatedAt: 200 });
    const importedTrack = await t.host.anime.addSubtitleTrack(ep1.id, {
      fileName: 'extra.ja.srt',
      content: '1\n00:00:01,000 --> 00:00:02,000\n追加\n',
      language: 'ja',
    });

    const events: HostEvent[] = [];
    t.host.subscribe((e) => events.push(e));

    await t.host.anime.removeEpisode(ep1.id, false);
    expect(events).toContainEqual({ type: 'library-changed', scope: 'anime' });
    await expect(t.host.anime.getEpisode(ep1.id)).rejects.toMatchObject({ code: 'not-found' });

    // Managed imported track removed, but local video & sidecar files remain on disk.
    expect(await t.fs.stat(importedTrack.filePath!)).toBeUndefined();
    expect(await t.fs.stat(ep1.filePath)).toBeDefined();
    expect(await t.fs.stat(video('[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].ja.ass'))).toBeDefined();

    // Series keeps intact with updated episodeCount and recomputed lastWatchedEpisodeId.
    const updatedSeries = await t.host.anime.getSeries(series.id);
    expect(updatedSeries.episodeCount).toBe(1);
    expect(updatedSeries.lastWatchedEpisodeId).toBe(ep2.id);
    expect(updatedSeries.lastWatchedAt).toBe(100);

    // listEpisodes, listSeries, and rescanSeries do NOT resurrect ep1.
    expect((await t.host.anime.listEpisodes(series.id)).map((e) => e.id)).toEqual([ep2.id]);
    expect((await t.host.anime.listSeries())[0]?.episodeCount).toBe(1);
    await t.host.anime.rescanSeries(series.id);
    expect((await t.host.anime.listEpisodes(series.id)).map((e) => e.id)).toEqual([ep2.id]);

    // Removing the last episode leaves series intact with 0 episodes.
    await t.host.anime.removeEpisode(ep2.id, false);
    const emptySeries = await t.host.anime.getSeries(series.id);
    expect(emptySeries.episodeCount).toBe(0);
    expect(emptySeries.lastWatchedEpisodeId).toBeUndefined();
    expect(await t.host.anime.listEpisodes(series.id)).toEqual([]);

    // Explicit importSeries unexcludes all episodes in the folder.
    const restored = await t.host.anime.importSeries({ path: ROOT });
    expect(restored.episodeCount).toBe(2);
    expect((await t.host.anime.listEpisodes(restored.id)).map((e) => e.parsedName.episode)).toEqual([1, 2]);
  });

  it('removeEpisode(id, true) deletes video, sidecars, and untracked stem-matching subs while keeping sibling episodes intact', async () => {
    const t = await makeHost();
    await seedSeries(t);
    const series = await t.host.anime.importSeries({ path: ROOT });
    const [ep1, ep2] = await t.host.anime.listEpisodes(series.id);
    if (!ep1 || !ep2) throw new Error('missing episodes');

    // Add an untracked stem-matching sidecar after import.
    const untrackedVtt = video('[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].ja-orig.vtt');
    await t.fs.writeFile(untrackedVtt, new TextEncoder().encode('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n未追跡\n'));

    await t.host.anime.removeEpisode(ep1.id, true);

    expect(await t.fs.stat(ep1.filePath)).toBeUndefined();
    expect(await t.fs.stat(video('[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].en.srt'))).toBeUndefined();
    expect(await t.fs.stat(video('[SubsPlease] Sousou no Frieren - 01 (1080p) [ABCD1234].ja.ass'))).toBeUndefined();
    expect(await t.fs.stat(untrackedVtt)).toBeUndefined();

    // Sibling ep2 and its sidecar stay untouched.
    expect(await t.fs.stat(ep2.filePath)).toBeDefined();
    expect(await t.fs.stat(video('Frieren_02.ja.srt'))).toBeDefined();
    expect((await t.host.anime.listEpisodes(series.id)).map((e) => e.id)).toEqual([ep2.id]);
    expect((await t.host.anime.getSeries(series.id)).episodeCount).toBe(1);

    await expect(t.host.anime.removeEpisode('ep_missing', true)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('protects Ep10/Ep11/Ep12 subtitles in a season pack when deleting Ep1 with files (A2), and preserves excluded Ep10 subtitles when deleting Ep1 (A1)', async () => {
    const t = await makeHost();
    const enc = new TextEncoder();
    const srt = enc.encode('1\n00:00:01,000 --> 00:00:02,000\nテスト\n');

    // A2: Season subtitle pack (Ep1, Ep10, Ep11, Ep12) with only Ep1.mkv present.
    const packDir = 'file:///storage/emulated/0/Anime/SeasonPack';
    await t.fs.writeFile(`${packDir}/Ep1.mkv`, new Uint8Array(512));
    await t.fs.writeFile(`${packDir}/Ep1.ja.srt`, srt);
    await t.fs.writeFile(`${packDir}/Ep10.ja.srt`, srt);
    await t.fs.writeFile(`${packDir}/Ep11.ja.srt`, srt);
    await t.fs.writeFile(`${packDir}/Ep12.ja.srt`, srt);

    const packSeries = await t.host.anime.importSeries({ path: packDir });
    const [packEp1] = await t.host.anime.listEpisodes(packSeries.id);
    expect(packEp1?.subtitleTracks).toHaveLength(1);
    expect(packEp1?.subtitleTracks[0]?.filePath).toBe(`${packDir}/Ep1.ja.srt`);

    await t.host.anime.removeEpisode(packEp1!.id, true);
    expect(await t.fs.stat(`${packDir}/Ep1.mkv`)).toBeUndefined();
    expect(await t.fs.stat(`${packDir}/Ep1.ja.srt`)).toBeUndefined();
    expect(await t.fs.stat(`${packDir}/Ep10.ja.srt`)).toBeDefined();
    expect(await t.fs.stat(`${packDir}/Ep11.ja.srt`)).toBeDefined();
    expect(await t.fs.stat(`${packDir}/Ep12.ja.srt`)).toBeDefined();

    // A1: Ep1.mkv + Ep10.mkv -> exclude Ep10 (keep files) -> sync -> delete Ep1 (deleteFiles: true) -> Ep10.ja.srt survives!
    const exclDir = 'file:///storage/emulated/0/Anime/ExcludedSibling';
    await t.fs.writeFile(`${exclDir}/Ep1.mkv`, new Uint8Array(512));
    await t.fs.writeFile(`${exclDir}/Ep1.ja.srt`, srt);
    await t.fs.writeFile(`${exclDir}/Ep10.mkv`, new Uint8Array(512));
    await t.fs.writeFile(`${exclDir}/Ep10.ja.srt`, srt);

    const exclSeries = await t.host.anime.importSeries({ path: exclDir });
    const exclEps = await t.host.anime.listEpisodes(exclSeries.id);
    const ep1 = exclEps.find((e) => e.fileName === 'Ep1.mkv')!;
    const ep10 = exclEps.find((e) => e.fileName === 'Ep10.mkv')!;

    await t.host.anime.removeEpisode(ep10.id, false);
    const afterExcl = await t.host.anime.listEpisodes(exclSeries.id);
    expect(afterExcl).toHaveLength(1);
    expect(afterExcl[0]?.subtitleTracks.map((tr) => tr.filePath)).toEqual([`${exclDir}/Ep1.ja.srt`]);

    await t.host.anime.removeEpisode(ep1.id, true);
    expect(await t.fs.stat(`${exclDir}/Ep1.mkv`)).toBeUndefined();
    expect(await t.fs.stat(`${exclDir}/Ep1.ja.srt`)).toBeUndefined();
    expect(await t.fs.stat(`${exclDir}/Ep10.mkv`)).toBeDefined();
    expect(await t.fs.stat(`${exclDir}/Ep10.ja.srt`)).toBeDefined();
  });

  it('excludes episode and emits library-changed if fs.remove fails during deleteFiles: true, and prunes stale exclusions once file vanishes', async () => {
    const t = await makeHost();
    await seedSeries(t);
    const series = await t.host.anime.importSeries({ path: ROOT });
    const [ep1, ep2] = await t.host.anime.listEpisodes(series.id);
    if (!ep1 || !ep2) throw new Error('missing episodes');

    // Simulate EACCES on removing ep1 video file.
    const origRemove = t.fs.remove.bind(t.fs);
    let failTarget = true;
    t.fs.remove = async (path: string) => {
      if (failTarget && path === ep1.filePath) throw new Error('EACCES: permission denied');
      return origRemove(path);
    };

    const events: HostEvent[] = [];
    t.host.subscribe((e) => events.push(e));
    await expect(t.host.anime.removeEpisode(ep1.id, true)).rejects.toMatchObject({ code: 'io' });
    expect(events).toContainEqual({ type: 'library-changed', scope: 'anime' });
    // Even though ep1.filePath is still on disk, listEpisodes must NOT resurrect it.
    expect((await t.host.anime.listEpisodes(series.id)).map((e) => e.id)).toEqual([ep2.id]);

    // Once file disappears from disk, stale exclusion is pruned and re-adding the file imports it again.
    failTarget = false;
    await origRemove(ep1.filePath);
    expect((await t.host.anime.listEpisodes(series.id)).map((e) => e.id)).toEqual([ep2.id]);
    await t.fs.writeFile(ep1.filePath, new Uint8Array(1024));
    expect((await t.host.anime.listEpisodes(series.id)).map((e) => e.parsedName.episode)).toEqual([1, 2]);
  });

  it('extracts sidecar suffix labels consistently for mixed-case matched stems', async () => {
    const t = await makeHost();
    const dir = 'file:///storage/emulated/0/Anime/MixedCaseSidecar';
    await t.fs.writeFile(`${dir}/Sample - 01.mkv`, new Uint8Array(512));
    await t.fs.writeFile(`${dir}/sample - 01.Signs.ass`, fixtureBytes('subs/sample.ja.ass'));

    const series = await t.host.anime.importSeries({ path: dir });
    const [ep] = await t.host.anime.listEpisodes(series.id);
    expect(ep?.subtitleTracks).toHaveLength(1);
    expect(ep?.subtitleTracks[0]?.label).toBe('Signs · ASS');
  });
});
