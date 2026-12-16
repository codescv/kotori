import { expect, test } from '@playwright/test';
import { assertNoHorizontalOverflow, captureScoutScreenshot, openPresetPage } from './helpers/kotori';

test.describe('@manga-reader Manga Reader', () => {
  test('desktop: library -> reader, TOC sheet, outlines toggle, page turn, immersive toggle F', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?tab=manga&latency=0', baseURL);
    try {
      const volCard = page.getByTestId('volume-vol-houkago-1');
      await expect(volCard).toBeVisible();
      await volCard.click();

      const reader = page.getByTestId('manga-reader');
      await expect(reader).toBeVisible();
      const indicator = page.getByTestId('page-indicator');
      await expect(indicator).toBeVisible();
      const initialPageText = await indicator.textContent();

      // Outlines toggle adds/removes `.show-outline` on OCR blocks
      const firstBlock = page.locator('.k-block').first();
      await expect(firstBlock).toBeVisible();
      await expect(firstBlock).toHaveClass(/show-outline/);
      await page.getByTestId('outlines-toggle').click();
      await expect(firstBlock).not.toHaveClass(/show-outline/);
      await page.getByTestId('outlines-toggle').click();
      await expect(firstBlock).toHaveClass(/show-outline/);

      // Page turn via RTL ArrowLeft (advance) and ArrowRight (back)
      await page.keyboard.press('ArrowLeft');
      await expect(indicator).not.toHaveText(initialPageText ?? '');
      const nextPageText = await indicator.textContent();
      await page.keyboard.press('ArrowRight');
      await expect(indicator).toHaveText(initialPageText ?? '');
      expect(nextPageText).not.toEqual(initialPageText);

      // TOC sheet open, verify monochrome SVG icons (zero color emojis), and jump to page 5 (index 4)
      await page.getByTestId('toc-toggle').click();
      const tocSheet = page.getByTestId('manga-toc-sheet');
      await expect(tocSheet).toBeVisible();
      const tocAudit = await tocSheet.evaluate((el) => ({
        emojis: (el.textContent ?? '').match(/[\p{Extended_Pictographic}]/gu) ?? [],
        dialogueTagIcons: el.querySelectorAll('.k-toc__item .k-tag svg.k-icon').length,
      }));
      expect(tocAudit.emojis, 'manga TOC sheet must not render color emojis').toEqual([]);
      expect(tocAudit.dialogueTagIcons).toBeGreaterThan(0);
      await page.getByTestId('toc-page-4').click();
      await expect(tocSheet).toHaveCount(0);
      await expect(indicator).toContainText('5');
      const jumpBack = page.getByTestId('jump-return-btn');
      if ((await jumpBack.count()) > 0) {
        expect(await jumpBack.locator('svg.k-icon').count()).toBe(1);
        expect((await jumpBack.textContent()) ?? '').not.toMatch(/[\p{Extended_Pictographic}]/u);
      }

      // Immersive toggle via F and exit via Escape
      await page.keyboard.press('f');
      await expect(reader).toHaveAttribute('data-immersive', 'true');
      await expect(page.getByTestId('immersive-page-hud')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(reader).toHaveAttribute('data-immersive', 'false');
      await expect(page.getByTestId('immersive-page-hud')).toHaveCount(0);

      await assertNoHorizontalOverflow(page, 'manga-reader desktop');
      errors.assertZeroErrors('manga-reader desktop');
    } finally {
      await context.close();
    }
  });

  test('mobile touch: bottom dock, TOC, outlines, BottomSheet open/expand/dismiss without scroll deadlock', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(browser, 'mobile', '/?tab=manga&latency=0', baseURL);
    try {
      await page.getByTestId('volume-vol-houkago-1').tap();

      const reader = page.getByTestId('manga-reader');
      await expect(reader).toBeVisible();
      const dock = page.getByTestId('reader-bottom-dock');
      await expect(dock).toBeVisible();

      // Outlines toggle inside bottom dock
      const firstBlock = page.locator('.k-block').first();
      await expect(firstBlock).toBeVisible();
      await expect(firstBlock).toHaveClass(/show-outline/);
      await dock.getByTestId('outlines-toggle').tap();
      await expect(firstBlock).not.toHaveClass(/show-outline/);
      await dock.getByTestId('outlines-toggle').tap();
      await expect(firstBlock).toHaveClass(/show-outline/);

      // Idle cache button uses the outlined hollow-ring glyph with transparent background;
      // RTL scrubber shows 10 (left) -> 1 (right) page bounds and right-to-left --k-scrub-pct fill.
      const cacheState = await dock.getByTestId('manga-cache-explain-btn').evaluate((el) => ({
        bg: getComputedStyle(el).backgroundColor,
        path: el.querySelector('svg.k-icon path')?.getAttribute('d') ?? '',
      }));
      expect(cacheState.bg).toBe('rgba(0, 0, 0, 0)');
      expect(cacheState.path).toContain('m0 18c-4.41 0-8-3.59-8-8');

      const scrubState = await dock.locator('.k-reader__scrubber-row').evaluate((row) => {
        const bounds = Array.from(row.querySelectorAll<HTMLElement>('.k-reader__scrubber-bound')).map((el) => ({
          kind: el.dataset['bound'],
          text: el.textContent?.trim(),
          x: el.getBoundingClientRect().left,
        }));
        const input = row.querySelector<HTMLInputElement>('input.k-reader__scrubber')!;
        return {
          dir: (row as HTMLElement).dataset['direction'],
          isRtl: input.classList.contains('is-rtl'),
          pct: parseFloat(input.style.getPropertyValue('--k-scrub-pct')),
          bounds,
        };
      });
      expect(scrubState.dir).toBe('rtl');
      expect(scrubState.isRtl).toBe(true);
      expect(scrubState.pct).toBeCloseTo((1 / 9) * 100, 1);
      expect(scrubState.bounds.map((b) => [b.kind, b.text])).toEqual([
        ['end', '10'],
        ['start', '1'],
      ]);
      expect(scrubState.bounds[0]!.x).toBeLessThan(scrubState.bounds[1]!.x);
      await captureScoutScreenshot(page, '04-manga-reader-mobile');

      // Open TOC BottomSheet -> expand -> verify body scroll works -> dismiss cleanly
      await dock.getByTestId('toc-toggle').tap();
      const sheet = page.locator('.k-bottom-sheet');
      await expect(sheet).toBeVisible();
      await expect(sheet).toHaveAttribute('data-snap', 'peek');
      await expect(page.getByTestId('manga-toc-sheet')).toBeVisible();

      // Expand BottomSheet via drag handle tap
      const handle = sheet.getByTestId('bottom-sheet-handle');
      await handle.tap();
      await expect(sheet).toHaveAttribute('data-snap', 'expanded');

      // Verify TOC sheet body scrolls via real wheel input and returns cleanly to top (no scroll deadlock)
      const tocBody = sheet.locator('.k-sheet__body');
      const tocBox = await tocBody.boundingBox();
      expect(tocBox).not.toBeNull();
      const tocMax = await tocBody.evaluate((el) => Math.max(0, el.scrollHeight - el.clientHeight));
      if (tocBox && tocMax > 20) {
        await page.mouse.move(tocBox.x + tocBox.width / 2, tocBox.y + tocBox.height / 2);
        await page.mouse.wheel(0, 200);
        await expect.poll(() => tocBody.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        const scrolledTop = await tocBody.evaluate((el) => el.scrollTop);
        expect(scrolledTop).toBeLessThanOrEqual(tocMax + 1);
        await page.mouse.wheel(0, -400);
        await expect.poll(() => tocBody.evaluate((el) => el.scrollTop)).toBe(0);
      } else {
        expect(await tocBody.evaluate((el) => el.scrollTop)).toBe(0);
      }

      // Collapse back to peek then dismiss via close button
      await handle.tap();
      await expect(sheet).toHaveAttribute('data-snap', 'peek');
      await sheet.locator('[data-dialog-close]').tap();
      await expect(sheet).toHaveCount(0);

      // Verify tapping an OCR speech bubble opens AI breakdown in BottomSheet, expands, and dismisses cleanly
      const bubble = page.locator('[data-testid="block-overlay-1"] .k-block').first();
      await expect(bubble).toBeVisible();
      await bubble.tap();

      const bdPanel = page.getByTestId('ai-breakdown-panel');
      await expect(bdPanel).toBeVisible();
      const bdSheet = page.locator('.k-bottom-sheet');
      await expect(bdSheet).toHaveAttribute('data-snap', 'peek');

      await bdSheet.getByTestId('bottom-sheet-handle').tap();
      await expect(bdSheet).toHaveAttribute('data-snap', 'expanded');

      // Verify breakdown body scrolls via real wheel input and stays unclamped (no WKWebView strand deadlock)
      const bdBody = bdSheet.locator('.k-sheet__body');
      const bdBox = await bdBody.boundingBox();
      expect(bdBox).not.toBeNull();
      const bdMax = await bdBody.evaluate((el) => Math.max(0, el.scrollHeight - el.clientHeight));
      expect(bdMax).toBeGreaterThanOrEqual(0);
      if (bdBox && bdMax > 20) {
        await page.mouse.move(bdBox.x + bdBox.width / 2, bdBox.y + bdBox.height / 2);
        await page.mouse.wheel(0, 240);
        await expect.poll(() => bdBody.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        const bdScrolledTop = await bdBody.evaluate((el) => el.scrollTop);
        expect(bdScrolledTop).toBeLessThanOrEqual(bdMax + 1);
        await page.mouse.wheel(0, -400);
        await expect.poll(() => bdBody.evaluate((el) => el.scrollTop)).toBe(0);
      } else {
        expect(await bdBody.evaluate((el) => el.scrollTop)).toBe(0);
      }

      // Dismiss breakdown sheet and confirm reader still turns pages
      await bdSheet.locator('[data-dialog-close]').tap();
      await expect(bdSheet).toHaveCount(0);

      const indicator = dock.getByTestId('page-indicator');
      const beforeTurn = await indicator.textContent();
      await page.keyboard.press('ArrowLeft');
      await expect(indicator).not.toHaveText(beforeTurn ?? '');
      const afterTurnPct = await dock
        .locator('input.k-reader__scrubber')
        .evaluate((el) => parseFloat((el as HTMLInputElement).style.getPropertyValue('--k-scrub-pct')));
      expect(afterTurnPct).toBeCloseTo((2 / 9) * 100, 1);

      // Immersive toggle F hides dock and shows page HUD
      await page.keyboard.press('f');
      await expect(reader).toHaveAttribute('data-immersive', 'true');
      await expect(dock).toHaveAttribute('aria-hidden', 'true');
      await expect(page.getByTestId('immersive-page-hud')).toBeVisible();
      await page.keyboard.press('f');
      await expect(reader).toHaveAttribute('data-immersive', 'false');

      await assertNoHorizontalOverflow(page, 'manga-reader mobile');
      errors.assertZeroErrors('manga-reader mobile');
    } finally {
      await context.close();
    }
  });

  test('scrubber fill/bounds & outlined cache icon across dark mobile, sidecar, desktop, and LTR switch', async ({
    browser,
    baseURL,
  }) => {
    for (const cfg of [
      { preset: 'mobile' as const, theme: 'dark', label: 'manga-reader dark mobile' },
      { preset: 'sidecar' as const, theme: 'light', label: 'manga-reader light sidecar' },
      { preset: 'desktop' as const, theme: 'dark', label: 'manga-reader dark desktop' },
    ]) {
      const { context, page, errors } = await openPresetPage(
        browser,
        cfg.preset,
        `/?volume=vol-houkago-1&latency=120&theme=${cfg.theme}`,
        baseURL,
      );
      try {
        const reader = page.getByTestId('manga-reader');
        await expect(reader).toBeVisible();
        const row = reader.locator('.k-reader__scrubber-row').first();
        await expect(row).toBeVisible();
        await expect(row).toHaveAttribute('data-direction', 'rtl');
        expect(await row.locator('.k-reader__scrubber-bound').allTextContents()).toEqual(['10', '1']);
        const pct = await row
          .locator('input.k-reader__scrubber')
          .evaluate((el) => parseFloat((el as HTMLInputElement).style.getPropertyValue('--k-scrub-pct')));
        expect(pct, cfg.label).toBeGreaterThan(0);

        // Cache button switches from transparent idle to tinted active background while running.
        const cacheBtn = reader.getByTestId('manga-cache-explain-btn');
        expect(await cacheBtn.evaluate((el) => getComputedStyle(el).backgroundColor), cfg.label).toBe('rgba(0, 0, 0, 0)');
        if (cfg.preset === 'mobile') {
          await cacheBtn.tap();
          await expect(cacheBtn).toHaveClass(/is-active/);
          const activeBg = await cacheBtn.evaluate((el) => getComputedStyle(el).backgroundColor);
          expect(activeBg, 'active cache button tint').not.toBe('rgba(0, 0, 0, 0)');
          await cacheBtn.tap();
          await expect(cacheBtn).not.toHaveClass(/is-active/);

          // Switch to LTR and confirm bounds + direction invert cleanly.
          await page.getByRole('button', { name: /Reading mode|阅读模式/ }).tap();
          await page.getByRole('menuitem', { name: /Single page \(left|单页（左→右）/ }).tap();
          await expect(row).toHaveAttribute('data-direction', 'ltr');
          expect(await row.locator('.k-reader__scrubber-bound').allTextContents()).toEqual(['1', '10']);
          await expect(row.locator('input.k-reader__scrubber')).not.toHaveClass(/is-rtl/);
        }

        await assertNoHorizontalOverflow(page, cfg.label);
        errors.assertZeroErrors(cfg.label);
      } finally {
        await context.close();
      }
    }
  });
});
