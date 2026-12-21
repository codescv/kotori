import { expect, test } from '@playwright/test';
import { assertNoHorizontalOverflow, assertWithinViewport, captureScoutScreenshot, openPresetPage } from './helpers/kotori';

test.describe('@anime-player Anime Player', () => {
  test('desktop: library -> series -> player, overlay cue, blind toggle B, menus within viewport, transcript', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?latency=0', baseURL);
    try {
      // Library -> SeriesDetail -> Player
      const seriesCard = page.getByTestId('series-series-kotori');
      await expect(seriesCard).toBeVisible();
      await seriesCard.click();

      const epRow = page.locator('.k-list-item').first();
      await expect(epRow).toBeVisible();
      await epRow.click();

      const player = page.getByTestId('player');
      await expect(player).toBeVisible();
      await expect(player).toHaveClass(/k-player--expanded/);
      await expect(page.getByTestId('player-panel-pane')).toBeVisible();

      // Transcript rows render; seek to a dialogue cue so overlay-cue is active
      const rows = page.getByTestId('transcript-row');
      await expect(rows.first()).toBeVisible();
      expect(await rows.count()).toBeGreaterThan(5);

      const targetRow = rows.filter({ hasText: '食べてんじゃねぇよ！' }).first();
      await expect(targetRow).toBeVisible();
      await targetRow.locator('.k-transcript__time').click();
      // Clicking a transcript timestamp seeks to `startMs - 200ms` pre-roll;
      // play briefly to enter the cue window, then pause so the cue stays pinned.
      await page.keyboard.press('Space');

      const overlayCue = page.getByTestId('overlay-cue').first();
      await expect(overlayCue).toBeVisible();
      await expect(overlayCue).toContainText('食べてんじゃねぇよ！');
      await page.keyboard.press('Space');

      // Blind mode toggle via keyboard shortcut `B`
      await page.keyboard.press('b');
      await expect(page.getByTestId('sub-overlay-hidden')).toBeAttached();
      await expect(page.getByTestId('subs-hidden-badge')).toBeVisible();
      await expect(page.getByTestId('overlay-cue')).toHaveCount(0);

      await page.keyboard.press('b');
      await expect(page.getByTestId('overlay-cue').first()).toBeVisible();
      await expect(page.getByTestId('subs-hidden-badge')).toHaveCount(0);

      // Speed menu viewport clamping + rate selection
      const speedBtn = page.getByTestId('speed-button');
      await speedBtn.click();
      const speedMenu = page.locator('[role="menu"]');
      await assertWithinViewport(speedMenu, page, 'desktop speed menu');
      await speedMenu.getByRole('menuitem', { name: '0.75×' }).click();
      await expect(speedMenu).toHaveCount(0);
      await expect(speedBtn).toContainText('0.75×');

      // Subtitle track menu viewport clamping + furigana/delay controls
      const trackTrigger = page.locator('.k-player__header .k-menu-anchor button').first();
      await trackTrigger.click();
      const trackMenu = page.locator('[role="menu"]');
      await assertWithinViewport(trackMenu, page, 'desktop subtitle track menu');
      await expect(page.getByTestId('track-furigana-mode')).toBeVisible();
      await expect(page.getByTestId('track-delay-primary')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(trackMenu).toHaveCount(0);

      await assertNoHorizontalOverflow(page, 'anime-player desktop');
      errors.assertZeroErrors('anime-player desktop');
    } finally {
      await context.close();
    }
  });

  test('sidecar (480x800): compact player layout, inline transcript, blind toggle, menus within viewport', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(browser, 'sidecar', '/?latency=0', baseURL);
    try {
      await page.getByTestId('series-series-kotori').click();
      await page.locator('.k-list-item').first().click();

      const player = page.getByTestId('player');
      await expect(player).toBeVisible();
      await expect(player).toHaveClass(/k-player--compact/);
      await expect(page.getByTestId('player-panel-pane')).toHaveCount(0);

      const rows = page.getByTestId('transcript-row');
      await expect(rows.first()).toBeVisible();
      await rows.filter({ hasText: '食べてんじゃねぇよ！' }).first().locator('.k-transcript__time').click();
      await page.keyboard.press('Space');
      await expect(page.getByTestId('overlay-cue').first()).toBeVisible();
      await page.keyboard.press('Space');

      // Wait for row-aligned transcript auto-follow to settle and verify notice inset + clean top clip boundary.
      await expect
        .poll(async () => {
          return page.evaluate(() => {
            const notice = document.querySelector<HTMLElement>('.k-player__notice');
            const searchBox = document.querySelector<HTMLElement>('.k-transcript__search .k-field__box');
            const list = document.querySelector<HTMLElement>('.k-transcript__list');
            if (!notice || !searchBox || !list) return { ready: false };
            const noticeStyle = getComputedStyle(notice);
            const padLeft = parseFloat(noticeStyle.paddingLeft);
            const padRight = parseFloat(noticeStyle.paddingRight);
            const noticeTextLeft = notice.getBoundingClientRect().left + padLeft;
            const searchLeft = searchBox.getBoundingClientRect().left;
            const innerTop = list.getBoundingClientRect().top + list.clientTop;
            const clippedRows = Array.from(list.querySelectorAll<HTMLElement>('[data-testid="transcript-row"]'))
              .map((el) => {
                const r = el.getBoundingClientRect();
                const actor = el.querySelector<HTMLElement>('.k-transcript__actor')?.getBoundingClientRect();
                return {
                  relTop: r.top - innerTop,
                  relBottom: r.bottom - innerTop,
                  actorRelTop: actor ? actor.top - innerTop : null,
                  actorRelBottom: actor ? actor.bottom - innerTop : null,
                };
              })
              .filter((r) => r.relTop < -2 && r.relBottom > 1);
            return {
              ready: list.scrollTop > 0 && clippedRows.length === 0,
              padLeft,
              padRight,
              alignDelta: Math.abs(noticeTextLeft - searchLeft),
              clippedCount: clippedRows.length,
            };
          });
        })
        .toMatchObject({ ready: true, clippedCount: 0 });

      const noticeGeometry = await page.evaluate(() => {
        const notice = document.querySelector<HTMLElement>('.k-player__notice')!;
        const searchBox = document.querySelector<HTMLElement>('.k-transcript__search .k-field__box')!;
        const cs = getComputedStyle(notice);
        return {
          padLeft: parseFloat(cs.paddingLeft),
          padRight: parseFloat(cs.paddingRight),
          alignDelta: Math.abs(notice.getBoundingClientRect().left + parseFloat(cs.paddingLeft) - searchBox.getBoundingClientRect().left),
        };
      });
      expect(noticeGeometry.padLeft).toBeGreaterThanOrEqual(8);
      expect(noticeGeometry.padRight).toBeGreaterThanOrEqual(8);
      expect(noticeGeometry.alignDelta).toBeLessThanOrEqual(1);

      await captureScoutScreenshot(page, '02-anime-player-sidecar');

      // Verify the same compact layout & clean transcript clip in dark color scheme.
      await page.emulateMedia({ colorScheme: 'dark' });
      const darkBorder = await page.evaluate(() => getComputedStyle(document.querySelector('.k-transcript__list')!).borderTopWidth);
      expect(parseFloat(darkBorder)).toBeGreaterThanOrEqual(1);
      await assertNoHorizontalOverflow(page, 'anime-player sidecar dark');
      await page.emulateMedia({ colorScheme: 'light' });

      // Blind toggle button works in compact portrait/sidecar
      await page.getByTestId('blind-toggle').click();
      await expect(page.getByTestId('sub-overlay-hidden')).toBeAttached();
      await expect(page.getByTestId('subs-hidden-badge')).toBeVisible();
      await page.getByTestId('blind-toggle').click();
      await expect(page.getByTestId('overlay-cue').first()).toBeVisible();

      // Speed menu stays within 480px narrow viewport
      await page.getByTestId('speed-button').click();
      const speedMenu = page.locator('[role="menu"]');
      await assertWithinViewport(speedMenu, page, 'sidecar speed menu');
      await page.keyboard.press('Escape');
      await expect(speedMenu).toHaveCount(0);

      // Track menu stays within 480px narrow viewport
      const trackTrigger = page.locator('.k-player__header .k-menu-anchor button').first();
      await trackTrigger.click();
      const trackMenu = page.locator('[role="menu"]');
      await assertWithinViewport(trackMenu, page, 'sidecar track menu');
      await page.keyboard.press('Escape');
      await expect(trackMenu).toHaveCount(0);

      await assertNoHorizontalOverflow(page, 'anime-player sidecar');
      errors.assertZeroErrors('anime-player sidecar');
    } finally {
      await context.close();
    }
  });

  test('edit series dialog ignores stale out-of-order AniList search responses across light & dark', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?latency=0', baseURL);
    try {
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((res) => {
        releaseSlow = res;
      });
      let slowRequested!: () => void;
      const slowSeen = new Promise<void>((res) => {
        slowRequested = res;
      });

      await page.route('**://graphql.anilist.co/**', async (route) => {
        const body = route.request().postDataJSON() as { variables?: { search?: string } } | null;
        const term = body?.variables?.search ?? '';
        if (term === 'SlowOldQuery') {
          slowRequested();
          await slowGate;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              data: {
                Page: {
                  media: [
                    {
                      id: 90001,
                      title: { native: '旧搜索结果作品', romaji: 'OldStaleAnime', english: 'OldStaleAnime' },
                      seasonYear: 2021,
                    },
                  ],
                },
              },
            }),
          });
          return;
        }
        if (term === 'FastNewQuery') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              data: {
                Page: {
                  media: [
                    {
                      id: 90002,
                      title: { native: '最新検索作品', romaji: 'FastNewAnime', english: 'FastNewAnime' },
                      seasonYear: 2025,
                    },
                  ],
                },
              },
            }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ data: { Page: { media: [] } } }),
        });
      });

      await page.getByTestId('series-series-kotori').click();
      await page.getByTestId('edit-series-btn').click();
      const dialog = page.getByTestId('edit-series-dialog');
      await expect(dialog).toBeVisible();

      const searchInput = page.getByTestId('edit-series-search-input');
      const searchBtn = page.getByTestId('edit-series-search-btn');

      // Fire slow search first, wait until request is in flight, then immediately fire fast search.
      await searchInput.fill('SlowOldQuery');
      await searchBtn.click();
      await slowSeen;

      await searchInput.fill('FastNewQuery');
      await searchBtn.click();

      const fastCandidate = page.getByTestId('edit-series-candidate-90002');
      await expect(fastCandidate).toBeVisible();
      await expect(fastCandidate).toContainText('最新検索作品');

      // Release slow older response and confirm it does NOT overwrite the newer candidate list.
      releaseSlow();
      await page.waitForTimeout(200);

      await expect(searchInput).toHaveValue('FastNewQuery');
      await expect(fastCandidate).toBeVisible();
      await expect(page.getByTestId('edit-series-candidate-90001')).toHaveCount(0);

      await page.emulateMedia({ colorScheme: 'dark' });
      await assertNoHorizontalOverflow(page, 'edit-series stale-search dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await assertNoHorizontalOverflow(page, 'edit-series stale-search light');
      errors.assertZeroErrors('edit-series stale-search');
    } finally {
      await context.close();
    }
  });

  test('auto-fetch Jimaku and manual subtitle import lock on rapid double-clicks with zero duplicate tasks or tracks', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?latency=220', baseURL);
    try {
      // 1. SeriesDetail: rapid double-click on auto-fetch Jimaku -> disabled + busy, creates exactly 3 tasks (not 6).
      await page.getByTestId('series-series-kotori').click();
      const autoBtn = page.getByTestId('series-auto-jimaku-btn');
      await expect(autoBtn).toBeVisible();
      await expect(autoBtn).toBeEnabled();

      await autoBtn.evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await expect(autoBtn).toBeDisabled();
      await expect(autoBtn).toHaveAttribute('aria-busy', 'true');
      await expect(autoBtn).toBeEnabled({ timeout: 10_000 });

      // Switch to Downloads -> Tasks and confirm exactly 3 Jimaku subtitle tasks were created (1 per episode, zero pairs).
      const navItems = page.locator('nav .k-nav-item');
      await navItems.nth(2).click();
      await expect(page.getByTestId('downloads-tabpanel')).toHaveAttribute('data-active-tab', 'tasks');
      const jimakuTasks = page.locator('.k-dl-task', { hasText: 'ことりの約束' });
      await expect(jimakuTasks).toHaveCount(3);
      const jimakuTitles = await jimakuTasks.locator('.k-dl-task__title').allTextContents();
      expect(new Set(jimakuTitles).size).toBe(3);

      // 2. Player SubtitleTrackMenu: rapid double-click on manual subtitle import -> locked, adds exactly 1 imported track.
      await navItems.nth(0).click();
      await page.locator('.k-list-item').first().click();
      await expect(page.getByTestId('player')).toBeVisible();

      const trackTrigger = page.locator('.k-player__header .k-menu-anchor button').first();
      await trackTrigger.click();
      const trackMenu = page.locator('[role="menu"]');
      await assertWithinViewport(trackMenu, page, 'subtitle track menu before import');
      await page.getByTestId('track-add-file').click();

      const addDialog = page.getByTestId('add-subtitle-dialog');
      await expect(addDialog).toBeVisible();
      await addDialog.locator('.k-path-browser__entry', { hasText: 'Anime' }).dblclick();
      await addDialog.locator('.k-path-browser__entry', { hasText: 'Natsuzora Diary' }).dblclick();
      await addDialog.locator('.k-path-browser__entry', { hasText: '.ja.ass' }).click();

      const confirmBtn = page.getByTestId('add-subtitle-confirm-btn');
      const cancelBtn = page.getByTestId('add-subtitle-cancel-btn');
      await expect(confirmBtn).toBeEnabled();

      await confirmBtn.evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await expect(confirmBtn).toBeDisabled();
      await expect(confirmBtn).toHaveAttribute('aria-busy', 'true');
      await expect(cancelBtn).toBeDisabled();
      await expect(addDialog).toHaveCount(0, { timeout: 10_000 });

      // Reopen track menu and verify exactly ONE imported primary track exists (no duplicate).
      await trackTrigger.click();
      const primaryImported = page.locator('[role="menu"] [data-testid^="track-primary-"]', {
        hasText: /Imported|导入|インポート/,
      });
      await expect(primaryImported).toHaveCount(1);
      await page.keyboard.press('Escape');

      await page.emulateMedia({ colorScheme: 'dark' });
      await assertNoHorizontalOverflow(page, 'anime-player double-click locks dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await assertNoHorizontalOverflow(page, 'anime-player double-click locks light');
      errors.assertZeroErrors('anime-player double-click locks desktop');
    } finally {
      await context.close();
    }

    // Verify narrow sidecar (480x800) light & dark layout of SeriesDetail auto-Jimaku button & Add Subtitle dialog.
    const narrow = await openPresetPage(browser, 'sidecar', '/?latency=160', baseURL);
    try {
      await narrow.page.getByTestId('series-series-kotori').click();
      const narrowAutoBtn = narrow.page.getByTestId('series-auto-jimaku-btn');
      await expect(narrowAutoBtn).toBeVisible();
      await narrowAutoBtn.click();
      await expect(narrowAutoBtn).toBeDisabled();
      await assertNoHorizontalOverflow(narrow.page, 'series-detail auto-jimaku sidecar light');
      await narrow.page.emulateMedia({ colorScheme: 'dark' });
      await assertNoHorizontalOverflow(narrow.page, 'series-detail auto-jimaku sidecar dark');
      await narrow.page.emulateMedia({ colorScheme: 'light' });
      await expect(narrowAutoBtn).toBeEnabled({ timeout: 10_000 });

      await narrow.page.locator('.k-list-item').first().click();
      await expect(narrow.page.getByTestId('player')).toBeVisible();
      await narrow.page.locator('.k-player__header .k-menu-anchor button').first().click();
      await narrow.page.getByTestId('track-add-file').click();
      await expect(narrow.page.getByTestId('add-subtitle-dialog')).toBeVisible();
      await assertNoHorizontalOverflow(narrow.page, 'add-subtitle-dialog sidecar light');
      await narrow.page.emulateMedia({ colorScheme: 'dark' });
      await assertNoHorizontalOverflow(narrow.page, 'add-subtitle-dialog sidecar dark');
      await narrow.page.emulateMedia({ colorScheme: 'light' });
      await narrow.page.getByTestId('add-subtitle-cancel-btn').click();
      narrow.errors.assertZeroErrors('anime-player double-click locks sidecar');
    } finally {
      await narrow.context.close();
    }
  });
});
