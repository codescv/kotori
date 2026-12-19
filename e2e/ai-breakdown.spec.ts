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

      // Verify chunk highlight (てんじゃねぇ) is one continuous capsule with uniform fill, shared border,
      // outer horizontal spacing, and lightweight underline on the focused sub-word (てん) in both sentence & subtitle.
      const measureHighlightCapsule = async (selector: string) =>
        page.locator(selector).first().evaluate((root) => {
          const hl = Array.from(root.querySelectorAll<HTMLElement>('.k-glyph.is-hl'));
          if (hl.length < 2) return null;
          const styles = hl.map((el) => getComputedStyle(el));
          const bgs = new Set(styles.map((s) => s.backgroundColor));
          const focusOnly = hl.map((el, i) => ({
            text: el.textContent ?? '',
            isFocus: el.classList.contains('is-focus'),
            isStart: el.classList.contains('is-hl-start'),
            isEnd: el.classList.contains('is-hl-end'),
            tl: parseFloat(styles[i]!.borderTopLeftRadius),
            bl: parseFloat(styles[i]!.borderBottomLeftRadius),
            tr: parseFloat(styles[i]!.borderTopRightRadius),
            br: parseFloat(styles[i]!.borderBottomRightRadius),
            bt: parseFloat(styles[i]!.borderTopWidth),
            bb: parseFloat(styles[i]!.borderBottomWidth),
            bLeft: parseFloat(styles[i]!.borderLeftWidth),
            bRight: parseFloat(styles[i]!.borderRightWidth),
            ml: parseFloat(styles[i]!.marginLeft),
            mr: parseFloat(styles[i]!.marginRight),
            boxShadow: styles[i]!.boxShadow,
            deco: styles[i]!.textDecorationLine,
          }));
          return { text: hl.map((el) => el.textContent).join(''), uniqueBgCount: bgs.size, glyphs: focusOnly };
        });

      const assertUnifiedCapsule = async (label: string) => {
        for (const sel of ['[data-testid="breakdown-sentence"]', '[data-testid="overlay-cue"]']) {
          const cap = await measureHighlightCapsule(sel);
          expect(cap, `${label} ${sel}`).not.toBeNull();
          expect(cap!.text, `${label} ${sel}`).toBe('てんじゃねぇ');
          expect(cap!.uniqueBgCount, `${label} ${sel} background must stay uniform`).toBe(1);
          for (const g of cap!.glyphs) {
            expect(g.bt, `${label} ${sel} ${g.text} borderTop`).toBeGreaterThanOrEqual(0.5);
            expect(g.bb, `${label} ${sel} ${g.text} borderBottom`).toBeGreaterThanOrEqual(0.5);
            expect(g.boxShadow, `${label} ${sel} ${g.text} no heavy inset bar`).toBe('none');
            if (g.isStart) {
              expect(g.tl, `${label} ${sel} start radius`).toBeGreaterThanOrEqual(5);
              expect(g.bl, `${label} ${sel} start radius`).toBeGreaterThanOrEqual(5);
              expect(g.bLeft, `${label} ${sel} start borderLeft`).toBeGreaterThanOrEqual(0.5);
              expect(g.ml, `${label} ${sel} start marginLeft`).toBeGreaterThan(0);
            } else {
              expect(g.tl, `${label} ${sel} ${g.text} interior left radius`).toBe(0);
              expect(g.bl, `${label} ${sel} ${g.text} interior left radius`).toBe(0);
              expect(g.bLeft, `${label} ${sel} ${g.text} interior borderLeft`).toBe(0);
            }
            if (g.isEnd) {
              expect(g.tr, `${label} ${sel} end radius`).toBeGreaterThanOrEqual(5);
              expect(g.br, `${label} ${sel} end radius`).toBeGreaterThanOrEqual(5);
              expect(g.bRight, `${label} ${sel} end borderRight`).toBeGreaterThanOrEqual(0.5);
              expect(g.mr, `${label} ${sel} end marginRight`).toBeGreaterThan(0);
            } else {
              expect(g.tr, `${label} ${sel} ${g.text} interior right radius`).toBe(0);
              expect(g.br, `${label} ${sel} ${g.text} interior right radius`).toBe(0);
              expect(g.bRight, `${label} ${sel} ${g.text} interior borderRight`).toBe(0);
            }
            if (g.isFocus) {
              expect(g.deco, `${label} ${sel} ${g.text} focus underline`).toContain('underline');
            }
          }
        }
      };

      await assertUnifiedCapsule('light');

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

      // Spoken evolution callout renders formality as a labeled inline header pill with zero overflow/scrollbar
      const spokenCallout = activeChunk.locator('.k-chunk-card__spoken');
      await expect(spokenCallout).toBeVisible();
      const spokenLayout = await spokenCallout.evaluate((el) => {
        const cs = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        const badge = el.querySelector<HTMLElement>('.k-chunk-card__spoken-head [role="meter"].k-formality');
        const value = el.querySelector<HTMLElement>('.k-chunk-card__row-value');
        const badgeBox = badge?.getBoundingClientRect() ?? null;
        const valueBox = value?.getBoundingClientRect() ?? null;
        return {
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          overflowX: cs.overflowX,
          hasLegacyBar: el.querySelector('.k-formality__bar') !== null,
          badgeText: badge?.textContent?.trim() ?? '',
          badgeInside:
            badgeBox !== null &&
            badgeBox.left >= box.left - 1 &&
            badgeBox.right <= box.right + 1 &&
            badgeBox.top >= box.top - 1 &&
            badgeBox.bottom <= box.bottom + 1,
          badgeAboveValue: badgeBox !== null && valueBox !== null && badgeBox.bottom <= valueBox.top + 1,
        };
      });
      expect(spokenLayout.scrollWidth).toBeLessThanOrEqual(spokenLayout.clientWidth + 1);
      expect(spokenLayout.overflowX).toBe('visible');
      expect(spokenLayout.hasLegacyBar).toBe(false);
      expect(spokenLayout.badgeText).toMatch(/10%/);
      expect(spokenLayout.badgeInside).toBe(true);
      expect(spokenLayout.badgeAboveValue).toBe(true);

      // Monochrome flat SVG icon consistency across audio pills, chunk cards, and vocab TTS (zero color emojis).
      const iconAudit = await panel.evaluate((root) => {
        const text = root.textContent ?? '';
        const emojiMatches = text.match(/[\p{Extended_Pictographic}]/gu) ?? [];
        return {
          emojiMatches,
          replaySvg: root.querySelector('[data-testid="breakdown-replay-audio"] svg.k-icon') !== null,
          slowSvg: root.querySelector('[data-testid="breakdown-slow-audio"] svg.k-icon') !== null,
          textbookSvg: root.querySelector('.k-chunk-card__textbook svg.k-icon') !== null,
          spokenSvg: root.querySelector('.k-chunk-card__spoken svg.k-icon') !== null,
          grammarSvg: root.querySelector('.k-chunk-card__evo-tag--grammar svg.k-icon') !== null,
          nuanceSvg: root.querySelector('.k-chunk-card__nuance svg.k-icon') !== null,
          vocabTtsSvg: root.querySelector('.k-vocab__tts svg.k-icon') !== null,
        };
      });
      expect(iconAudit.emojiMatches, 'ai-breakdown panel must not render color emojis').toEqual([]);
      expect(iconAudit.replaySvg).toBe(true);
      expect(iconAudit.slowSvg).toBe(true);
      expect(iconAudit.textbookSvg).toBe(true);
      expect(iconAudit.spokenSvg).toBe(true);
      expect(iconAudit.grammarSvg).toBe(true);
      expect(iconAudit.nuanceSvg).toBe(true);
      expect(iconAudit.vocabTtsSvg).toBe(true);

      await captureScoutScreenshot(page, '03-ai-breakdown-desktop');

      // Verify identical sticky divider, unified highlight capsule & zero clipping under dark color scheme.
      await page.emulateMedia({ colorScheme: 'dark' });
      const darkLayout = await measureStickyLayout();
      expect(darkLayout).not.toBeNull();
      expect(darkLayout!.borderBottomWidth).toBeGreaterThanOrEqual(1);
      expect(darkLayout!.clippedCards).toBe(0);
      expect(darkLayout!.clippedBlock).toBe(false);
      await assertUnifiedCapsule('dark');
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

  test('spoken evolution callout stays overflow-free with readable formality pill across dark desktop and mobile', async ({
    browser,
    baseURL,
  }) => {
    for (const cfg of [
      { preset: 'desktop' as const, theme: 'dark', label: 'ai-breakdown spoken dark desktop' },
      { preset: 'mobile' as const, theme: 'light', label: 'ai-breakdown spoken light mobile' },
    ]) {
      const { context, page, errors } = await openPresetPage(
        browser,
        cfg.preset,
        `/?episode=series-kotori-ep1&latency=0&theme=${cfg.theme}`,
        baseURL,
      );
      try {
        const row = page.getByTestId('transcript-row').filter({ hasText: '食べてんじゃねぇよ！' }).first();
        await expect(row).toBeVisible();
        await row.locator('.k-transcript__time').click();
        await page.keyboard.press('Space');
        await page.getByTestId('overlay-cue').first().locator('.k-glyph').first().click();

        const panel = page.getByTestId('ai-breakdown-panel');
        await expect(panel).toBeVisible();
        const chunk = panel.getByTestId('chunk-c1');
        await chunk.click();
        const spoken = chunk.locator('.k-chunk-card__spoken');
        await expect(spoken).toBeVisible();

        const metrics = await spoken.evaluate((el) => {
          const box = el.getBoundingClientRect();
          const badge = el.querySelector<HTMLElement>('[role="meter"].k-formality');
          const value = el.querySelector<HTMLElement>('.k-chunk-card__row-value');
          const badgeBox = badge?.getBoundingClientRect() ?? null;
          const valueBox = value?.getBoundingClientRect() ?? null;
          return {
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            overflowX: getComputedStyle(el).overflowX,
            hasLegacyBar: el.querySelector('.k-formality__bar') !== null,
            badgeText: badge?.textContent?.trim() ?? '',
            badgeWidth: badgeBox?.width ?? 0,
            badgeHeight: badgeBox?.height ?? 0,
            badgeRightClipped: badgeBox ? badgeBox.right > box.right + 1 : true,
            valueRightClipped: valueBox ? valueBox.right > box.right + 1 : true,
            badgeAboveValue: badgeBox !== null && valueBox !== null && badgeBox.bottom <= valueBox.top + 1,
          };
        });
        expect(metrics.scrollWidth, cfg.label).toBeLessThanOrEqual(metrics.clientWidth + 1);
        expect(metrics.overflowX, cfg.label).toBe('visible');
        expect(metrics.hasLegacyBar, cfg.label).toBe(false);
        expect(metrics.badgeText, cfg.label).toMatch(/10%/);
        expect(metrics.badgeWidth, cfg.label).toBeGreaterThan(32);
        expect(metrics.badgeHeight, cfg.label).toBeGreaterThanOrEqual(14);
        expect(metrics.badgeRightClipped, cfg.label).toBe(false);
        expect(metrics.valueRightClipped, cfg.label).toBe(false);
        expect(metrics.badgeAboveValue, cfg.label).toBe(true);

        await assertNoHorizontalOverflow(page, cfg.label);
        errors.assertZeroErrors(cfg.label);
      } finally {
        await context.close();
      }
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

  test('copy sentence button supports clipboard API, execCommand fallback, and visible success/error feedback across themes and viewports', async ({
    browser,
    baseURL,
  }) => {
    for (const cfg of [
      { preset: 'desktop' as const, theme: 'light', label: 'copy desktop light' },
      { preset: 'mobile' as const, theme: 'dark', label: 'copy mobile dark' },
    ]) {
      const { context, page, errors } = await openPresetPage(
        browser,
        cfg.preset,
        `/?episode=series-kotori-ep1&latency=0&theme=${cfg.theme}`,
        baseURL,
      );
      try {
        // Open breakdown on the rich multi-chunk line
        const row = page.getByTestId('transcript-row').filter({ hasText: '食べてんじゃねぇよ！' }).first();
        await expect(row).toBeVisible();
        await row.locator('.k-transcript__time').click();
        await page.keyboard.press('Space');
        await page.getByTestId('overlay-cue').first().locator('.k-glyph').first().click();

        const panel = page.getByTestId('ai-breakdown-panel');
        await expect(panel).toBeVisible();
        const copyBtn = page.getByTestId('breakdown-copy-sentence');
        await expect(copyBtn).toBeVisible();
        await expect(copyBtn).toHaveAttribute('data-copy-state', 'idle');

        // 1. Primary clipboard API succeeds
        await page.evaluate(() => {
          const w = window as unknown as { __copiedTexts?: string[]; __execCalls?: number };
          w.__copiedTexts = [];
          w.__execCalls = 0;
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
              writeText: async (text: string) => {
                w.__copiedTexts!.push(text);
              },
            },
          });
        });
        await copyBtn.click();
        await expect(copyBtn).toHaveAttribute('data-copy-state', 'copied');
        const snackbar = page.locator('.k-snackbar');
        await expect(snackbar).toBeVisible();
        await expect(snackbar).toContainText(/Sentence copied|已复制原句|文をコピーしました/);
        expect(await page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts)).toEqual([
          '食べてんじゃねぇよ！',
        ]);
        await snackbar.locator('button.k-icon-btn').click();
        await expect(snackbar).toHaveCount(0);

        // 2. Restricted clipboard API -> falls back to execCommand('copy') and succeeds
        await page.evaluate(() => {
          const w = window as unknown as { __execCalls: number; __execText?: string };
          w.__execCalls = 0;
          w.__execText = '';
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
              writeText: async () => {
                throw new DOMException('Denied', 'NotAllowedError');
              },
            },
          });
          document.execCommand = ((cmd: string) => {
            if (cmd !== 'copy') return false;
            w.__execCalls += 1;
            const ta = document.querySelector<HTMLTextAreaElement>('textarea[readonly]');
            w.__execText = ta?.value ?? '';
            return true;
          }) as typeof document.execCommand;
        });
        await copyBtn.click();
        await expect(copyBtn).toHaveAttribute('data-copy-state', 'copied');
        await expect(snackbar).toBeVisible();
        await expect(snackbar).toContainText(/Sentence copied|已复制原句|文をコピーしました/);
        const fallbackInfo = await page.evaluate(() => {
          const w = window as unknown as { __execCalls: number; __execText: string };
          return { calls: w.__execCalls, text: w.__execText, leftoverTa: document.querySelector('textarea[readonly]') !== null };
        });
        expect(fallbackInfo.calls).toBe(1);
        expect(fallbackInfo.text).toBe('食べてんじゃねぇよ！');
        expect(fallbackInfo.leftoverTa).toBe(false);
        await snackbar.locator('button.k-icon-btn').click();
        await expect(snackbar).toHaveCount(0);

        // 3. Both clipboard API and execCommand fail -> shows failed state + error snackbar
        await page.evaluate(() => {
          document.execCommand = (() => false) as typeof document.execCommand;
        });
        await copyBtn.click();
        await expect(copyBtn).toHaveAttribute('data-copy-state', 'failed');
        const errSnackbar = page.locator('.k-snackbar.k-snackbar--error');
        await expect(errSnackbar).toBeVisible();
        await expect(errSnackbar).toContainText(/Could not copy|复制失败|コピーに失敗/);

        await assertNoHorizontalOverflow(page, cfg.label);
        errors.assertZeroErrors(cfg.label);
      } finally {
        await context.close();
      }
    }
  });

  test('raw manga consecutive bubble crop selection resets follow-up draft and scroll-follow across themes and viewports', async ({
    browser,
    baseURL,
  }) => {
    for (const cfg of [
      { preset: 'desktop' as const, theme: 'light', label: 'raw-crop followup desktop light' },
      { preset: 'desktop' as const, theme: 'dark', label: 'raw-crop followup desktop dark' },
      { preset: 'sidecar' as const, theme: 'light', label: 'raw-crop followup sidecar light' },
    ]) {
      const { context, page, errors } = await openPresetPage(
        browser,
        cfg.preset,
        `/?volume=vol-hoshikuzu-raw-1&latency=0&theme=${cfg.theme}`,
        baseURL,
      );
      try {
        await expect(page.getByTestId('manga-reader')).toBeVisible();
        // Turn from cover (page 1) to page 2 (index 1), which has two raw bubbles in mock fixtures.
        await page.keyboard.press('ArrowLeft');
        await expect(page.getByTestId('page-indicator')).toContainText('2');

        await page.getByTestId('select-toggle').click();
        const tool = page.getByTestId('select-tool-1');
        await expect(tool).toBeVisible();

        const dragFraction = async (x0: number, y0: number, x1: number, y1: number) => {
          const box = await tool.boundingBox();
          expect(box).not.toBeNull();
          await page.mouse.move(box!.x + box!.width * x0, box!.y + box!.height * y0);
          await page.mouse.down();
          await page.mouse.move(box!.x + box!.width * x1, box!.y + box!.height * y1, { steps: 4 });
          await page.mouse.up();
        };

        // 1. Crop Bubble 1 (top-right: x=1060, y=120 on 1200x1700 page -> 「こんばんは、星屑ラジオの時間です。」).
        await dragFraction(0.72, 0.05, 0.94, 0.34);
        const panel = page.getByTestId('ai-breakdown-panel');
        await expect(panel).toBeVisible();
        await expect(page.getByTestId('breakdown-sentence')).toContainText(/こんばんは/);

        // Type an unsent draft in the follow-up input.
        const followUpInput = panel.locator('.k-followup input');
        await followUpInput.scrollIntoViewIfNeeded();
        await followUpInput.fill('气泡1未发送的草稿');
        await expect(followUpInput).toHaveValue('气泡1未发送的草稿');

        // On compact viewports (sidecar), BottomSheet overlays the page, so collapse/dismiss or drag directly on desktop.
        if (cfg.preset !== 'desktop') {
          await page.locator('.k-bottom-sheet [data-dialog-close]').click();
          await expect(panel).toHaveCount(0);
        }

        // 2. Crop Bubble 2 (bottom-left: x=480, y=940 on 1200x1700 page -> 「今夜も眠れないあなたに。」).
        await dragFraction(0.24, 0.50, 0.48, 0.78);
        await expect(panel).toBeVisible();
        await expect(page.getByTestId('breakdown-sentence')).toContainText(/今夜.*も/);

        // On desktop, SideSheet stays mounted during store.show() -> verify scrollTop reset to 0 and draft cleared!
        if (cfg.preset === 'desktop') {
          await expect
            .poll(() =>
              page.evaluate(() => document.querySelector<HTMLElement>('.k-side-sheet .k-sheet__body')?.scrollTop ?? -1),
            )
            .toBe(0);
        }
        await expect(panel.locator('.k-followup input')).toHaveValue('');

        await assertNoHorizontalOverflow(page, cfg.label);
        errors.assertZeroErrors(cfg.label);
      } finally {
        await context.close();
      }
    }
  });
});
