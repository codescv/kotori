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

      // TOC sheet open and jump to page 5 (index 4)
      await page.getByTestId('toc-toggle').click();
      const tocSheet = page.getByTestId('manga-toc-sheet');
      await expect(tocSheet).toBeVisible();
      await page.getByTestId('toc-page-4').click();
      await expect(tocSheet).toHaveCount(0);
      await expect(indicator).toContainText('5');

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
});
