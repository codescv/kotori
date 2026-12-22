import { describe, expect, it } from 'vitest';
import {
  PLAYBACK_SUBTITLE_FORMAT_RANK,
  isSafeExternalSidecarName,
  isUnclaimedSidecarStem,
  rankPlaybackSubtitleTrack,
  resolveDefaultSubtitleTrackId,
  stemMatches,
  type DefaultSubtitleTrackCandidate,
} from './sidecar';

describe('stemMatches', () => {
  it('matches identical stems and boundary-delimited suffixes, rejecting partial token prefixes', () => {
    expect(stemMatches('Sample - 1', 'Sample - 1')).toBe(true);
    expect(stemMatches('Sample - 1.ja', 'Sample - 1')).toBe(true);
    expect(stemMatches('Sample - 1 [CC]', 'Sample - 1')).toBe(true);
    expect(stemMatches('Sample - 1_en', 'Sample - 1')).toBe(true);
    expect(stemMatches('Sample - 1-alt', 'Sample - 1')).toBe(true);
    expect(stemMatches('Sample - 1(ja)', 'Sample - 1')).toBe(true);
    expect(stemMatches('Sample - 1（日本語）', 'Sample - 1')).toBe(true);
    expect(stemMatches('Sample - 1【字幕】', 'Sample - 1')).toBe(true);
    expect(stemMatches('Sample - 10.ja', 'Sample - 1')).toBe(false);
    expect(stemMatches('Other - 1.ja', 'Sample - 1')).toBe(false);
  });

  it('defaults to case-sensitive matching and supports explicit case-insensitive opt-in', () => {
    expect(stemMatches('sample - 01.ja', 'Sample - 01')).toBe(false);
    expect(stemMatches('sample - 01.ja', 'Sample - 01', { caseInsensitive: false })).toBe(false);
    expect(stemMatches('sample - 01.ja', 'Sample - 01', { caseInsensitive: true })).toBe(true);
    expect(stemMatches('SAMPLE - 010.ja', 'Sample - 01', { caseInsensitive: true })).toBe(false);
  });
});

describe('isUnclaimedSidecarStem', () => {
  it('allows unclaimed stem matches and protects sidecars claimed by a longer or equal sibling stem', () => {
    expect(isUnclaimedSidecarStem('Show.ja', 'Show', ['Show - 02'])).toBe(true);
    expect(isUnclaimedSidecarStem('Show - 02.ja', 'Show', ['Show - 02'])).toBe(false);
    expect(isUnclaimedSidecarStem('Ep1.ja', 'Ep1', ['Ep10'])).toBe(true);
    expect(isUnclaimedSidecarStem('Ep10.ja', 'Ep1', ['Ep10'])).toBe(false);
    expect(isUnclaimedSidecarStem('show.ja', 'Show', [], { caseInsensitive: true })).toBe(true);
    expect(isUnclaimedSidecarStem('show - 02.ja', 'Show', ['Show - 02'], { caseInsensitive: true })).toBe(false);
  });
});

describe('isSafeExternalSidecarName', () => {
  it('permits unclaimed stem-matched sidecars and guards against sibling collisions', () => {
    expect(
      isSafeExternalSidecarName({
        subFileName: 'Show.ja.srt',
        targetVideoName: 'Show.mp4',
        otherVideoNames: ['Show - 02.mp4'],
        fromDbTrack: false,
      }),
    ).toBe(true);

    expect(
      isSafeExternalSidecarName({
        subFileName: 'Show - 02.ja.srt',
        targetVideoName: 'Show.mp4',
        otherVideoNames: ['Show - 02.mp4'],
        fromDbTrack: true,
      }),
    ).toBe(false);
  });

  it('allows unique episode-number fallback only for DB-attached tracks', () => {
    expect(
      isSafeExternalSidecarName({
        subFileName: 'AltName_02.ja.srt',
        targetVideoName: '[Group] DemoShow - 02.mkv',
        otherVideoNames: ['[Group] DemoShow - 01.mkv'],
        fromDbTrack: true,
      }),
    ).toBe(true);

    expect(
      isSafeExternalSidecarName({
        subFileName: 'AltName_02.ja.srt',
        targetVideoName: '[Group] DemoShow - 02.mkv',
        otherVideoNames: ['[Group] DemoShow - 01.mkv'],
        fromDbTrack: false,
      }),
    ).toBe(false);

    // Rejects stale/corrupted DB tracks pointing to a different episode.
    expect(
      isSafeExternalSidecarName({
        subFileName: 'Ep10.ja.srt',
        targetVideoName: 'Ep1.mkv',
        otherVideoNames: [],
        fromDbTrack: true,
      }),
    ).toBe(false);

    // Rejects episode fallback when another sibling video shares the same episode number.
    expect(
      isSafeExternalSidecarName({
        subFileName: 'AltName_02.ja.srt',
        targetVideoName: '[Group] DemoShow - 02.mkv',
        otherVideoNames: ['OtherRelease - 02.mkv'],
        fromDbTrack: true,
      }),
    ).toBe(false);
  });
});

describe('playback subtitle ranking & default resolution', () => {
  const mkTrack = (
    id: string,
    overrides: {
      readonly origin?: DefaultSubtitleTrackCandidate['origin'];
      readonly format?: DefaultSubtitleTrackCandidate['format'];
      readonly language?: string;
      readonly filePath?: string | null;
      readonly isDefault?: boolean;
    } = {},
  ): DefaultSubtitleTrackCandidate => {
    const filePath = overrides.filePath === null ? undefined : (overrides.filePath ?? `/tmp/${id}`);
    return {
      id,
      origin: overrides.origin ?? 'external',
      format: overrides.format ?? 'srt',
      isDefault: overrides.isDefault ?? false,
      ...(overrides.language !== undefined ? { language: overrides.language } : {}),
      ...(filePath !== undefined ? { filePath } : {}),
    };
  };

  it('ranks playback formats vtt < ass < srt and penalizes unextracted embedded tracks by +500', () => {
    expect(PLAYBACK_SUBTITLE_FORMAT_RANK).toEqual({ vtt: 0, ass: 1, srt: 2 });

    const jaVtt = mkTrack('ja-vtt', { language: 'ja', format: 'vtt' });
    const jaAss = mkTrack('ja-ass', { language: 'ja', format: 'ass' });
    const jaSrt = mkTrack('ja-srt', { language: 'ja', format: 'srt' });
    const enVtt = mkTrack('en-vtt', { language: 'en', format: 'vtt' });
    const embUnextracted = mkTrack('emb-raw', { origin: 'embedded', language: 'ja', format: 'ass', filePath: null });
    const embExtracted = mkTrack('emb-ext', { origin: 'embedded', language: 'ja', format: 'ass', filePath: '/cache/s0.ass' });

    const prefs = ['ja', 'en'];
    expect(rankPlaybackSubtitleTrack(jaVtt, prefs)).toBe(0);
    expect(rankPlaybackSubtitleTrack(jaAss, prefs)).toBe(1);
    expect(rankPlaybackSubtitleTrack(jaSrt, prefs)).toBe(2);
    expect(rankPlaybackSubtitleTrack(enVtt, prefs)).toBe(10);
    expect(rankPlaybackSubtitleTrack(embExtracted, prefs)).toBe(1);
    expect(rankPlaybackSubtitleTrack(embUnextracted, prefs)).toBe(501);
  });

  it('picks initial default preferring preferred language, playable tracks, and vtt over ass/srt', () => {
    expect(resolveDefaultSubtitleTrackId([], ['ja'])).toBeUndefined();

    const tracks = [
      mkTrack('emb-ja', { origin: 'embedded', language: 'ja', format: 'ass', filePath: null }),
      mkTrack('ja-srt', { language: 'ja', format: 'srt' }),
      mkTrack('ja-vtt', { language: 'ja', format: 'vtt' }),
      mkTrack('en-vtt', { language: 'en', format: 'vtt' }),
    ];
    expect(resolveDefaultSubtitleTrackId(tracks, ['ja', 'en'])).toBe('ja-vtt');

    // Ready-to-play non-preferred language beats unextracted embedded preferred track when only those two exist.
    const onlyEmbVsEn = [
      mkTrack('emb-ja', { origin: 'embedded', language: 'ja', format: 'ass', filePath: null }),
      mkTrack('en-srt', { language: 'en', format: 'srt' }),
    ];
    expect(resolveDefaultSubtitleTrackId(onlyEmbVsEn, ['ja', 'en'])).toBe('en-srt');
  });

  it('upgrades untagged default only to a better playable track, never to an unextracted embedded track', () => {
    const untagged = mkTrack('untagged', { format: 'srt', isDefault: true });
    const embUnextracted = mkTrack('emb-ja', { origin: 'embedded', language: 'ja', format: 'ass', filePath: null });
    const jaSrt = mkTrack('ja-srt', { language: 'ja', format: 'srt' });

    expect(resolveDefaultSubtitleTrackId([untagged, embUnextracted], ['ja'])).toBe('untagged');
    expect(resolveDefaultSubtitleTrackId([untagged, embUnextracted, jaSrt], ['ja'])).toBe('ja-srt');
  });

  it('upgrades external srt default when a newly synced same-language external vtt arrives, and preserves manual overrides', () => {
    const jaSrt = mkTrack('ja-srt', { language: 'ja', format: 'srt', isDefault: true });
    const jaVtt = mkTrack('ja-vtt', { language: 'ja', format: 'vtt' });
    const enVtt = mkTrack('en-vtt', { language: 'en', format: 'vtt' });

    // Newly added same-language external .vtt upgrades default.
    expect(
      resolveDefaultSubtitleTrackId([jaSrt, jaVtt], ['ja'], { addedExternalIds: new Set(['ja-vtt']) }),
    ).toBe('ja-vtt');

    // Existing .vtt NOT in addedExternalIds does NOT override a manual switch back to .srt.
    expect(resolveDefaultSubtitleTrackId([jaSrt, jaVtt], ['ja'])).toBe('ja-srt');
    expect(
      resolveDefaultSubtitleTrackId([jaSrt, jaVtt, enVtt], ['ja'], { addedExternalIds: new Set(['en-vtt']) }),
    ).toBe('ja-srt');

    // Manual override to English is preserved even when Japanese track exists.
    const manualEn = mkTrack('en-srt', { language: 'en', format: 'srt', isDefault: true });
    const jaTrack = mkTrack('ja-vtt', { language: 'ja', format: 'vtt' });
    expect(
      resolveDefaultSubtitleTrackId([manualEn, jaTrack], ['ja'], { addedExternalIds: new Set(['ja-vtt']) }),
    ).toBe('en-srt');
  });
});
