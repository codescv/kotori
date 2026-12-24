---
feature: manga-reader
watches:
  - packages/ui/src/features/manga/**
  - packages/ui/dev/main.tsx
  - packages/ui/src/lib/manga.ts
  - e2e/manga-reader.spec.ts
---

# Manga Reader (`@manga-reader`)

## User-Facing Cues
- Library shows volume cover cards with OCR / raw badges (`vol-houkago-1` `.mokuro` 10 pages, `vol-hoshikuzu-raw-1` raw 6 pages in mock) and optional series filter chips (`manga-series-chips`).
- Reader supports 5 modes (`spread-rtl`, `spread-ltr`, `single-rtl`, `single-ltr`, `webtoon`); portrait / compact viewports default `spread-*` to `single-*` and move TOC + tools into `reader-bottom-dock`.
- `.mokuro` pages render clickable vertical speech bubbles (`BlockOverlay`); raw pages highlight the crop-to-explain `BubbleSelectTool`; Page Guide (`sparkle` icon) opens `PageGuideSheet`.

## Selectors (`data-testid`)
- Library: `data-testid="volume-<id>"`, `data-testid="delete-volume-btn-<id>"`, `data-testid="delete-volume-dialog"`, `data-testid="delete-volume-cancel-btn"`, `data-testid="delete-volume-confirm-btn"`, `data-testid="manga-import-btn"`, `data-testid="manga-import-dialog"`, `data-testid="manga-import-confirm-btn"`, `data-testid="manga-import-cancel-btn"`, `data-testid="manga-series-chips"`, `data-testid="volume-cache-explain-<id>"`.
- Reader chrome: `data-testid="manga-reader"`, `data-testid="toc-toggle"`, `data-testid="page-indicator"`, `data-testid="outlines-toggle"`, `data-testid="select-toggle"`, `data-testid="guide-toggle"`, `data-testid="reader-bottom-dock"`, `data-testid="immersive-page-hud"`.
- Stage & navigation: `data-testid="zoompan"`, `data-testid="spread"`, `data-testid="webtoon"`, `data-testid="scrubber-preview"`, `data-testid="jump-return-btn"`, `data-testid="next-volume-banner"`, `data-testid="zoom-reset-pill"`.
- Overlays & sheets: `data-testid="block-overlay-<index>"`, `data-testid="select-tool-<index>"`, `data-testid="select-tool-save-btn"`, `data-testid="manga-toc-sheet"`, `data-testid="cover-toggle"`, `data-testid="toc-page-<index>"`, `data-testid="page-guide"`, `data-testid="bottom-sheet-handle"`.

## Shortcuts & Gestures
- RTL (`spread-rtl` / `single-rtl`): `ArrowLeft` advances, `ArrowRight` goes back (LTR reverses).
- `Space` / `PageDown`: next spread · `PageUp`: previous spread · `Home` / `End`: first/last page.
- `F`: toggle immersive mode (hides top bar + bottom dock, shows `immersive-page-hud`).
- `Escape`: closes breakdown → TOC → select tool → immersive mode (in priority order).
- Mobile `BottomSheet`: tap `bottom-sheet-handle` toggles `peek` ↔ `expanded`; pull down handle/header/scroll-top body dismisses without stranding `scrollTop`.

## Observable Invariants
- Opening `vol-houkago-1` restores saved page index (`1` → page 2 in single, `2–3` in spread).
- Toggling `outlines-toggle` updates `manga.showBlockOutlines` and toggles `.show-outline` on `.k-block` elements.
- Turning to a spread that no longer contains the open breakdown's page auto-closes the breakdown panel.
- Opening TOC (`toc-toggle`) closes breakdown and guide; selecting `toc-page-<index>` jumps to that page and closes TOC; jumps `>= 3` pages surface `jump-return-btn`.
- On mobile (`390×844`), `AdaptiveSheet` renders `BottomSheet` (`data-snap="peek"` / `"expanded"`); expanding then collapsing or dismissing must leave body scroll unclamped/un-deadlocked.
- Page scrubbers (`.k-reader__scrubber-row` in mobile dock, desktop reader, and TOC sheet) display start/end page bounds ordered by reading direction (`total`…`1` for RTL, `1`…`total` for LTR) and paint a `primary` `--k-scrub-pct` track fill from the reading-start edge (`to left` when `.is-rtl`, `to right` otherwise).
- TOC dialogue count badges, jump-return pill, series filter chips, Page Guide notes, and no-cover placeholders render monochrome flat SVG icons (`<Icon />`) with zero color emojis.
- Raw-manga `BubbleSelectTool` resets its selection rectangle, result popover, and aborts any in-flight `ocrBubble` request immediately on page turn (zero cross-page leak or mis-saved blocks).
- `ImportVolumeDialog` (`manga-import-dialog`) locks `manga-import-confirm-btn` synchronously via a `busyRef` (`disabled` + `aria-busy="true"`, cancel/Escape disabled while in flight) so same-frame double clicks call `manga.importVolume` exactly once; errors unlock for retry. E2E reads the dev-harness-only `window.__kotoriMockCalls` counter to assert exact host-call counts.
- Volume delete confirm dialog (`delete-volume-dialog`) locks `delete-volume-confirm-btn` synchronously via `deletingVolumeRef` (`disabled` + `aria-busy="true"`, cancel/Escape blocked while in flight) so rapid double clicks invoke `manga.removeVolume` once with zero not-found error snackbar, unlocking on error for retry.
- `select-tool-save-btn` locks synchronously on first click (`disabled` + `aria-busy="true"` while `manga.addBlocks` is in flight) so rapid double-clicks write exactly one VLM block and errors unlock for retry.

## Gotchas
- `BottomSheet` ignores scrim click dismissal for `350ms` after opening (`openedAtRef`) to prevent accidental tap-through from mobile touch taps.
- Touch taps on `.k-block` schedule a `230ms` pick timer (`scheduleBlockTapPick`) so double-tap zoom cancels bubble opening cleanly.

## Source Anchors
- `packages/ui/src/features/manga/MangaLibrary.tsx`
- `packages/ui/src/features/manga/ImportVolumeDialog.tsx`
- `packages/ui/src/features/manga/reader/Reader.tsx`
- `packages/ui/src/features/manga/reader/BlockOverlay.tsx`
- `packages/ui/src/features/manga/reader/BubbleSelectTool.tsx`
- `packages/ui/src/features/manga/reader/PageCanvas.tsx`
- `packages/ui/src/features/manga/reader/SpreadLayout.tsx`
- `packages/ui/src/features/manga/reader/Webtoon.tsx`
- `packages/ui/src/features/manga/reader/PageGuideSheet.tsx`
- `packages/ui/src/components/m3/Sheet.tsx`
