import { expect, test, type Page } from '@playwright/test';
import { assertNoHorizontalOverflow, assertWithinViewport, captureScoutScreenshot, openPresetPage } from './helpers/kotori';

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

  for (const cfg of [
    { preset: 'desktop' as const, theme: 'light', checkDarkToggle: true, label: 'desktop light/dark' },
    { preset: 'sidecar' as const, theme: 'light', checkDarkToggle: false, label: 'sidecar light' },
    { preset: 'mobile' as const, theme: 'dark', checkDarkToggle: false, label: 'mobile dark' },
  ]) {
    test(`raw manga BubbleSelectTool resets on page turn & locks rapid double-click save (${cfg.label})`, async ({
      browser,
      baseURL,
    }) => {
      // latency=160 -> mock ocrBubble + explain takes ~1440ms (5*160 + 4*160) and addBlocks takes ~160ms.
      const { context, page, errors } = await openPresetPage(
        browser,
        cfg.preset,
        `/?volume=vol-hoshikuzu-raw-1&latency=160&theme=${cfg.theme}`,
        baseURL,
      );
      try {
        await expect(page.getByTestId('manga-reader')).toBeVisible();
        await expect(page.getByTestId('spread')).toHaveAttribute('data-page-indexes', '0');

        // Navigate to page 3 (0-based index 3, 「行かなきゃ」 raw page) and enable bubble select tool.
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowLeft');
        await expect(page.getByTestId('spread')).toHaveAttribute('data-page-indexes', '3');

        await page.getByTestId('select-toggle').click();
        const tool3 = page.getByTestId('select-tool-3');
        await expect(tool3).toBeVisible();

        const dragOverBubble = async (locator: typeof tool3) => {
          const box = await locator.boundingBox();
          expect(box).not.toBeNull();
          await page.mouse.move(box!.x + box!.width * 0.78, box!.y + box!.height * 0.05);
          await page.mouse.down();
          await page.mouse.move(box!.x + box!.width * 0.92, box!.y + box!.height * 0.25, { steps: 4 });
          await page.mouse.up();
        };

        // 1. In-flight OCR on page 3 -> immediately flip to page 4 -> selection & result vanish and never leak later.
        await dragOverBubble(tool3);
        await expect(tool3.locator('.k-select-tool__rect')).toBeVisible();
        await expect(tool3.locator('.k-select-tool__result')).toBeVisible();

        await page.keyboard.press('ArrowLeft');
        await expect(page.getByTestId('spread')).toHaveAttribute('data-page-indexes', '4');
        const tool4 = page.getByTestId('select-tool-4');
        await expect(tool4).toBeVisible();
        await expect(tool4.locator('.k-select-tool__rect')).toHaveCount(0);
        await expect(tool4.locator('.k-select-tool__result')).toHaveCount(0);

        // Wait well past mock ocrBubble + explain (~1440ms + image crop) to prove aborted OCR never leaks onto page 4.
        await page.waitForTimeout(1750);
        await expect(tool4.locator('.k-select-tool__rect')).toHaveCount(0);
        await expect(tool4.locator('.k-select-tool__result')).toHaveCount(0);
        await expect(page.getByTestId('ai-breakdown-panel')).toHaveCount(0);
        await expect(page.getByTestId('block-overlay-4')).toHaveCount(0);

        // 2. Return to page 3, complete OCR, then flip to page 4 -> completed popover, rect, and breakdown clear immediately.
        await page.keyboard.press('ArrowRight');
        await expect(page.getByTestId('spread')).toHaveAttribute('data-page-indexes', '3');
        await dragOverBubble(tool3);
        const saveBtn = page.getByTestId('select-tool-save-btn');
        await expect(saveBtn).toBeVisible({ timeout: 10_000 });
        await expect(tool3.locator('.k-select-tool__text')).toContainText('行かなきゃ');

        await page.keyboard.press('ArrowLeft');
        await expect(page.getByTestId('spread')).toHaveAttribute('data-page-indexes', '4');
        await expect(tool4.locator('.k-select-tool__rect')).toHaveCount(0);
        await expect(tool4.locator('.k-select-tool__result')).toHaveCount(0);
        await expect(page.getByTestId('select-tool-save-btn')).toHaveCount(0);
        await expect(page.getByTestId('ai-breakdown-panel')).toHaveCount(0);
        await expect(page.getByTestId('block-overlay-4')).toHaveCount(0);

        // 3. Return to page 3, complete OCR, rapidly double-click Save in the same turn -> locks immediately, writes exactly 1 block.
        await page.keyboard.press('ArrowRight');
        await expect(page.getByTestId('spread')).toHaveAttribute('data-page-indexes', '3');
        await dragOverBubble(tool3);
        await expect(saveBtn).toBeVisible({ timeout: 10_000 });
        await expect(saveBtn).toBeEnabled();

        // Dispatch two rapid clicks in one turn and read immediate in-flight locked state in the same evaluate (no CDP jitter).
        const inFlightState = await saveBtn.evaluate(async (el) => {
          const btn = el as HTMLButtonElement;
          btn.click();
          btn.click();
          await new Promise<void>((r) => requestAnimationFrame(() => r()));
          return { disabled: btn.disabled, ariaBusy: btn.getAttribute('aria-busy') };
        });
        expect(inFlightState).toEqual({ disabled: true, ariaBusy: 'true' });

        await expect(saveBtn).toContainText(/Saved to this page|已保存到本页|このページに保存しました/, { timeout: 5_000 });
        await expect(saveBtn).toBeDisabled();

        // Wait past addBlocks latency and confirm exactly 1 block was written to page 3 and 0 to page 4.
        await page.waitForTimeout(300);
        await expect(page.locator('[data-testid="block-overlay-3"] .k-block')).toHaveCount(1);

        if (cfg.checkDarkToggle) {
          await page.emulateMedia({ colorScheme: 'dark' });
          await assertNoHorizontalOverflow(page, `${cfg.label} dark`);
          await page.emulateMedia({ colorScheme: 'light' });
        }
        await assertNoHorizontalOverflow(page, cfg.label);
        errors.assertZeroErrors(cfg.label);
      } finally {
        await context.close();
      }
    });
  }
});

const mockCalls = (page: Page, name: string): Promise<number> =>
  page.evaluate((n) => (window as unknown as { __kotoriMockCalls?: Map<string, number> }).__kotoriMockCalls?.get(n) ?? 0, name);

test.describe('@manga-reader @anime-player Library import dialogs', () => {
  test('manga & anime import dialogs lock synchronously on rapid double-click (exactly one import each)', async ({ browser, baseURL }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?tab=manga&latency=220', baseURL);
    try {
      // 1. Manga: double-click 导入 in the same browser turn -> one manga.importVolume, one new card.
      await expect(page.getByTestId('volume-vol-houkago-1')).toBeVisible();
      const volumeCards = page.locator('.k-volume-card');
      const before = await volumeCards.count();
      await page.getByTestId('manga-import-btn').click();
      const mangaDialog = page.getByTestId('manga-import-dialog');
      await expect(mangaDialog).toBeVisible();
      await mangaDialog.locator('.k-path-browser__bar .k-btn').click();
      const mangaConfirm = page.getByTestId('manga-import-confirm-btn');
      await expect(mangaConfirm).toBeEnabled();
      await mangaConfirm.evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await expect(mangaConfirm).toBeDisabled();
      await expect(mangaConfirm).toHaveAttribute('aria-busy', 'true');
      await expect(page.getByTestId('manga-import-cancel-btn')).toBeDisabled();
      await expect(mangaDialog).toHaveCount(0, { timeout: 10_000 });
      await expect(volumeCards).toHaveCount(before + 1);
      expect(await mockCalls(page, 'manga.importVolume')).toBe(1);

      // 2. Anime: same race on ImportSeriesDialog -> one anime.importSeries, opens the new series once.
      await page.locator('nav .k-nav-item').nth(0).click();
      await expect(page.getByTestId('series-series-kotori')).toBeVisible();
      const seriesCards = page.locator('.k-series-card');
      const seriesBefore = await seriesCards.count();
      await page.getByTestId('anime-import-btn').click();
      const animeDialog = page.getByTestId('anime-import-dialog');
      await expect(animeDialog).toBeVisible();
      await animeDialog.locator('.k-path-browser__bar .k-btn').click();
      const animeConfirm = page.getByTestId('anime-import-confirm-btn');
      await expect(animeConfirm).toBeEnabled();
      await animeConfirm.evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await expect(animeConfirm).toBeDisabled();
      await expect(animeConfirm).toHaveAttribute('aria-busy', 'true');
      await expect(page.getByTestId('anime-import-cancel-btn')).toBeDisabled();
      await expect(animeDialog).toHaveCount(0, { timeout: 10_000 });
      expect(await mockCalls(page, 'anime.importSeries')).toBe(1);
      await page.getByRole('button', { name: /返回|Back|戻る/ }).first().click();
      await expect(seriesCards).toHaveCount(seriesBefore + 1);

      for (const scheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await assertNoHorizontalOverflow(page, `library import double-click ${scheme}`);
      }
      errors.assertZeroErrors('library import double-click desktop');
    } finally {
      await context.close();
    }

    // Narrow sidecar + mobile: both dialogs fit the viewport in light & dark.
    for (const preset of ['sidecar', 'mobile'] as const) {
      const narrow = await openPresetPage(browser, preset, '/?tab=manga&latency=0', baseURL);
      try {
        for (const [tab, btn, dialog] of [
          [1, 'manga-import-btn', 'manga-import-dialog'],
          [0, 'anime-import-btn', 'anime-import-dialog'],
        ] as const) {
          await narrow.page.locator('nav .k-nav-item').nth(tab).click();
          await narrow.page.getByTestId(btn).click();
          const d = narrow.page.getByTestId(dialog);
          await expect(d).toBeVisible();
          for (const scheme of ['dark', 'light'] as const) {
            await narrow.page.emulateMedia({ colorScheme: scheme });
            await assertNoHorizontalOverflow(narrow.page, `${dialog} ${preset} ${scheme}`);
            await assertWithinViewport(d, narrow.page, `${dialog} ${preset} ${scheme}`);
          }
          await narrow.page.keyboard.press('Escape');
          await expect(d).toHaveCount(0);
        }
        narrow.errors.assertZeroErrors(`library import dialogs ${preset}`);
      } finally {
        await narrow.context.close();
      }
    }
  });

  test('manga volume & anime episode delete confirm dialogs lock synchronously on rapid double-click with zero not-found error toast', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?tab=manga&latency=500', baseURL);
    try {
      // 1. Manga volume delete: same-frame double click on confirm calls manga.removeVolume once & shows zero error snackbar.
      await expect(page.getByTestId('volume-vol-houkago-1')).toBeVisible();
      await page.getByTestId('delete-volume-btn-vol-houkago-1').click();
      const volDialog = page.getByTestId('delete-volume-dialog');
      await expect(volDialog).toBeVisible();
      const volConfirm = page.getByTestId('delete-volume-confirm-btn');
      const volCancel = page.getByTestId('delete-volume-cancel-btn');
      await expect(volConfirm).toBeEnabled();
      await volConfirm.evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await expect(volConfirm).toBeDisabled();
      await expect(volConfirm).toHaveAttribute('aria-busy', 'true');
      await expect(volCancel).toBeDisabled();
      await expect(volDialog).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByTestId('volume-vol-houkago-1')).toHaveCount(0);
      expect(await mockCalls(page, 'manga.removeVolume')).toBe(1);
      await expect(page.locator('.k-snackbar--error')).toHaveCount(0);

      // 2. Anime episode delete: same-frame double click on confirm calls anime.removeEpisode once & shows zero error snackbar.
      await page.locator('nav .k-nav-item').nth(0).click();
      await page.getByTestId('series-series-kotori').click();
      await expect(page.getByTestId('delete-episode-btn-series-kotori-ep1')).toBeVisible();
      await page.getByTestId('delete-episode-btn-series-kotori-ep1').click();
      const epDialog = page.getByTestId('delete-episode-dialog');
      await expect(epDialog).toBeVisible();
      const epConfirm = page.getByTestId('delete-episode-confirm-btn');
      const epCancel = page.getByTestId('delete-episode-cancel-btn');
      await expect(epConfirm).toBeEnabled();
      await epConfirm.evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await expect(epConfirm).toBeDisabled();
      await expect(epConfirm).toHaveAttribute('aria-busy', 'true');
      await expect(epCancel).toBeDisabled();
      await expect(epDialog).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByTestId('delete-episode-btn-series-kotori-ep1')).toHaveCount(0);
      expect(await mockCalls(page, 'anime.removeEpisode')).toBe(1);
      await expect(page.locator('.k-snackbar--error')).toHaveCount(0);

      for (const scheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await assertNoHorizontalOverflow(page, `delete confirm double-click ${scheme}`);
      }
      errors.assertZeroErrors('delete confirm double-click desktop');
    } finally {
      await context.close();
    }

    // Narrow sidecar + mobile: delete confirm dialogs fit cleanly in both light & dark themes.
    for (const preset of ['sidecar', 'mobile'] as const) {
      const narrow = await openPresetPage(browser, preset, '/?tab=manga&latency=0', baseURL);
      try {
        await narrow.page.getByTestId('delete-volume-btn-vol-houkago-1').click();
        const vd = narrow.page.getByTestId('delete-volume-dialog');
        await expect(vd).toBeVisible();
        for (const scheme of ['dark', 'light'] as const) {
          await narrow.page.emulateMedia({ colorScheme: scheme });
          await assertNoHorizontalOverflow(narrow.page, `delete-volume-dialog ${preset} ${scheme}`);
          await assertWithinViewport(vd, narrow.page, `delete-volume-dialog ${preset} ${scheme}`);
        }
        await narrow.page.getByTestId('delete-volume-cancel-btn').click();
        await expect(vd).toHaveCount(0);

        await narrow.page.locator('nav .k-nav-item').nth(0).click();
        await narrow.page.getByTestId('series-series-kotori').click();
        await narrow.page.getByTestId('delete-episode-btn-series-kotori-ep1').click();
        const ed = narrow.page.getByTestId('delete-episode-dialog');
        await expect(ed).toBeVisible();
        for (const scheme of ['dark', 'light'] as const) {
          await narrow.page.emulateMedia({ colorScheme: scheme });
          await assertNoHorizontalOverflow(narrow.page, `delete-episode-dialog ${preset} ${scheme}`);
          await assertWithinViewport(ed, narrow.page, `delete-episode-dialog ${preset} ${scheme}`);
        }
        await narrow.page.getByTestId('delete-episode-cancel-btn').click();
        await expect(ed).toHaveCount(0);
        narrow.errors.assertZeroErrors(`delete confirm dialogs ${preset}`);
      } finally {
        await narrow.context.close();
      }
    }
  });
});
