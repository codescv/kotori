---
feature: navigation-and-settings
watches:
  - packages/ui/src/app/**
  - packages/ui/src/features/settings/**
  - packages/ui/src/features/updater/**
  - packages/ui/src/components/AssistantAvatar.tsx
  - packages/ui/src/components/PathBrowser.tsx
  - packages/ui/src/stores/snackbar.ts
  - packages/ui/src/stores/dict.ts
  - e2e/smoke-all.spec.ts
---

# Navigation & Settings (`@navigation-and-settings`)

## User-Facing Cues
- `Shell` renders a left M3 `NavRail` (`.k-nav-rail`) on expanded viewports (`≥ 840×500`) and a bottom `NavBar` (`.k-nav-bar`) on compact viewports (`< 840px` or `< 500px` height); compact NavBar hides inside `Player` and `MangaReader`.
- Four top-level tabs: `anime`, `manga`, `downloads`, `settings` (`<main data-tab="...">`).
- Brand icon (`brand-persona-trigger`) sits at the top of `NavRail` (expanded) or top-left of each page header via `CompactBrandButton` (compact) and opens `PersonaDialog`.
- `SettingsPage` shows 5 sections (2 columns on expanded, 1 column on compact): AI provider, local dictionaries, learning & reading, appearance, library & downloads, plus about/updater/feedback footer.

## Selectors (`data-testid`)
- Shell & Persona: `data-testid="brand-persona-trigger"`, `data-testid="assistant-avatar"`, `data-testid="persona-avatar-presets"`, `data-testid="persona-avatar-file"`, `data-testid="persona-preset-<id>"`.
- Settings sections: `data-testid="settings-ai"`, `data-testid="settings-dictionary"`, `data-testid="settings-learning"`, `data-testid="settings-appearance"`, `data-testid="settings-media"`, `data-testid="settings-about"`, `data-testid="settings-about-platform"`.
- Forms & dialogs: `data-testid="gemini-fields"`, `data-testid="vertex-fields"`, `data-testid="ai-test-result"`, `data-testid="ai-save-btn"`, `data-testid="ai-clear-cache-btn"`, `data-testid="settings-furigana-mode"`, `data-testid="settings-app-icon"`, `data-testid="dict-manage-btn"`, `data-testid="dict-manage-dialog"`, `data-testid="dict-manage-close-btn"`, `data-testid="dict-install-all-presets-btn"`, `data-testid="dict-preset-install-<id>"`, `data-testid="dict-row-<id>"`, `data-testid="open-agent-feedback-btn"`, `data-testid="agent-feedback-dialog"`, `data-testid="cancel-agent-feedback-btn"`, `data-testid="send-agent-feedback-btn"`, `data-testid="agent-feedback-include-logs"`.
- Updater: `data-testid="update-banner"`, `data-testid="settings-update-section"`, `data-testid="check-update-btn"`, `data-testid="ota-pending-note"`.

## Shortcuts & Gestures
- Horizontal swipes on `<main>` switch top-level tabs (`anime` ↔ `manga` ↔ `downloads` ↔ `settings`), disabled inside `Player` and `MangaReader`.
- `Escape` closes open dialogs (`PersonaDialog`, `dict-manage-dialog`, `agent-feedback-dialog`, `edit-series-dialog`) unless an IME composition session is active (`isComposing` / `keyCode === 229` / `compositionstart..compositionend`).
- `window.__kotoriHandleBack()` / browser `popstate` unwinds LIFO: PersonaDialog → active `useBackInterceptor` → fullscreen → breakdown → nested sub-views (`player`→`series`→`library`, `reader`→`library`) → route history stack → root tab (`anime`).

## Observable Invariants
- Switching tabs updates `main[data-tab]` and sets `aria-current="page"` on the active nav button; at rest, only the active tab is mounted and no ancestor carries CSS `transform`.
- Clicking `brand-persona-trigger` opens `PersonaDialog` with preset avatar radio buttons; saving persists persona via `host.settings.update` and closes cleanly.
- `window.__kotoriHandleBack()` (or browser Back) returns from `settings` → previous tab cleanly without exiting or throwing.
- `Dialog`, `BottomSheet`, `Menu`, `Tooltip`, `EditSeriesDialog`, and `CommitTextField` / `NumberField` ignore `Escape` / `Enter` during active IME composition so canceling/committing candidates never dismisses dialogs or triggers premature search/commit.
- Editing any AI service field, switching providers/auth modes, reverting the form, or unmounting invalidates in-flight `settings.testAi` requests via a monotonic sequence guard so stale responses or errors never overwrite the current form state (`ai-test-result` stays empty and the test button re-enables immediately); `ai-save-btn` and `send-agent-feedback-btn` (`AgentFeedbackSection`) each enforce synchronous in-flight refs (`disabled` + `aria-busy="true"`, blocking cancel/Escape during feedback launch) so same-frame double clicks trigger only one `settings.update` or one mailto/native feedback launch.
- Dictionary manager installs are single-flight at three layers: `DictionarySection` click refs (per-preset + install-all) reject same-frame repeats, `useDictStore.importPreset` / `importAllPresets` share in-flight promises (`installingAllPresets` set synchronously), and host `dict.importZip` (`host-node` + `host-android`) dedups concurrent preset/URL sources. Rapid double clicks on `dict-preset-install-<id>` or `dict-install-all-presets-btn` therefore issue exactly one `dict.importZip` per preset (buttons show `disabled` + `aria-busy="true"` while in flight).
- Layout adapts cleanly across `desktop` (`1280×800`: `.k-shell--expanded`, `.k-nav-rail`), `mobile` (`390×844`: `.k-shell--compact`, `.k-nav-bar`), and `sidecar` (`480×800`: `.k-shell--compact`, `.k-nav-bar`) with zero horizontal overflow.

## Gotchas
- `settings-ai`, `settings-dictionary`, `settings-learning`, `settings-appearance`, `settings-media` testids are rendered by `SettingsSection` via `data-testid={id}` in `fields.tsx` (`id="settings-..."` in `SettingsPage.tsx`).
- `App.tsx` skips automatic silent update checks on `mock` host (`host.info.platform === 'mock'`).

## Source Anchors
- `packages/ui/src/app/Shell.tsx`
- `packages/ui/src/app/routes.ts`
- `packages/ui/src/app/App.tsx`
- `packages/ui/src/components/AssistantAvatar.tsx`
- `packages/ui/src/features/settings/SettingsPage.tsx`
- `packages/ui/src/features/settings/AiProviderForm.tsx`
- `packages/ui/src/features/settings/sections/DictionarySection.tsx`
- `packages/ui/src/stores/dict.ts`
- `packages/host-node/src/server/services/dict.ts`
- `packages/ui/src/features/settings/AgentFeedbackSection.tsx`
- `packages/ui/src/features/settings/webDiagLog.ts`
- `packages/ui/src/features/updater/UpdateBanner.tsx`
- `packages/ui/src/hooks/useMediaQuery.ts`
