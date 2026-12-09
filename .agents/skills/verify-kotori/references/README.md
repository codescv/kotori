---
full_sweep_triggers:
  - packages/core/src/**
  - packages/ui/src/app/Shell.tsx
  - packages/ui/src/app/routes.ts
  - packages/ui/src/app/App.tsx
  - packages/ui/src/theme/**
  - packages/ui/src/stores/settings.ts
  - packages/ui/src/hooks/useMediaQuery.ts
  - packages/ui/src/i18n/**
  - packages/ui/src/host/mock-host.ts
  - packages/ui/src/host/mock/**
  - packages/ui/dev/**
  - packages/ui/package.json
  - packages/ui/vite.config.ts
  - playwright.config.ts
  - e2e/helpers/**
  - pnpm-lock.yaml
---

# Kotori UI Feature Map Index

Master index for `scripts/select-features.mjs` and `pnpm test:e2e:feature`. Any change matching `full_sweep_triggers` forces `mode: "full"` (all 6 features). Changes to shared UI primitives (e.g. `components/m3/Sheet.tsx`, `components/breakdown/RubyText.tsx`) are automatically traced upward via the static TS/TSX reverse import graph under `packages/ui/src/`.

## Features

| Feature | E2E Tag | Map | Scope |
| --- | --- | --- | --- |
| `anime-player` | `@anime-player` | [anime-player.md](./features/anime-player.md) | Anime library, series detail, video player, subtitle overlay/tracks, transcript |
| `manga-reader` | `@manga-reader` | [manga-reader.md](./features/manga-reader.md) | Manga library, RTL/LTR/webtoon reader, OCR bubbles, TOC, BottomSheet gestures |
| `ai-breakdown` | `@ai-breakdown` | [ai-breakdown.md](./features/ai-breakdown.md) | Unified 0-tab breakdown panel, chunk/vocab highlight sync, audio replay, follow-up |
| `batch-ai-cache` | `@batch-ai-cache` | [batch-ai-cache.md](./features/batch-ai-cache.md) | Episode/season/volume batch explain cache, global bar, progress pill, transcript badges |
| `resource-hub` | `@resource-hub` | [resource-hub.md](./features/resource-hub.md) | Downloads tasks, Nyaa anime search, Jimaku subtitles, mokuro.moe manga catalog |
| `navigation-and-settings` | `@navigation-and-settings` | [navigation-and-settings.md](./features/navigation-and-settings.md) | NavRail/NavBar shell, route history & back stack, persona dialog, settings & updater |

## Dev Harness Quick URLs (`packages/ui/dev/main.tsx`)

- `/?tab=anime|manga|downloads|settings&latency=0`
- `/?episode=series-kotori-ep1&latency=0`
- `/?volume=vol-houkago-1&latency=0`
- `/?explain=食べてんじゃねぇよ！&focus=3&latency=0`
- `&theme=dark|light` overrides system color scheme.
