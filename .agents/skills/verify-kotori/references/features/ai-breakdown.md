---
feature: ai-breakdown
watches:
  - packages/ui/src/components/breakdown/**
  - packages/ui/src/components/m3/Sheet.tsx
  - packages/ui/src/stores/breakdown.ts
  - packages/ui/src/stores/dict.ts
  - packages/ui/src/lib/clipboard.ts
  - packages/ui/src/lib/explanation.ts
  - packages/ui/src/lib/tts.ts
  - e2e/ai-breakdown.spec.ts
---

# AI Breakdown (`@ai-breakdown`)

## User-Facing Cues
- Unified 0-tab flow rendered inside `SideSheet` (desktop) or `BottomSheet` (mobile/portrait): optional manga `breakdown-bubble-crop`, sticky `breakdown-sentence` (`RubyText`), register/tone tags + audio pills, `breakdown-translation-row`, semantic `ChunkCard` list with inline grammar & active-expanded vocab, and `FollowUpThread`.
- Subtitle sources show `breakdown-replay-audio`, `breakdown-slow-audio` (0.75×), and `breakdown-shadow-audio` (listen → speak countdown → compare); manga/manual sources show `breakdown-tts-sentence`.

## Selectors (`data-testid`)
- Root & loading: `data-testid="ai-breakdown-panel"`, `data-testid="breakdown-loading"`, `data-testid="breakdown-sentence"`, `data-testid="breakdown-bubble-crop"`.
- Sentence meta & audio: `data-testid="breakdown-translation-row"`, `data-testid="breakdown-omitted"`, `data-testid="breakdown-dialogue-relation"`, `data-testid="breakdown-cultural-note"`, `data-testid="breakdown-degraded"`, `data-testid="breakdown-degraded-regenerate"`, `data-testid="breakdown-replay-audio"`, `data-testid="breakdown-slow-audio"`, `data-testid="breakdown-shadow-audio"`, `data-testid="breakdown-tts-sentence"`, `data-testid="breakdown-copy-sentence"`.
- Chunks, grammar & vocab: `data-testid="chunk-<id>"`, `data-testid="chunk-reading-<id>"`, `data-testid="chunk-grammar-<id>"`, `data-testid="chunk-vocab-chip-<id>"`, `data-testid="breakdown-orphan-vocab"`, `data-testid="pitch-downstep"`, `data-testid="vocab-uncertain-candidates"`, `data-testid="vocab-candidate-list"`.
- Follow-up: `data-testid="msg-<role>"`, `data-testid="msg-streaming"`.

## Shortcuts & Gestures
- `Escape`: closes the breakdown sheet/panel (intercepted by Player, Reader, and BottomSheet).
- `Enter` / `Space` on a focused `ChunkCard`: selects that chunk.
- Horizontal swipe (`≥ 48px`, away from 24px viewport edges and interactive controls) steps to next/previous chunk on touch devices.

## Observable Invariants
- Clicking a character in `breakdown-sentence` activates its containing `ChunkCard` (`aria-current="true"`, `.is-active`) and paints highlight spans back onto the subtitle cue / manga bubble with zero network calls.
- Clicking an inactive `ChunkCard` or `chunk-vocab-chip-<id>` updates `focusCharIndex`, expands its full vocab entries, and highlights that chunk's span in the sticky sentence.
- Same-sentence re-clicks (`useBreakdownStore.open`) mutate only `focusCharIndex` (0 ms, no `ai.explain` network call); new sentences abort any previous in-flight `AbortController`.
- Opening with chunk #0 (or no focus) anchors scroll container at `scrollTop = 0` so sticky sentence, translation, and first chunk remain immediately visible.
- Sticky `breakdown-sentence` header reserves vertical breathing room for `<rt>` furigana above a `1px` `outline-variant` bottom divider, and activating any chunk card (`index > 0`) snaps scroll alignment to whole-card boundaries (`computeAlignedChunkScrollTop`) so no preceding card or sentence block is left half-sliced under the sticky edge.
- Spoken evolution callouts (`.k-chunk-card__spoken`) constrain content to `minmax(0, 1fr)` with zero horizontal overflow/scrollbar and display optional `formality` as a labeled `role="meter"` `.k-formality` pill inside `.k-chunk-card__spoken-head` above the wrapped derivation text.
- Active chunk highlights (`.k-glyph.is-hl`) in `breakdown-sentence`, `overlay-cue`, and transcript rows render as one continuous capsule with uniform fill, shared outer hairline border, and horizontal start/end spacing; a focused sub-word (`.k-glyph.is-hl.is-focus`) uses only a lightweight underline without splitting the fill or introducing interior rounded corners (standalone `.k-glyph.is-focus:not(.is-hl)` stays pill-highlighted while loading).
- All breakdown UI chrome (audio/slow/shadow/TTS pills, textbook/spoken/grammar/nuance rows, dialogue relation, cultural note, bubble crop hints, dictionary group headings, and vocab TTS controls) renders uniform monochrome flat SVG icons (`<Icon />`) with zero color emojis.
- Clicking `breakdown-copy-sentence` copies the original sentence via `navigator.clipboard.writeText` with an automatic `execCommand('copy')` fallback when clipboard permissions are restricted, updates `data-copy-state` (`copied` / `failed`) + button icon briefly, and surfaces a confirmation or error snackbar toast.
- Switching to a new sentence or raw-manga cropped bubble (`useBreakdownStore.show` / `open`) resets `FollowUpThread` unsent input draft and scroll-follow state (`contextKey` / `sessionSeq`) plus scroll position without losing unsent drafts during same-sentence character focus clicks.

## Gotchas
- In `Player` (desktop expanded), closing breakdown via `Escape` switches the `SideSheet` tab back to `transcript` (the `SideSheet` itself stays docked); in `MangaReader` and mobile `BottomSheet`, `Escape` dismisses the breakdown sheet completely.
- `AiBreakdownPanel` sets `data-no-tab-swipe=""` so horizontal chunk swipes do not trigger parent `TabPager` tab changes.

## Source Anchors
- `packages/ui/src/components/breakdown/AiBreakdownPanel.tsx`
- `packages/ui/src/components/breakdown/ChunkCard.tsx`
- `packages/ui/src/components/breakdown/RubyText.tsx`
- `packages/ui/src/components/breakdown/VocabList.tsx`
- `packages/ui/src/components/breakdown/FollowUpThread.tsx`
- `packages/ui/src/components/breakdown/useBreakdownSelection.ts`
- `packages/ui/src/stores/breakdown.ts`
