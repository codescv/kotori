---
feature: anime-player
watches:
  - packages/ui/src/features/anime/**
  - packages/ui/src/lib/cues.ts
  - e2e/anime-player.spec.ts
---

# Anime Player (`@anime-player`)

## User-Facing Cues
- Library grid shows series cards (`series-kotori`, `series-hoshikuzu` in mock) plus a continue-watching card when `lastWatchedEpisodeId` exists.
- Clicking a series opens `SeriesDetail` with episode list, metadata edit, rescan, auto-Jimaku, and batch season cache; clicking an episode opens `Player`.
- Desktop (`≥ 840×500`) renders split-pane player + docked `SideSheet` (`Transcript` / `AI Breakdown` tabs); compact portrait renders inline transcript + `BottomSheet` for AI breakdown; fullscreen/mobile-landscape uses floating `PlayerHud`.
- Unplayable media (including mock `mock://media/*`) falls back transparently to a virtual wall clock (`clock.simulated`) so subtitles, seek, repeat, and breakdown stay usable.

## Selectors (`data-testid`)
- Library & Series: `data-testid="series-<id>"`, `data-testid="anime-import-btn"`, `data-testid="anime-import-dialog"`, `data-testid="anime-import-confirm-btn"`, `data-testid="anime-import-cancel-btn"`, `data-testid="edit-series-btn"`, `data-testid="edit-series-dialog"`, `data-testid="edit-series-cancel-btn"`, `data-testid="edit-series-save-btn"`, `data-testid="series-auto-jimaku-btn"`, `data-testid="series-episodes-empty"`, `data-testid="delete-episode-btn-<id>"`, `data-testid="delete-episode-dialog"`, `data-testid="delete-episode-cancel-btn"`, `data-testid="delete-episode-confirm-btn"`.
- Player & HUD: `data-testid="player"`, `data-testid="player-hud"`, `data-testid="player-time"`, `data-testid="blind-toggle"`, `data-testid="speed-button"`, `data-testid="fullscreen-toggle"`, `data-testid="player-panel-pane"`, `data-testid="subs-hidden-badge"`, `data-testid="repeat-count"`.
- Subtitles & Tracks: `data-testid="overlay-cue"`, `data-testid="overlay-secondary-cue"`, `data-testid="sub-overlay-hidden"`, `data-testid="track-furigana-mode"`, `data-testid="track-delay-primary"`, `data-testid="track-delay-secondary"`, `data-testid="track-secondary-off"`, `data-testid="track-add-file"`, `data-testid="track-auto-jimaku"`, `data-testid="add-subtitle-dialog"`, `data-testid="add-subtitle-cancel-btn"`, `data-testid="add-subtitle-confirm-btn"`.
- Transcript: `data-testid="transcript-row"`, `data-testid="transcript-actor"`, `data-testid="transcript-secondary"`, `data-testid="cue-cached"`, `data-testid="cue-caching"`.

## Shortcuts & Gestures
- `Space`: play/pause · `ArrowLeft` / `ArrowRight`: previous/next cue · `R`: repeat current cue · `B`: toggle blind mode (hide subtitles) · `Escape`: close breakdown/drawer/fullscreen.
- Stage double-tap left 35% / right 35%: prev/next cue · center 30%: play/pause (immersive) or fullscreen · long-press 450 ms: temporary `2×` speed (`data-testid="longpress-speed-badge"`).

## Observable Invariants
- Toggling blind mode (`B` or `blind-toggle`) swaps `overlay-cue` for `sub-overlay-hidden` and displays `subs-hidden-badge`.
- Speed menu (`speed-button`) and subtitle track menu portal to `document.body` (or `fullscreenElement`) and clamp within viewport margins (`8px` inset, max 60% height).
- Clicking any character in `overlay-cue` pauses playback and opens AI breakdown focused on that char index; clicking a transcript timestamp seeks without opening breakdown.
- ASS karaoke per-character cues merge when `mergeKaraokeCues` is true; comments/drawings never render; long transcripts (`> 80` rows) virtualize cleanly.
- Compact player decode notice (`.k-player__notice`) shares the `8px + safe-area` horizontal inset of `.k-player__compact-transcript`, and transcript auto-follow aligns scrolled rows to whole-row boundaries below the toolbar divider so no clipped speaker-tag sliver protrudes.
- `EditSeriesDialog` guards initial and manual AniList searches with a shared monotonic request sequence so slow earlier responses never overwrite newer search results or cleared fallback candidates, and locks `edit-series-save-btn` synchronously via an ownership-checked `savingOpRef` (`disabled` + `aria-busy="true"`, cancel/Escape blocked while saving) so rapid double clicks call `anime.updateSeries` once.
- Single-episode delete confirm (`delete-episode-dialog`) locks `delete-episode-confirm-btn` synchronously via an ownership-checked `deletingEpisodeOpRef` (`disabled` + `aria-busy="true"`, cancel/Escape blocked while in flight) so same-frame double clicks call `anime.removeEpisode` once with zero not-found error toast, unlocking on error for retry.
- Auto-fetch Jimaku (`series-auto-jimaku-btn` and `track-auto-jimaku`) shares a synchronous per-series lock in `useAnimeStore` (`disabled` + `aria-busy` while in flight, unlocking on completion or error), paired with host/server-side `autoFetchJimaku` coalescing and active download deduplication so rapid double-clicks create only one round of subtitle tasks.
- `ImportSeriesDialog` (`anime-import-dialog`) locks `anime-import-confirm-btn` synchronously via a `busyRef` (`disabled` + `aria-busy="true"`, cancel/Escape disabled while in flight) so same-frame double clicks call `anime.importSeries` exactly once and open the new series once.
- Manual subtitle import (`add-subtitle-dialog`) synchronously locks `add-subtitle-confirm-btn` (`disabled` + `aria-busy` + `<LinearProgress />`, disabling cancel/close while in flight and unlocking cleanly on error for retry) so rapid clicks never import duplicate tracks.

## Gotchas
- On compact portrait / sidecar (`480×800`), `Player` mounts `.k-player__compact-transcript` below controls and omits the desktop `SideSheet` (`player-panel-pane` is only in expanded/immersive layouts).
- Mock `series-kotori-ep1` resumes at `45_000 ms`, and clicking a transcript timestamp or `ArrowLeft`/`ArrowRight` seeks to `startMs - seekPaddingMs` (`200 ms` pre-roll); while paused the clock sits `200 ms` before the cue starts, so start playback briefly (`Space`) to render `overlay-cue`.

## Source Anchors
- `packages/ui/src/features/anime/AnimeLibrary.tsx`
- `packages/ui/src/features/anime/ImportSeriesDialog.tsx`
- `packages/ui/src/features/anime/SeriesDetail.tsx`
- `packages/ui/src/features/anime/EditSeriesDialog.tsx`
- `packages/ui/src/features/anime/player/Player.tsx`
- `packages/ui/src/features/anime/player/PlayerHud.tsx`
- `packages/ui/src/features/anime/player/SubtitleOverlay.tsx`
- `packages/ui/src/features/anime/player/SubtitleTrackMenu.tsx`
- `packages/ui/src/features/anime/player/TranscriptPanel.tsx`
- `packages/ui/src/features/anime/player/usePlayerSync.ts`
- `packages/ui/src/components/m3/Menu.tsx`
