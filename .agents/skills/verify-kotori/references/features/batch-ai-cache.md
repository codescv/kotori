---
feature: batch-ai-cache
watches:
  - packages/ui/src/features/ai-cache/**
  - packages/ui/src/features/anime/player/useSubtitleCacheStatus.ts
  - e2e/smoke-all.spec.ts
---

# Batch AI Cache (`@batch-ai-cache`)

## User-Facing Cues
- Entry points trigger background batch caching (`useAiCacheStore`):
  - Anime `SeriesDetail`: whole-season button (`series-cache-explain-all`) and per-episode compact button (`episode-cache-explain-<id>`).
  - Anime `Player`: header/toolbar button (`player-cache-explain-btn`).
  - Manga `MangaLibrary`: per-volume card button (`volume-cache-explain-<id>`); `Reader`: icon button (`manga-cache-explain-btn`) + floating pill (`manga-cache-progress`).
- While a job runs for an off-screen target (e.g. started from library or navigating away from player/reader), `Shell` displays `ai-cache-global-bar` at the top of `<main>` with live progress and 1-tap cancel.

## Selectors (`data-testid`)
- Global bar & pill: `data-testid="ai-cache-global-bar"`, `data-testid="ai-cache-global-progress"`, `data-testid="ai-cache-global-cancel"`, `data-testid="manga-cache-progress"`.
- Trigger buttons: `data-testid="series-cache-explain-all"`, `data-testid="episode-cache-explain-<id>"`, `data-testid="player-cache-explain-btn"`, `data-testid="volume-cache-explain-<id>"`, `data-testid="manga-cache-explain-btn"`.
- Transcript live badges: `data-testid="cue-cached"` (`✦`), `data-testid="cue-caching"` (`◌`).

## Shortcuts & Gestures
- `CacheExplainButton` stops click and `Enter`/`Space` keydown propagation so clicking it inside a series/volume card or episode row never accidentally opens the player/reader.
- Clicking an active `CacheExplainButton` cancels the running/queued job immediately while preserving already cached sentences.

## Observable Invariants
- Jobs run FIFO one target at a time (`queued` → `checking` → optional `ocr` for raw manga → `explaining` → `done` | `cancelled` | `error`).
- `AiCacheGlobalBar` hides when the only active job matches the currently open `Player` (`anime:<episodeId>`) or `Reader` (`manga:<volumeId>`), and reappears immediately upon navigating to another screen.
- When a job ends or is cancelled mid-chunk, `cachingTags` clears completely so no transcript row remains stuck on `◌` (`cue-caching`).
- Button exposes `data-phase` (`idle` | `queued` | `checking` | `ocr` | `explaining` | `done` | `cancelled` | `error`) and transitions to `done` with check icon once complete.
- `variant="icon"` renders the outlined `cacheAi` glyph on a transparent standard icon button when idle/complete/error, and applies a `secondary-container` tonal highlight circle only while active (`.is-active`, keeping contrast in `PlayerHud`).
- Manga library volume-card cache buttons (`volume-cache-explain-<id>`) keep their labels fully legible without ellipsis clipping across expanded desktop (`>= 208px` cards) and compact viewports.

## Gotchas
- Requires `settings.ai.cacheEnabled === true`; if disabled, `runJob` transitions the job to `error` and shows an error snackbar.
- On `MockPlatformHost` with `?latency=0`, single-episode / `.mokuro` volume caching completes quickly; use default latency (`120ms`) when testing in-flight cancel or `ai-cache-global-bar`.

## Source Anchors
- `packages/ui/src/features/ai-cache/useAiCacheStore.ts`
- `packages/ui/src/features/ai-cache/AiCacheGlobalBar.tsx`
- `packages/ui/src/features/ai-cache/CacheExplainButton.tsx`
- `packages/ui/src/features/ai-cache/runner.ts`
- `packages/ui/src/features/ai-cache/collect.ts`
- `packages/ui/src/features/ai-cache/tracks.ts`
- `packages/ui/src/features/anime/player/useSubtitleCacheStatus.ts`
