---
name: verify-kotori
description: Feature-map-driven real-browser verification for Kotori UI across Chromium and WebKit. MUST use after editing `packages/ui/**` or when investigating Kotori UI bugs.
---

# Verify Kotori UI

Use this workflow **whenever you edit `packages/ui/**`** or investigate a Kotori UI/layout/interaction bug. Unit tests in jsdom do not catch real browser CSS overflow, touch sheet deadlocks, portal menu clamping, or WebKit rendering regressions.

## Workflow

1. **Select affected features deterministically** from your diff (combines `watches:` globs, `full_sweep_triggers:`, and the static TS/TSX reverse import graph):
   ```bash
   pnpm verify:select
   # Or inspect blast radius for specific files:
   pnpm verify:select -- --files packages/ui/src/components/m3/Sheet.tsx
   ```
2. **Read the matched feature map(s)** in [references/README.md](./references/README.md) and `references/features/<feature>.md` to review selectors, shortcuts, invariants, and known gotchas before changing or verifying UI behavior.
3. **Run real dual-engine E2E tests** (Chromium + WebKit against `MockPlatformHost` on `127.0.0.1:4174`):
   ```bash
   # Scoped to git-changed features:
   pnpm test:e2e:feature -- --changed

   # Single feature across Chromium + WebKit:
   pnpm test:e2e:feature -- --feature anime-player

   # Full dual-engine sweep (required when mode === "full"):
   pnpm test:e2e
   ```
4. **Verify static gates & map freshness**:
   ```bash
   pnpm check:native
   pnpm typecheck
   pnpm test
   ```

## Viewport Matrix

| Preset | Dimensions | Input | Layout Class |
| --- | --- | --- | --- |
| `desktop` | `1280×800` | Mouse/Keyboard | Expanded (`≥ 840×500`): NavRail + docked SideSheet |
| `mobile` | `390×844` | Touch (`hasTouch: true`) | Compact portrait (`< 840px`): NavBar / BottomDock + BottomSheet |
| `sidecar` | `480×800` | Mouse/Keyboard | Compact portrait narrow desktop / sidecar width |

## Verification Bar

- Both `chromium` and `webkit` Playwright projects pass 100%.
- Zero `console.error` and zero uncaught `pageerror` events.
- Zero unintentional horizontal overflow (`documentElement.scrollWidth <= window.innerWidth + 1`).
- Popover menus (`[role="menu"]`) remain clamped inside viewport bounds.

## Update-on-Change Rule

Whenever you add, rename, or remove a `data-testid`, keyboard shortcut, route, or interaction invariant in `packages/ui/src/**`, **update the corresponding `references/features/<feature>.md` in the same commit** and verify `packages/ui/src/feature-map.freshness.test.ts` passes via `pnpm test`.
