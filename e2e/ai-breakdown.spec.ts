import { expect, test } from '@playwright/test';
import { assertNoHorizontalOverflow, captureScoutScreenshot, openPresetPage } from './helpers/kotori';

test.describe('@ai-breakdown AI Breakdown', () => {
  test('anime subtitle cue click -> breakdown opens, chunk/vocab highlight syncs, closes via Escape', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(
      browser,
      'desktop',
      '/?episode=series-kotori-ep1&latency=0',
      baseURL,
    );
    try {
      // Seek to a rich multi-chunk mock line and play past the 200ms seek pre-roll
      const row = page.getByTestId('transcript-row').filter({ hasText: '食べてんじゃねぇよ！' }).first();
      await expect(row).toBeVisible();
      await row.locator('.k-transcript__time').click();
      await page.keyboard.press('Space');

      const overlayCue = page.getByTestId('overlay-cue').first();
      await expect(overlayCue).toBeVisible();

      // Click a character inside the subtitle overlay (also auto-pauses playback)
      await overlayCue.locator('.k-glyph').first().click();

      const panel = page.getByTestId('ai-breakdown-panel');
      await expect(panel).toBeVisible();
      await expect(page.getByTestId('breakdown-sentence')).toContainText(/食.*べてんじゃねぇよ！/);
      await expect(page.getByTestId('breakdown-translation-row')).toBeVisible();
      await expect(page.getByTestId('breakdown-replay-audio')).toBeVisible();
      await expect(page.getByTestId('breakdown-slow-audio')).toBeVisible();

      // Chunks exist and one is active
      const chunks = panel.locator('article.k-chunk-card');
      const chunkCount = await chunks.count();
      expect(chunkCount).toBeGreaterThanOrEqual(2);
      const firstActiveId = await panel.locator('article.k-chunk-card.is-active').getAttribute('data-chunk-id');
      expect(firstActiveId).toBeTruthy();

      // Clicking another chunk card (or vocab chip on an inactive chunk) moves highlight & active state
      const inactiveChunk = panel.locator('article.k-chunk-card:not(.is-active)').first();
      const targetChunkId = await inactiveChunk.getAttribute('data-chunk-id');
      const vocabChip = inactiveChunk.locator('.k-chunk-vocab-chip').first();
      if ((await vocabChip.count()) > 0) {
        await vocabChip.click();
      } else {
        await inactiveChunk.click();
      }

      const activeChunk = panel.locator('article.k-chunk-card.is-active');
      await expect(activeChunk).toHaveAttribute('data-chunk-id', targetChunkId ?? '');
      await expect(activeChunk).toHaveAttribute('aria-current', 'true');
      expect(await page.getByTestId('breakdown-sentence').locator('.k-glyph.is-hl').count()).toBeGreaterThan(0);

      // Verify sticky sentence furigana breathing room, crisp bottom divider, and zero clipped chunk cards.
      const measureStickyLayout = async () =>
        page.evaluate(() => {
          const tabs = document.querySelector<HTMLElement>('.k-side-sheet .k-tabs');
          const body = document.querySelector<HTMLElement>('.k-side-sheet .k-sheet__body');
          const sentence = document.querySelector<HTMLElement>('[data-testid="breakdown-sentence"]');
          const rt = sentence?.querySelector<HTMLElement>('rt');
          const block = document.querySelector<HTMLElement>('.k-breakdown__sentence-block');
          const cards = Array.from(document.querySelectorAll<HTMLElement>('article.k-chunk-card'));
          const active = document.querySelector<HTMLElement>('article.k-chunk-card.is-active');
          if (!tabs || !body || !sentence || !active) return null;
          const sRect = sentence.getBoundingClientRect();
          const sStyle = getComputedStyle(sentence);
          const clippedCards = cards.filter((c) => {
            const r = c.getBoundingClientRect();
            return r.top < sRect.bottom - 1 && r.bottom > sRect.bottom + 1;
          }).length;
          const blockRect = block?.getBoundingClientRect();
          const clippedBlock =
            blockRect !== undefined && blockRect.top < sRect.bottom - 1 && blockRect.bottom > sRect.bottom + 1;
          return {
            padTop: parseFloat(sStyle.paddingTop),
            padBottom: parseFloat(sStyle.paddingBottom),
            borderBottomWidth: parseFloat(sStyle.borderBottomWidth),
            rtGapFromTabs: rt ? rt.getBoundingClientRect().top - tabs.getBoundingClientRect().bottom : null,
            rtGapFromBody: rt ? rt.getBoundingClientRect().top - body.getBoundingClientRect().top : null,
            activeGapBelowSticky: active.getBoundingClientRect().top - sRect.bottom,
            clippedCards,
            clippedBlock,
          };
        });

      const lightLayout = await measureStickyLayout();
      expect(lightLayout).not.toBeNull();
      expect(lightLayout!.padTop).toBeGreaterThanOrEqual(10);
      expect(lightLayout!.padBottom).toBeGreaterThanOrEqual(8);
      expect(lightLayout!.borderBottomWidth).toBeGreaterThanOrEqual(1);
      expect(lightLayout!.rtGapFromTabs).toBeGreaterThanOrEqual(14);
      expect(lightLayout!.rtGapFromBody).toBeGreaterThanOrEqual(10);
      expect(lightLayout!.activeGapBelowSticky).toBeGreaterThanOrEqual(6);
      expect(lightLayout!.clippedCards).toBe(0);
      expect(lightLayout!.clippedBlock).toBe(false);

      await captureScoutScreenshot(page, '03-ai-breakdown-desktop');

      // Verify identical sticky divider & zero clipping under dark color scheme.
      await page.emulateMedia({ colorScheme: 'dark' });
      const darkLayout = await measureStickyLayout();
      expect(darkLayout).not.toBeNull();
      expect(darkLayout!.borderBottomWidth).toBeGreaterThanOrEqual(1);
      expect(darkLayout!.clippedCards).toBe(0);
      expect(darkLayout!.clippedBlock).toBe(false);
      await assertNoHorizontalOverflow(page, 'ai-breakdown anime dark');
      await page.emulateMedia({ colorScheme: 'light' });

      // Escape closes breakdown (returns SideSheet to transcript tab)
      await page.keyboard.press('Escape');
      await expect(panel).toHaveCount(0);

      await assertNoHorizontalOverflow(page, 'ai-breakdown anime');
      errors.assertZeroErrors('ai-breakdown anime');
    } finally {
      await context.close();
    }
  });

  test('manga speech bubble click -> breakdown opens with bubble crop & highlight sync, closes via Escape', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(
      browser,
      'desktop',
      '/?volume=vol-houkago-1&latency=0',
      baseURL,
    );
    try {
      const overlay = page.getByTestId('block-overlay-1');
      await expect(overlay).toBeVisible();

      // Click first speech bubble on page 2 (index 1)
      const bubble = overlay.locator('.k-block').first();
      await bubble.click();

      const panel = page.getByTestId('ai-breakdown-panel');
      await expect(panel).toBeVisible();
      await expect(page.getByTestId('breakdown-bubble-crop')).toBeVisible();
      await expect(page.getByTestId('breakdown-tts-sentence')).toBeVisible();

      // Clicking a character in the breakdown sentence paints highlight on both sentence and bubble
      const sentenceGlyphs = page.getByTestId('breakdown-sentence').locator('.k-glyph');
      const glyphCount = await sentenceGlyphs.count();
      expect(glyphCount).toBeGreaterThan(2);
      await sentenceGlyphs.nth(Math.min(2, glyphCount - 1)).click();
      expect(await page.getByTestId('breakdown-sentence').locator('.k-glyph.is-hl').count()).toBeGreaterThan(0);
      expect(await overlay.locator('.k-block.is-active .k-block__cell.is-hl').count()).toBeGreaterThan(0);

      // Escape closes breakdown sheet completely
      await page.keyboard.press('Escape');
      await expect(panel).toHaveCount(0);

      await assertNoHorizontalOverflow(page, 'ai-breakdown manga');
      errors.assertZeroErrors('ai-breakdown manga');
    } finally {
      await context.close();
    }
  });
});
