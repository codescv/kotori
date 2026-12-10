import { mkdirSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import { expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';

export interface ViewportPreset {
  readonly name: 'desktop' | 'mobile' | 'sidecar';
  readonly width: number;
  readonly height: number;
  readonly hasTouch: boolean;
}

export const VIEWPORTS: Readonly<Record<ViewportPreset['name'], ViewportPreset>> = {
  desktop: { name: 'desktop', width: 1280, height: 800, hasTouch: false },
  mobile: { name: 'mobile', width: 390, height: 844, hasTouch: true },
  sidecar: { name: 'sidecar', width: 480, height: 800, hasTouch: false },
};

export interface ErrorCollector {
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  assertZeroErrors(label?: string): void;
}

const FALLBACK_COVER_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420" viewBox="0 0 300 420"><rect width="300" height="420" fill="#2c3e35"/><text x="150" y="210" fill="#fff" font-size="24" text-anchor="middle">Kotori</text></svg>';

/**
 * Intercepts external AniList requests so E2E tests stay 100% offline, fast,
 * deterministic, and free of third-party network console errors.
 */
export async function mockExternalNetwork(page: Page): Promise<void> {
  await page.route('**://graphql.anilist.co/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: { Page: { media: [] } } }),
    });
  });
  await page.route('**://s4.anilist.co/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'image/svg+xml',
      body: FALLBACK_COVER_SVG,
    });
  });
}

/**
 * Strict zero `console.error` & `pageerror` collector.
 *
 * Note: MockPlatformHost emits `<video src="mock://media/...">` intentionally to
 * trigger `useMediaClock`'s virtual wall-clock fallback. If a browser logs a
 * resource-load message specifically for the `mock://` scheme we report/check
 * it separately; all runtime JS/React/app errors are strictly fatal.
 */
export function attachErrorCollector(page: Page): ErrorCollector {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const locUrl = msg.location()?.url ?? '';
    // MockPlatformHost intentionally uses `mock://media/...` so <video> fires
    // `error` and switches to the virtual wall-clock (`useMediaClock`).
    if (locUrl.startsWith('mock://') || /mock:\/\/media\//i.test(text)) return;
    consoleErrors.push(locUrl ? `${text} (${locUrl})` : text);
  });

  page.on('pageerror', (err) => {
    pageErrors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  });

  return {
    consoleErrors,
    pageErrors,
    assertZeroErrors(label = 'page') {
      expect(pageErrors, `[${label}] uncaught pageerror(s)`).toEqual([]);
      expect(consoleErrors, `[${label}] console.error(s)`).toEqual([]);
    },
  };
}

/** Creates an isolated context for a viewport preset with offline routes and strict error tracking. */
export async function openPresetPage(
  browser: Browser,
  preset: ViewportPreset['name'],
  path = '/?latency=0',
  baseURL = 'http://127.0.0.1:4174',
): Promise<{ context: BrowserContext; page: Page; errors: ErrorCollector }> {
  const vp = VIEWPORTS[preset];
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    hasTouch: vp.hasTouch,
    baseURL,
  });
  const page = await context.newPage();
  const errors = attachErrorCollector(page);
  await mockExternalNetwork(page);
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-kotori-shell]').waitFor({ state: 'visible' });
  return { context, page, errors };
}

/** Asserts that the page has zero unintentional horizontal overflow. */
export async function assertNoHorizontalOverflow(page: Page, label = 'viewport'): Promise<void> {
  const metrics = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  expect(
    metrics.docScrollWidth,
    `[${label}] documentElement.scrollWidth (${metrics.docScrollWidth}) > innerWidth (${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
  expect(
    metrics.bodyScrollWidth,
    `[${label}] body.scrollWidth (${metrics.bodyScrollWidth}) > innerWidth (${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

/** Asserts a floating element (e.g. portaled M3 Menu) stays completely inside viewport bounds. */
export async function assertWithinViewport(locator: Locator, page: Page, label = 'element'): Promise<void> {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  const viewport = page.viewportSize();
  expect(box, `[${label}] should have a bounding box`).not.toBeNull();
  expect(viewport, `[${label}] page should have viewport size`).not.toBeNull();
  if (!box || !viewport) return;
  expect(box.x, `[${label}] left edge clipped (${box.x})`).toBeGreaterThanOrEqual(-1);
  expect(box.y, `[${label}] top edge clipped (${box.y})`).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width, `[${label}] right edge overflows (${box.x + box.width} > ${viewport.width})`).toBeLessThanOrEqual(
    viewport.width + 1,
  );
  expect(box.y + box.height, `[${label}] bottom edge overflows (${box.y + box.height} > ${viewport.height})`).toBeLessThanOrEqual(
    viewport.height + 1,
  );
}

/**
 * Captures a settled PNG screenshot when `VIBE_SCOUT_MEDIA_DIR` (or
 * `SCREENSHOT_DIR`) is set; strictly a no-op during normal `pnpm test:e2e` runs.
 */
export async function captureScoutScreenshot(page: Page, name: string): Promise<string | null> {
  const rawDir = (process.env.VIBE_SCOUT_MEDIA_DIR ?? process.env.SCREENSHOT_DIR ?? '').trim();
  if (!rawDir) return null;

  const resolvedDir = resolve(rawDir);
  if (/^\/(?:Volumes\/)?google\/src\//.test(resolvedDir)) {
    throw new Error(`Refusing to write Vibe Scout screenshot inside CitC: ${resolvedDir}`);
  }

  const safeBase = basename(name.trim()).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!safeBase || /^\.+$/.test(safeBase)) {
    throw new Error(`Invalid screenshot name: ${JSON.stringify(name)}`);
  }
  const fileName = safeBase.toLowerCase().endsWith('.png') ? safeBase : `${safeBase}.png`;
  const outPath = resolve(resolvedDir, fileName);
  if (!outPath.startsWith(`${resolvedDir}${sep}`)) {
    throw new Error(`Screenshot path escaped target directory: ${outPath}`);
  }

  mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  await page.evaluate(() => document.fonts?.ready).catch(() => undefined);
  await page.screenshot({ path: outPath, fullPage: false, animations: 'disabled' });
  return outPath;
}
