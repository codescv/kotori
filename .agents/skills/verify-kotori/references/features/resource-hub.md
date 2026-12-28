---
feature: resource-hub
watches:
  - packages/ui/src/features/downloads/**
  - e2e/smoke-all.spec.ts
---

# Resource Hub (`@resource-hub`)

## User-Facing Cues
- `DownloadsPage` organizes four sub-tabs (`tasks`, `anime`, `subtitles`, `manga`) inside a swipeable `TabPager` (`downloads-tabpanel` with `data-active-tab`).
- **Tasks (`DownloadList`)**: lists active/completed download tasks with status badge, percentage, pause/resume/cancel/remove controls; active count drives nav badge.
- **Anime (`NyaaSearch`)**: primary M3 `SegmentedButton` browse-mode switcher (`nyaa-mode-bar`: two-stage AniList discovery vs direct torrent search) paired with a mode-aware search input label, secondary Stage-1 series sort/count bar (`nyaa-series-sort-bar`), and Stage-2 series detail pane with Nyaa torrents + paired Jimaku subtitles.
- **Subtitles (`JimakuSearch`)**: shows missing API key CTA linking to Settings when `jimakuApiKey` is empty; searches Jimaku entries → drills into episode `.ass`/`.srt` files.
- **Manga (`MokuroCatalogBrowser`)**: browses `mokuro.moe` series cards with filter/sort chips, owns badge (`mokuro-series-owned`), drills into volume cards with single/batch download or open-in-reader.

## Selectors (`data-testid`)
- Page & tasks: `data-testid="downloads-tabpanel"`, `data-testid="task-<id>"`, `data-testid="task-status"`, `data-testid="task-percent"`, `data-testid="task-pause-btn"`, `data-testid="task-resume-btn"`, `data-testid="task-cancel-btn"`, `data-testid="task-remove-btn"`.
- Nyaa: `data-testid="nyaa-mode-bar"`, `data-testid="nyaa-series-sort-bar"`, `data-testid="anime-series-card"`, `data-testid="back-to-series-list"`, `data-testid="series-detail-banner"`, `data-testid="nyaa-detail-pane"`, `data-testid="nyaa-filters-toggle"`, `data-testid="nyaa-category-row"`, `data-testid="nyaa-sort-row"`, `data-testid="nyaa-result"`, `data-testid="series-jimaku-panel"`, `data-testid="series-jimaku-file"`.
- Mokuro: `data-testid="mokuro-series-owned"`, `data-testid="mokuro-download-all"`, `data-testid="mokuro-open-library"`.

## Shortcuts & Gestures
- Horizontal swipes step across `tasks` ↔ `anime` ↔ `subtitles` ↔ `manga`, and at edges (`tasks` / `manga`) chain into `Shell` top-level tab swipes.
- System/browser back (`useBackInterceptor`) unwinds series/entry detail views (`NyaaSearch`, `JimakuSearch`, `MokuroCatalogBrowser`) before switching tabs.

## Observable Invariants
- Clicking each sub-tab updates `downloads-tabpanel[data-active-tab]` (`tasks`, `anime`, `subtitles`, `manga`) and mounts only the active sub-tab at rest.
- In `NyaaSearch`, switching modes in `nyaa-mode-bar` (`role="radiogroup"`) dynamically updates the search input label between anime discovery and direct torrent search prompts, toggles `nyaa-series-sort-bar`, and keeps unselected options on 18px outlined icons (`movieOutlined` / `magnet`) with `--md-sys-color-on-surface-variant` foreground across light and dark themes.
- On compact viewports, Nyaa collapses category/sort chips behind `nyaa-filters-toggle` (`aria-expanded`); expanding reveals `nyaa-category-row` and `nyaa-sort-row`.
- In `MokuroCatalogBrowser`, already-owned series display `mokuro-series-owned` on the series card; matching owned volumes show `mokuro-open-library`, and multi-volume unowned series show `mokuro-download-all`.
- In `NyaaSearch` and `JimakuSearch`, rapidly switching series/entries or returning to the list discards stale out-of-order async responses (torrents, Jimaku subtitles, and errors) so slow prior requests never overwrite the active selection.
- Download buttons across `MokuroCatalogBrowser` (single volume and `mokuro-download-all`), `JimakuSearch`, and `NyaaSearch` (torrents and integrated subtitles) lock synchronously while `host.downloads.start` is in flight to prevent duplicate tasks on rapid double-click, and unlock automatically on error for retry.
- In `DownloadList`, row action buttons (`task-pause-btn`, `task-resume-btn`, `task-cancel-btn`, `task-remove-btn`) share a synchronous per-row in-flight/post-remove lock (`disabled` + `aria-busy="true"` on the active button) so rapid same-frame double-clicks or concurrent row clicks fire at most one host request, keeping removed rows locked until unmount while unlocking on error for retry.
- Zero horizontal overflow across desktop, mobile (`390×844`), and sidecar (`480×800`) viewports on all four sub-tabs.

## Gotchas
- `anilist.ts` attempts live `https://graphql.anilist.co` fetches in real browsers and falls back to `FALLBACK_ANIME_CATALOG` (whose `coverUrl`s point to `s4.anilist.co`). E2E tests should intercept `graphql.anilist.co` / `s4.anilist.co` to keep runs offline, fast, and free of network console errors.

## Source Anchors
- `packages/ui/src/features/downloads/DownloadsPage.tsx`
- `packages/ui/src/features/downloads/DownloadList.tsx`
- `packages/ui/src/features/downloads/NyaaSearch.tsx`
- `packages/ui/src/features/downloads/JimakuSearch.tsx`
- `packages/ui/src/features/downloads/MokuroCatalogBrowser.tsx`
- `packages/ui/src/features/downloads/anilist.ts`
- `packages/ui/src/features/downloads/useDownloadLocks.ts`
- `packages/ui/src/features/downloads/useDownloadsStore.ts`
