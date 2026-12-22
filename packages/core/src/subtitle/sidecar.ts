/**
 * Pure, zero-I/O anime sidecar subtitle ownership and playback track ranking
 * policies shared across `@kotori/host-node` and `@kotori/host-android`.
 *
 * Filesystem / symlink traversal, directory-equality checks, and actual file
 * deletion remain strictly host-side.
 */
import type { Id, LanguageTag, SubtitleFormat, SubtitleTrack } from '../types';
import { parseEpisodeName } from './episode-name';

/** Options controlling stem prefix matching. */
export interface StemMatchOptions {
  /** Compare stems case-insensitively (default `false` to preserve POSIX case-sensitive semantics). */
  readonly caseInsensitive?: boolean;
}

const STEM_BOUNDARY_RE = /[.\s_\-[(（【]/;

function fileNameStem(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot <= 0 ? fileName : fileName.slice(0, dot);
}

/**
 * True when `subStem` belongs to `videoStem`: identical or immediately followed
 * by a boundary separator (`.`, whitespace, `_`, `-`, `[`, `(`, `（`, `【`).
 *
 * Prevents e.g. `Show - 10.ja` from matching `Show - 1`.
 */
export function stemMatches(subStem: string, videoStem: string, options?: StemMatchOptions): boolean {
  const sub = options?.caseInsensitive ? subStem.toLowerCase() : subStem;
  const video = options?.caseInsensitive ? videoStem.toLowerCase() : videoStem;
  if (!sub.startsWith(video)) return false;
  const next = sub.charAt(video.length);
  return next === '' || STEM_BOUNDARY_RE.test(next);
}

/**
 * True when `subStem` matches `targetStem` AND is not claimed by any sibling
 * video stem in `otherVideoStems` with equal or longer matching prefix.
 *
 * Used during episode deletion to ensure removing `Show.mp4` never deletes
 * `Show - 02.ja.srt` when `Show - 02.mp4` exists as a sibling.
 */
export function isUnclaimedSidecarStem(
  subStem: string,
  targetStem: string,
  otherVideoStems: Iterable<string>,
  options?: StemMatchOptions,
): boolean {
  if (!stemMatches(subStem, targetStem, options)) return false;
  for (const otherStem of otherVideoStems) {
    if (stemMatches(subStem, otherStem, options) && otherStem.length >= targetStem.length) {
      return false;
    }
  }
  return true;
}

export interface SafeExternalSidecarInput {
  /** Basename of the candidate subtitle file (caller must enforce same-directory check). */
  readonly subFileName: string;
  /** Basename of the episode video being deleted. */
  readonly targetVideoName: string;
  /** Basenames of all other sibling videos in the same directory (on disk or in DB). */
  readonly otherVideoNames: Iterable<string>;
  /** True when the candidate came from an attached DB track (enables unique episode-number fallback). */
  readonly fromDbTrack: boolean;
  /** Compare stems case-insensitively (default `false`). */
  readonly caseInsensitive?: boolean;
}

/**
 * Pure ownership guard for deleting an external sidecar file alongside an
 * episode. Callers MUST still verify that the subtitle resides in the same
 * directory as the video and handle symlinks / non-regular files safely.
 */
export function isSafeExternalSidecarName(input: SafeExternalSidecarInput): boolean {
  const opts: StemMatchOptions | undefined =
    input.caseInsensitive === undefined ? undefined : { caseInsensitive: input.caseInsensitive };
  const subStem = fileNameStem(input.subFileName);
  const targetStem = fileNameStem(input.targetVideoName);
  const otherNames = [...input.otherVideoNames];
  if (stemMatches(subStem, targetStem, opts)) {
    return isUnclaimedSidecarStem(
      subStem,
      targetStem,
      otherNames.map(fileNameStem),
      opts,
    );
  }
  if (input.fromDbTrack) {
    const targetEpNum = parseEpisodeName(input.targetVideoName).episode;
    if (targetEpNum !== undefined) {
      const subEpNum = parseEpisodeName(input.subFileName).episode;
      if (subEpNum === targetEpNum) {
        const claimedByOther = otherNames.some(
          (otherName) =>
            stemMatches(subStem, fileNameStem(otherName), opts) ||
            parseEpisodeName(otherName).episode === subEpNum,
        );
        return !claimedByOther;
      }
    }
  }
  return false;
}

/**
 * Playback format preference within the same language: WebVTT (preserves inline
 * `<ruby>` furigana) > ASS > SRT.
 *
 * Intentionally opposite to Jimaku download preference (`ass > srt > vtt` in
 * `acquire/jimaku.ts`), where archival `.ass` releases are preferred at
 * acquisition time.
 */
export const PLAYBACK_SUBTITLE_FORMAT_RANK: Readonly<Record<SubtitleFormat, number>> = {
  vtt: 0,
  ass: 1,
  srt: 2,
};

export type PlaybackSubtitleTrackRankable = Pick<SubtitleTrack, 'language' | 'format' | 'origin' | 'filePath'>;

/**
 * Rank a subtitle track for playback default selection (lower is better).
 *
 * Ordering:
 * 1. Preferred language index (`index * 10`, unpreferred/untagged = `1000`).
 * 2. Unextracted embedded tracks (`origin === 'embedded' && !filePath`) incur a `+500` penalty.
 * 3. Format tie-breaker via {@link PLAYBACK_SUBTITLE_FORMAT_RANK} (`vtt < ass < srt`).
 */
export function rankPlaybackSubtitleTrack(
  track: PlaybackSubtitleTrackRankable,
  preferredLanguages: readonly LanguageTag[],
): number {
  const langIndex = track.language ? preferredLanguages.indexOf(track.language) : -1;
  const langRank = (langIndex < 0 ? 100 : langIndex) * 10;
  const unextractedPenalty = track.origin === 'embedded' && !track.filePath ? 500 : 0;
  const formatRank = PLAYBACK_SUBTITLE_FORMAT_RANK[track.format] ?? 9;
  return langRank + unextractedPenalty + formatRank;
}

export type DefaultSubtitleTrackCandidate = Pick<
  SubtitleTrack,
  'id' | 'language' | 'format' | 'origin' | 'filePath' | 'isDefault'
>;

export interface ResolveDefaultSubtitleTrackOptions {
  /** IDs of external sidecar tracks newly discovered during this sync pass. */
  readonly addedExternalIds?: ReadonlySet<Id>;
}

/**
 * Resolve which subtitle track should be the episode default:
 * - When no track is marked default, picks the best-ranked track.
 * - When the current default has no detected language, upgrades it to a
 *   better-ranked playable (non-embedded or already extracted) track.
 * - When the current default is an external `.srt` track and a newly added
 *   external `.vtt` track of the same language arrives, upgrades to the `.vtt`.
 * - Otherwise preserves the current default (respecting manual user overrides).
 *
 * @returns The resolved default track ID, or `undefined` when `tracks` is empty.
 */
export function resolveDefaultSubtitleTrackId(
  tracks: readonly DefaultSubtitleTrackCandidate[],
  preferredLanguages: readonly LanguageTag[],
  options?: ResolveDefaultSubtitleTrackOptions,
): Id | undefined {
  if (tracks.length === 0) return undefined;
  const rank = (t: DefaultSubtitleTrackCandidate): number =>
    rankPlaybackSubtitleTrack(t, preferredLanguages);
  const currentDefault = tracks.find((t) => t.isDefault);
  if (!currentDefault) {
    return [...tracks].sort((a, b) => rank(a) - rank(b))[0]?.id;
  }
  const playable = tracks.filter((t) => t.origin !== 'embedded' || Boolean(t.filePath));
  if (currentDefault.language === undefined) {
    const best = [...playable].sort((a, b) => rank(a) - rank(b))[0];
    if (best && best.id !== currentDefault.id && rank(best) < rank(currentDefault)) {
      return best.id;
    }
    return currentDefault.id;
  }
  const addedExternalIds = options?.addedExternalIds;
  if (
    addedExternalIds &&
    addedExternalIds.size > 0 &&
    currentDefault.origin === 'external' &&
    currentDefault.format === 'srt'
  ) {
    const addedVtt = playable
      .filter(
        (t) =>
          addedExternalIds.has(t.id) &&
          t.origin === 'external' &&
          t.format === 'vtt' &&
          t.language === currentDefault.language,
      )
      .sort((a, b) => rank(a) - rank(b))[0];
    if (addedVtt && addedVtt.id !== currentDefault.id && rank(addedVtt) < rank(currentDefault)) {
      return addedVtt.id;
    }
  }
  return currentDefault.id;
}
