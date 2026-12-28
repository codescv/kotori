import { expect, test, type Page } from '@playwright/test';
import { assertNoHorizontalOverflow, assertWithinViewport, captureScoutScreenshot, openPresetPage, type ViewportPreset } from './helpers/kotori';

test.describe('@batch-ai-cache Batch AI Cache', () => {
  test('episode & manga batch cache triggers, global progress bar, cancel, and completion', async ({
    browser,
    baseURL,
  }) => {
    // Use default latency (120ms) first so in-flight global bar + cancel are observable
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/', baseURL);
    try {
      await page.getByTestId('series-series-kotori').click();
      const epCacheBtn = page.getByTestId('episode-cache-explain-series-kotori-ep1');
      await expect(epCacheBtn).toBeVisible();
      await epCacheBtn.click();

      // Clicking CacheExplainButton on an episode row must NOT open the player
      await expect(page.getByTestId('player')).toHaveCount(0);

      // Global bar appears for background job and supports 1-tap cancel
      const globalBar = page.getByTestId('ai-cache-global-bar');
      await expect(globalBar).toBeVisible();
      await expect(page.getByTestId('ai-cache-global-progress')).toBeVisible();
      await page.getByTestId('ai-cache-global-cancel').click();
      await expect(globalBar).toHaveCount(0);

      errors.assertZeroErrors('batch-ai-cache cancel');
    } finally {
      await context.close();
    }

    // With latency=0, verify manga volume card batch cache completes without opening reader
    // and keeps every volume card's cache button label fully visible without ellipsis truncation.
    const fast = await openPresetPage(browser, 'desktop', '/?tab=manga&latency=0', baseURL);
    try {
      const volCacheBtn = fast.page.getByTestId('volume-cache-explain-vol-houkago-1');
      const rawCacheBtn = fast.page.getByTestId('volume-cache-explain-vol-hoshikuzu-raw-1');
      await expect(volCacheBtn).toBeVisible();
      await expect(rawCacheBtn).toBeVisible();

      const assertVolumeCardButtonsUntruncated = async (label: string) => {
        const metrics = await fast.page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>('.k-volume-card')].map((card) => {
            const btn = card.querySelector<HTMLElement>('.k-volume-card__cache');
            const text = btn?.querySelector<HTMLElement>('.k-ai-cache-btn__label');
            const cardRect = card.getBoundingClientRect();
            const btnRect = btn?.getBoundingClientRect();
            const textStyle = text ? getComputedStyle(text) : null;
            return {
              id: card.dataset['testid'] ?? '',
              labelText: text?.textContent?.trim() ?? '',
              scrollWidth: text?.scrollWidth ?? 0,
              clientWidth: text?.clientWidth ?? 0,
              textOverflow: textStyle?.textOverflow ?? '',
              btnRight: btnRect?.right ?? 0,
              cardRight: cardRect.right,
              btnHeight: btnRect?.height ?? 0,
            };
          }),
        );
        expect(metrics.length, `[${label}] expected 2 manga cards`).toBe(2);
        for (const m of metrics) {
          expect(m.labelText.length, `[${label}] ${m.id} empty label`).toBeGreaterThan(0);
          expect(
            m.scrollWidth,
            `[${label}] ${m.id} label "${m.labelText}" clipped (${m.scrollWidth} > ${m.clientWidth})`,
          ).toBeLessThanOrEqual(m.clientWidth + 1);
          expect(m.textOverflow, `[${label}] ${m.id} should not use ellipsis`).not.toBe('ellipsis');
          expect(m.btnRight, `[${label}] ${m.id} button overflows card`).toBeLessThanOrEqual(m.cardRight + 1);
          expect(m.btnHeight, `[${label}] ${m.id} desktop idle/done label should stay single-line`).toBeLessThanOrEqual(32);
        }
      };

      await volCacheBtn.click();

      await expect(fast.page.getByTestId('manga-reader')).toHaveCount(0);
      await expect(volCacheBtn).toHaveAttribute('data-phase', 'done', { timeout: 15_000 });
      await assertVolumeCardButtonsUntruncated('desktop light');
      await captureScoutScreenshot(fast.page, '01-batch-ai-cache-desktop');

      await fast.page.emulateMedia({ colorScheme: 'dark' });
      await expect(fast.page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await assertVolumeCardButtonsUntruncated('desktop dark');
      await assertNoHorizontalOverflow(fast.page, 'batch-ai-cache manga dark');

      await fast.page.emulateMedia({ colorScheme: 'light' });
      await assertNoHorizontalOverflow(fast.page, 'batch-ai-cache manga');
      fast.errors.assertZeroErrors('batch-ai-cache complete');
    } finally {
      await fast.context.close();
    }
  });
});

test.describe('@resource-hub Resource Hub', () => {
  test('downloads sub-tabs (tasks, anime/Nyaa, subtitles/Jimaku, manga/mokuro.moe) and search UI', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?tab=downloads&latency=0', baseURL);
    try {
      const panel = page.getByTestId('downloads-tabpanel');
      await expect(panel).toHaveAttribute('data-active-tab', 'tasks');
      const tabs = page.locator('[role="tablist"] [role="tab"]');
      await expect(tabs).toHaveCount(4);

      // 1. Anime (Nyaa) sub-tab
      await tabs.nth(1).click();
      await expect(panel).toHaveAttribute('data-active-tab', 'anime');
      const modeBar = page.getByTestId('nyaa-mode-bar');
      await expect(modeBar).toBeVisible();
      const modeRadios = modeBar.getByRole('radio');
      await expect(modeRadios).toHaveCount(2);
      await expect(modeRadios.nth(0)).toHaveAttribute('aria-checked', 'true');
      const nyaaSearchLabel = page.locator('.k-dl-search__bar .k-field__label').first();
      await expect(nyaaSearchLabel).toContainText(/Search anime|搜索番剧|アニメ作品を検索/);
      const sortBar = page.getByTestId('nyaa-series-sort-bar');
      await expect(sortBar).toBeVisible();
      const seriesCards = page.getByTestId('anime-series-card');
      await expect(seriesCards.first()).toBeVisible();
      await captureScoutScreenshot(page, '05-resource-hub-desktop');

      // Sorting reorders series list; switching to direct torrent mode updates placeholder and hides series sort bar
      const readModeIconState = async () =>
        modeBar.evaluate((bar) => {
          const rootStyle = getComputedStyle(document.documentElement);
          const probe = (token: string) => {
            const el = document.createElement('span');
            el.style.color = rootStyle.getPropertyValue(token).trim();
            document.body.appendChild(el);
            const resolved = getComputedStyle(el).color;
            el.remove();
            return resolved;
          };
          const radios = [...bar.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
          return {
            theme: document.documentElement.dataset.theme,
            onSurfaceVariant: probe('--md-sys-color-on-surface-variant'),
            onSecondaryContainer: probe('--md-sys-color-on-secondary-container'),
            radios: radios.map((btn) => {
              const svg = btn.querySelector<SVGSVGElement>('svg.k-icon');
              const path = svg?.querySelector('path');
              return {
                selected: btn.getAttribute('aria-checked') === 'true',
                color: getComputedStyle(btn).color,
                iconColor: svg ? getComputedStyle(svg).color : '',
                iconWidth: svg?.getAttribute('width') ?? '',
                iconHeight: svg?.getAttribute('height') ?? '',
                d: path?.getAttribute('d') ?? '',
              };
            }),
          };
        });

      const assertModeBarIconsBalanced = async (expectedTheme: 'light' | 'dark', selectedIdx: 0 | 1) => {
        await expect
          .poll(async () => {
            const state = await readModeIconState();
            const sel = state.radios[selectedIdx];
            const unsel = state.radios[selectedIdx === 0 ? 1 : 0];
            return {
              theme: state.theme,
              selMatched: Boolean(sel && sel.color === state.onSecondaryContainer && sel.iconColor === state.onSecondaryContainer),
              unselMatched: Boolean(unsel && unsel.color === state.onSurfaceVariant && unsel.iconColor === state.onSurfaceVariant),
            };
          })
          .toEqual({ theme: expectedTheme, selMatched: true, unselMatched: true });

        const state = await readModeIconState();
        expect(state.radios).toHaveLength(2);
        const sel = state.radios[selectedIdx]!;
        const unsel = state.radios[selectedIdx === 0 ? 1 : 0]!;
        expect(sel.selected).toBe(true);
        expect(unsel.selected).toBe(false);
        expect(sel.iconWidth).toBe('18');
        expect(sel.iconHeight).toBe('18');
        expect(unsel.iconWidth).toBe('18');
        expect(unsel.iconHeight).toBe('18');
        expect(sel.color).toBe(state.onSecondaryContainer);
        expect(sel.iconColor).toBe(state.onSecondaryContainer);
        expect(unsel.color).toBe(state.onSurfaceVariant);
        expect(unsel.iconColor).toBe(state.onSurfaceVariant);
        if (selectedIdx === 0) {
          expect(unsel.d).toContain('a7.2 7.2');
        } else {
          expect(unsel.d).toContain('M4 6.47L5.76 10H20v8H4V6.47');
        }
      };

      await assertModeBarIconsBalanced('light', 0);
      await page.emulateMedia({ colorScheme: 'dark' });
      await assertModeBarIconsBalanced('dark', 0);
      await page.emulateMedia({ colorScheme: 'light' });
      await assertModeBarIconsBalanced('light', 0);

      const sortButtons = sortBar.getByRole('button');
      await sortButtons.nth(1).click();
      await expect(sortButtons.nth(1)).toHaveAttribute('aria-pressed', 'true');
      await sortButtons.nth(0).click();
      await modeRadios.nth(1).click();
      await expect(modeRadios.nth(1)).toHaveAttribute('aria-checked', 'true');
      await expect(nyaaSearchLabel).toContainText(/Search Nyaa|搜索 Nyaa|Nyaa を検索/);
      await expect(sortBar).toHaveCount(0);
      await assertModeBarIconsBalanced('light', 1);
      await modeRadios.nth(0).click();
      await expect(nyaaSearchLabel).toContainText(/Search anime|搜索番剧|アニメ作品を検索/);
      await expect(sortBar).toBeVisible();

      await seriesCards.first().click();
      await expect(page.getByTestId('nyaa-detail-pane')).toBeVisible();
      await expect(page.getByTestId('nyaa-result').first()).toBeVisible();
      await page.getByTestId('back-to-series-list').click();
      await expect(seriesCards.first()).toBeVisible();

      // 2. Subtitles (Jimaku) sub-tab: shows API key CTA + search UI and links to Settings
      await tabs.nth(2).click();
      await expect(panel).toHaveAttribute('data-active-tab', 'subtitles');
      const searchInput = page.locator('.k-dl-search input').first();
      await expect(searchInput).toBeVisible();
      const keyCta = page.locator('.k-dl-cta[role="alert"]');
      await expect(keyCta).toBeVisible();
      await keyCta.locator('button').click();
      await expect(page.locator('main.k-shell__content')).toHaveAttribute('data-tab', 'settings');
      await page.locator('nav .k-nav-item').nth(2).click();
      await expect(page.locator('main.k-shell__content')).toHaveAttribute('data-tab', 'downloads');

      // 3. Manga (mokuro.moe) sub-tab
      await tabs.nth(3).click();
      await expect(panel).toHaveAttribute('data-active-tab', 'manga');
      await expect(page.getByTestId('mokuro-series-owned').first()).toBeVisible();
      await page.locator('.k-dl-media-card', { hasText: '放課後ノート' }).first().click();
      await expect(page.getByTestId('mokuro-download-all')).toBeVisible();
      expect(await page.locator('.k-dl-volume-card').count()).toBeGreaterThanOrEqual(4);

      await assertNoHorizontalOverflow(page, 'resource-hub desktop');
      errors.assertZeroErrors('resource-hub desktop');
    } finally {
      await context.close();
    }
  });

  for (const preset of ['mobile', 'sidecar'] as readonly ViewportPreset['name'][]) {
    test(`anime resource hub mode switcher & sort bar layout (${preset})`, async ({ browser, baseURL }) => {
      const { context, page, errors } = await openPresetPage(browser, preset, '/?tab=downloads&latency=0', baseURL);
      try {
        await page.locator('[role="tablist"] [role="tab"]').nth(1).click();
        await expect(page.getByTestId('downloads-tabpanel')).toHaveAttribute('data-active-tab', 'anime');
        await expect(page.getByTestId('nyaa-mode-bar')).toBeVisible();
        await expect(page.getByTestId('nyaa-series-sort-bar')).toBeVisible();
        await expect(page.getByTestId('anime-series-card').first()).toBeVisible();
        await assertNoHorizontalOverflow(page, `resource-hub ${preset}`);
        errors.assertZeroErrors(`resource-hub ${preset}`);
      } finally {
        await context.close();
      }
    });
  }

  test('rapidly switching Nyaa series keeps active series torrents consistent across light & dark', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?tab=downloads&latency=120', baseURL);
    try {
      const tabs = page.locator('[role="tablist"] [role="tab"]');
      await tabs.nth(1).click();
      await expect(page.getByTestId('downloads-tabpanel')).toHaveAttribute('data-active-tab', 'anime');

      const seriesCards = page.getByTestId('anime-series-card');
      await expect(seriesCards.first()).toBeVisible();
      const cardA = seriesCards.filter({ hasText: 'ぼっち・ざ・ろっく！' }).first();
      const cardB = seriesCards.filter({ hasText: '葬送のフリーレン' }).first();

      // Open Series A while its requests are still in flight (latency=120 -> 360ms), immediately go Back, then open Series B.
      await cardA.click();
      await expect(page.getByTestId('series-detail-banner')).toContainText('ぼっち・ざ・ろっく！');
      await page.getByTestId('back-to-series-list').click();
      await cardB.click();

      await expect(page.getByTestId('series-detail-banner')).toContainText('葬送のフリーレン');
      await expect(page.getByTestId('nyaa-result').first()).toBeVisible({ timeout: 10_000 });
      // Wait longer than Series A's in-flight delay to verify no stale overwrite lands later.
      await page.waitForTimeout(500);

      await expect(page.getByTestId('series-detail-banner')).toContainText('葬送のフリーレン');
      const resultTexts = await page.getByTestId('nyaa-result').allTextContents();
      expect(resultTexts.length).toBeGreaterThan(0);
      expect(resultTexts.every((text) => !/Bocchi the Rock!|孤独摇滚|ぼっち・ざ・ろっく/i.test(text))).toBe(true);

      await page.emulateMedia({ colorScheme: 'dark' });
      await assertNoHorizontalOverflow(page, 'resource-hub rapid-switch dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await assertNoHorizontalOverflow(page, 'resource-hub rapid-switch light');
      errors.assertZeroErrors('resource-hub rapid-switch');
    } finally {
      await context.close();
    }
  });

  test('rapid double-click on Mokuro and Nyaa download buttons creates only one task each', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?tab=downloads&latency=180', baseURL);
    try {
      const tabs = page.locator('[role="tablist"] [role="tab"]');

      // 1. Mokuro volume rapid double-click under real async latency -> locked immediately, single task created.
      await tabs.nth(3).click();
      await expect(page.getByTestId('downloads-tabpanel')).toHaveAttribute('data-active-tab', 'manga');
      await page.locator('.k-dl-media-card', { hasText: '放課後ノート' }).first().click();
      const volCard = page.locator('.k-dl-volume-card').first();
      await expect(volCard).toBeVisible();
      const volBtn = volCard.locator('button').first();
      await expect(volBtn).toBeEnabled();

      // Dispatch two rapid clicks in the same browser turn before latency resolves.
      await volBtn.evaluate((btn) => {
        (btn as HTMLButtonElement).click();
        (btn as HTMLButtonElement).click();
      });
      await expect(volBtn).toBeDisabled();

      // 2. Nyaa torrent rapid double-click under real async latency -> locked immediately, single task created.
      await tabs.nth(1).click();
      await expect(page.getByTestId('downloads-tabpanel')).toHaveAttribute('data-active-tab', 'anime');
      await page.getByTestId('anime-series-card').first().click();
      const firstResult = page.getByTestId('nyaa-result').first();
      await expect(firstResult).toBeVisible({ timeout: 10_000 });
      const torrentBtn = firstResult.locator('.k-dl-result__actions button').first();
      await expect(torrentBtn).toBeEnabled();
      await torrentBtn.evaluate((btn) => {
        (btn as HTMLButtonElement).click();
        (btn as HTMLButtonElement).click();
      });
      await expect(torrentBtn).toBeDisabled();

      // Wait for both in-flight starts to settle and inspect the Tasks tab.
      await page.waitForTimeout(350);
      await tabs.nth(0).click();
      await expect(page.getByTestId('downloads-tabpanel')).toHaveAttribute('data-active-tab', 'tasks');
      const taskItems = page.locator('[data-testid^="task-dl_"], .k-dl-task');
      // Count mock tasks matching our newly created mokuro + torrent entries (exact 1 each, zero duplicates).
      const mokuroTasks = page.locator('.k-dl-task', { hasText: '放課後ノート' });
      await expect(mokuroTasks).toHaveCount(1);
      expect(await taskItems.count()).toBeGreaterThanOrEqual(2);
      const titles = await page.locator('.k-dl-task__title').allTextContents();
      expect(new Set(titles).size).toBe(titles.length);

      await page.emulateMedia({ colorScheme: 'dark' });
      await assertNoHorizontalOverflow(page, 'resource-hub double-click dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await assertNoHorizontalOverflow(page, 'resource-hub double-click light');
      errors.assertZeroErrors('resource-hub double-click');
    } finally {
      await context.close();
    }
  });

  test('rapid double-click on DownloadList cancel and remove buttons fires each host request once', async ({
    browser,
    baseURL,
  }) => {
    const mockCalls = (page: Page, name: string): Promise<number> =>
      page.evaluate((n) => (window as unknown as { __kotoriMockCalls?: Map<string, number> }).__kotoriMockCalls?.get(n) ?? 0, name);

    for (const preset of ['desktop', 'mobile', 'sidecar'] as readonly ViewportPreset['name'][]) {
      const { context, page, errors } = await openPresetPage(browser, preset, '/?tab=downloads&latency=180', baseURL);
      try {
        const panel = page.getByTestId('downloads-tabpanel');
        await expect(panel).toHaveAttribute('data-active-tab', 'tasks');

        // 1. Resume paused seeded task into active downloading state, then same-frame double-click Cancel.
        const activeRow = page.getByTestId('task-task-seed-2');
        await expect(activeRow).toBeVisible();
        await activeRow.getByTestId('task-resume-btn').click();
        await expect(activeRow).toHaveAttribute('data-status', 'downloading', { timeout: 10_000 });

        const cancelBtn = activeRow.getByTestId('task-cancel-btn');
        const pauseBtn = activeRow.getByTestId('task-pause-btn');
        await expect(cancelBtn).toBeEnabled();
        await cancelBtn.evaluate((el) => {
          (el as HTMLButtonElement).click();
          (el as HTMLButtonElement).click();
        });
        await expect(cancelBtn).toBeDisabled();
        await expect(cancelBtn).toHaveAttribute('aria-busy', 'true');
        await expect(pauseBtn).toBeDisabled();
        await expect(activeRow).toHaveAttribute('data-status', 'cancelled', { timeout: 10_000 });
        expect(await mockCalls(page, 'downloads.cancel')).toBe(1);
        await expect(page.locator('.k-snackbar--error')).toHaveCount(0);

        // 2. Completed seeded task: same-frame double-click Remove calls host.downloads.remove exactly once with no error toast.
        const completedRow = page.getByTestId('task-task-seed-1');
        await expect(completedRow).toHaveAttribute('data-status', 'completed');
        const removeBtn = completedRow.getByTestId('task-remove-btn');
        await expect(removeBtn).toBeEnabled();
        await removeBtn.evaluate((el) => {
          (el as HTMLButtonElement).click();
          (el as HTMLButtonElement).click();
        });
        await expect(removeBtn).toBeDisabled();
        await expect(removeBtn).toHaveAttribute('aria-busy', 'true');
        await expect(completedRow).toHaveCount(0, { timeout: 10_000 });
        expect(await mockCalls(page, 'downloads.remove')).toBe(1);
        await expect(page.locator('.k-snackbar--error')).toHaveCount(0);

        for (const scheme of ['dark', 'light'] as const) {
          await page.emulateMedia({ colorScheme: scheme });
          await assertNoHorizontalOverflow(page, `download-list double-click ${preset} ${scheme}`);
        }
        errors.assertZeroErrors(`download-list double-click ${preset}`);
      } finally {
        await context.close();
      }
    }
  });
});

test.describe('@navigation-and-settings Navigation & Settings', () => {
  test('tab switching, back stack, persona dialog, and settings sections', async ({ browser, baseURL }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?latency=0', baseURL);
    try {
      const main = page.locator('main.k-shell__content');
      const navItems = page.locator('nav .k-nav-item');
      await expect(navItems).toHaveCount(4);
      await expect(main).toHaveAttribute('data-tab', 'anime');

      // Switch through tabs: anime -> manga -> downloads -> settings
      await navItems.nth(1).click();
      await expect(main).toHaveAttribute('data-tab', 'manga');
      await expect(navItems.nth(1)).toHaveAttribute('aria-current', 'page');

      await navItems.nth(2).click();
      await expect(main).toHaveAttribute('data-tab', 'downloads');

      await navItems.nth(3).click();
      await expect(main).toHaveAttribute('data-tab', 'settings');

      // Settings cards & dictionary dialog
      await expect(page.getByTestId('settings-ai')).toBeVisible();
      await expect(page.getByTestId('settings-dictionary')).toBeVisible();
      await expect(page.getByTestId('settings-learning')).toBeVisible();
      await expect(page.getByTestId('settings-appearance')).toBeVisible();
      await expect(page.getByTestId('settings-media')).toBeVisible();
      await expect(page.getByTestId('settings-about')).toBeVisible();
      await captureScoutScreenshot(page, '06-navigation-and-settings-desktop');

      await page.getByTestId('dict-manage-btn').click();
      await expect(page.getByTestId('dict-manage-dialog')).toBeVisible();
      await page.getByTestId('dict-manage-close-btn').click();
      await expect(page.getByTestId('dict-manage-dialog')).toHaveCount(0);

      // Agent feedback dialog & default-ON recent diagnostic logs toggle
      await page.getByTestId('open-agent-feedback-btn').click();
      const feedbackDialog = page.getByTestId('agent-feedback-dialog');
      await expect(feedbackDialog).toBeVisible();
      const logsSwitch = feedbackDialog.getByTestId('agent-feedback-include-logs');
      await expect(logsSwitch).toBeVisible();
      await expect(logsSwitch).toHaveAttribute('aria-checked', 'true');
      await logsSwitch.click();
      await expect(logsSwitch).toHaveAttribute('aria-checked', 'false');
      await logsSwitch.click();
      await expect(logsSwitch).toHaveAttribute('aria-checked', 'true');
      await assertNoHorizontalOverflow(page, 'navigation-and-settings feedback dialog');
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('agent-feedback-dialog')).toHaveCount(0);

      // Persona trigger & dialog
      await page.getByTestId('brand-persona-trigger').click();
      await expect(page.getByTestId('persona-avatar-presets')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('persona-avatar-presets')).toHaveCount(0);

      // Back stack unwinds cleanly: settings -> downloads -> manga -> anime
      const back1 = await page.evaluate(() => window.__kotoriHandleBack?.() ?? false);
      expect(back1).toBe(true);
      await expect(main).toHaveAttribute('data-tab', 'downloads');

      const back2 = await page.evaluate(() => window.__kotoriHandleBack?.() ?? false);
      expect(back2).toBe(true);
      await expect(main).toHaveAttribute('data-tab', 'manga');

      const back3 = await page.evaluate(() => window.__kotoriHandleBack?.() ?? false);
      expect(back3).toBe(true);
      await expect(main).toHaveAttribute('data-tab', 'anime');

      await assertNoHorizontalOverflow(page, 'navigation-and-settings desktop');
      errors.assertZeroErrors('navigation-and-settings desktop');
    } finally {
      await context.close();
    }
  });

  test('edit series dialog guards IME Escape/Enter composition and uses monochrome icons across light & dark', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?latency=0', baseURL);
    try {
      await page.getByTestId('series-series-kotori').click();
      await page.getByTestId('edit-series-btn').click();
      const dialog = page.getByTestId('edit-series-dialog');
      await expect(dialog).toBeVisible();

      // Verify zero color emojis inside edit-series-dialog.
      const dialogEmojis = await dialog.evaluate((el) => (el.textContent ?? '').match(/[\p{Extended_Pictographic}]/gu) ?? []);
      expect(dialogEmojis, 'edit series dialog must not contain color emojis').toEqual([]);

      // Unsaved title edit + IME composing Escape (isComposing & compositionstart..end & keyCode 229) must NOT dismiss dialog.
      const titleInput = page.getByTestId('edit-series-title-input');
      await titleInput.click();
      await titleInput.fill('ことりの約束（編集中）');
      await titleInput.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'こ' }));
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true }));
        const wk = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        Object.defineProperty(wk, 'keyCode', { value: 229 });
        el.dispatchEvent(wk);
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'ことり' }));
      });
      await expect(dialog).toBeVisible();
      await expect(titleInput).toHaveValue('ことりの約束（編集中）');

      // IME composing Enter inside AniList search input must NOT prematurely trigger search.
      const searchInput = page.getByTestId('edit-series-search-input');
      await searchInput.click();
      await searchInput.fill('zzz-no-match-ime-probe');
      await searchInput.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'z' }));
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }));
        const wk = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        Object.defineProperty(wk, 'keyCode', { value: 229 });
        el.dispatchEvent(wk);
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'zzz' }));
      });
      // Candidates from initial open are still shown (search was not triggered prematurely).
      await expect(dialog.locator('[role="option"]').first()).toBeVisible();

      // Verify dark theme layout inside edit-series-dialog.
      await page.emulateMedia({ colorScheme: 'dark' });
      await assertNoHorizontalOverflow(page, 'edit-series-dialog dark');
      await page.emulateMedia({ colorScheme: 'light' });

      // Regular non-composing Escape closes the dialog cleanly.
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);

      await assertNoHorizontalOverflow(page, 'edit-series-dialog ime');
      errors.assertZeroErrors('edit-series-dialog ime');
    } finally {
      await context.close();
    }
  });

  for (const preset of ['desktop', 'mobile', 'sidecar'] as readonly ViewportPreset['name'][]) {
    test(`responsive shell layout across tabs (${preset})`, async ({ browser, baseURL }) => {
      const { context, page, errors } = await openPresetPage(browser, preset, '/?latency=0', baseURL);
      try {
        const shell = page.locator('[data-kotori-shell]');
        if (preset === 'desktop') {
          await expect(shell).toHaveClass(/k-shell--expanded/);
          await expect(page.locator('nav.k-nav-rail')).toBeVisible();
        } else {
          await expect(shell).toHaveClass(/k-shell--compact/);
          await expect(page.locator('nav.k-nav-bar')).toBeVisible();
        }
        await expect(page.getByTestId('brand-persona-trigger')).toBeVisible();

        const navItems = page.locator('nav .k-nav-item');
        for (const idx of [0, 1, 2, 3]) {
          await navItems.nth(idx).click();
          await assertNoHorizontalOverflow(page, `shell ${preset} tab ${idx}`);
        }
        errors.assertZeroErrors(`shell ${preset}`);
      } finally {
        await context.close();
      }
    });
  }

  test('AI connection test ignores stale in-flight failure after editing API key or switching provider across themes and viewports', async ({
    browser,
    baseURL,
  }) => {
    for (const cfg of [
      { preset: 'desktop' as const, theme: 'light', label: 'ai-test stale desktop light' },
      { preset: 'desktop' as const, theme: 'dark', label: 'ai-test stale desktop dark' },
      { preset: 'sidecar' as const, theme: 'light', label: 'ai-test stale sidecar light' },
    ]) {
      // latency=220 -> mock testAi takes 660ms, giving plenty of window to mutate the form while in flight.
      const { context, page, errors } = await openPresetPage(
        browser,
        cfg.preset,
        `/?tab=settings&latency=220&theme=${cfg.theme}`,
        baseURL,
      );
      try {
        const aiSection = page.getByTestId('settings-ai');
        await expect(aiSection).toBeVisible();

        const apiKeyInput = aiSection.locator('[data-testid="gemini-fields"] input').first();
        const testBtn = aiSection.locator('.k-ai-form__actions button.k-btn--outlined');

        // 1. Trigger test with invalid key, then immediately replace key before the 660ms response returns.
        await apiKeyInput.fill('invalid');
        await testBtn.click();
        await expect(testBtn).toBeDisabled();

        await apiKeyInput.fill('AIza-fresh-valid-key');
        await expect(testBtn).toBeEnabled();
        await expect(page.getByTestId('ai-test-result')).toHaveCount(0);

        // Wait longer than the 660ms mock round-trip and confirm the stale 401 failure never overwrites the UI.
        await page.waitForTimeout(950);
        await expect(page.getByTestId('ai-test-result')).toHaveCount(0);

        // 2. Testing the fresh valid key succeeds cleanly.
        await testBtn.click();
        const resultEl = page.getByTestId('ai-test-result');
        await expect(resultEl).toBeVisible({ timeout: 5_000 });
        await expect(resultEl).toHaveClass(/is-ok/);

        // 3. Trigger another invalid-key test, then immediately switch provider to Vertex AI before completion.
        await apiKeyInput.fill('invalid');
        await expect(page.getByTestId('ai-test-result')).toHaveCount(0);
        await testBtn.click();
        await expect(testBtn).toBeDisabled();

        await aiSection.getByRole('radio', { name: /Vertex AI/ }).click();
        await expect(page.getByTestId('vertex-fields')).toBeVisible();
        await expect(testBtn).toBeEnabled();
        await page.waitForTimeout(950);
        await expect(page.getByTestId('ai-test-result')).toHaveCount(0);

        await assertNoHorizontalOverflow(page, cfg.label);
        errors.assertZeroErrors(cfg.label);
      } finally {
        await context.close();
      }
    }
  });
});

test.describe('@navigation-and-settings Dictionary manager double-click locks', () => {
  const dictImports = (page: Page): Promise<number> =>
    page.evaluate(() => (window as unknown as { __kotoriMockCalls?: Map<string, number> }).__kotoriMockCalls?.get('dict.importZip') ?? 0);

  test('rapid double-click on a preset install and on install-all starts each download/import only once', async ({ browser, baseURL }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?tab=settings&latency=120', baseURL);
    try {
      await page.getByTestId('dict-manage-btn').click();
      const dialog = page.getByTestId('dict-manage-dialog');
      await expect(dialog).toBeVisible();

      // 1. Single preset (seeded mock has 3 installed; jmdict-en is missing).
      const presetBtn = page.getByTestId('dict-preset-install-jmdict-en');
      await expect(presetBtn).toBeEnabled();
      await presetBtn.evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await expect(presetBtn).toBeDisabled();
      await expect(presetBtn).toHaveAttribute('aria-busy', 'true');
      // MockDictHost assigns an opaque `dict-*` id (mirroring real hosts); verify single progress row & installed state.
      await expect(page.locator('[data-testid="dict-installed-list"] > li')).toHaveCount(4, { timeout: 10_000 });
      await expect(page.locator('[data-testid="dict-installed-list"]')).toContainText('JMdict (English)');
      await expect(page.locator('[data-testid="dict-preset-jmdict-en"]')).toContainText(/已安装|Installed|インストール済み/);
      await expect(page.locator('[data-testid^="dict-import-progress-"]')).toHaveCount(1);
      await expect(presetBtn).toBeEnabled({ timeout: 10_000 });
      expect(await dictImports(page)).toBe(1);

      // 2. Install-all: only jitendex is still missing -> exactly one more import, not two batches.
      const allBtn = page.getByTestId('dict-install-all-presets-btn');
      await expect(allBtn).toBeEnabled();
      await allBtn.evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await expect(allBtn).toBeDisabled();
      await expect(allBtn).toHaveAttribute('aria-busy', 'true');
      await expect(page.locator('[data-testid="dict-installed-list"] > li')).toHaveCount(5, { timeout: 10_000 });
      await expect(page.locator('[data-testid="dict-installed-list"]')).toContainText('Jitendex');
      await expect(page.locator('[data-testid="dict-preset-jitendex"]')).toContainText(/已安装|Installed|インストール済み/);
      await expect(allBtn).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
      expect(await dictImports(page)).toBe(2);

      for (const scheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await assertNoHorizontalOverflow(page, `dict manager double-click ${scheme}`);
      }
      errors.assertZeroErrors('dict manager double-click desktop');
    } finally {
      await context.close();
    }

    // Narrow sidecar: install-all double-click from empty-ish state stays locked and the modal fits in light & dark.
    const narrow = await openPresetPage(browser, 'sidecar', '/?tab=settings&latency=60', baseURL);
    try {
      await narrow.page.getByTestId('dict-manage-btn').click();
      const allBtn = narrow.page.getByTestId('dict-install-all-presets-btn');
      await allBtn.evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await expect(allBtn).toBeDisabled();
      for (const scheme of ['dark', 'light'] as const) {
        await narrow.page.emulateMedia({ colorScheme: scheme });
        await assertNoHorizontalOverflow(narrow.page, `dict manager sidecar ${scheme}`);
      }
      await expect(allBtn).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
      expect(await dictImports(narrow.page)).toBe(2);
      narrow.errors.assertZeroErrors('dict manager double-click sidecar');
    } finally {
      await narrow.context.close();
    }
  });
});

test.describe('@navigation-and-settings @anime-player Feedback & form submit double-click locks', () => {
  const mockCalls = (page: Page, name: string): Promise<number> =>
    page.evaluate((n) => (window as unknown as { __kotoriMockCalls?: Map<string, number> }).__kotoriMockCalls?.get(n) ?? 0, name);

  test('AgentFeedbackSection, AiProviderForm, and EditSeriesDialog lock synchronously on rapid double-click', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(browser, 'desktop', '/?tab=settings&latency=500', baseURL);
    try {
      // 1. AgentFeedbackSection: rapid double-click on send triggers openExternal exactly once.
      await page.getByTestId('open-agent-feedback-btn').click();
      const feedbackDialog = page.getByTestId('agent-feedback-dialog');
      await expect(feedbackDialog).toBeVisible();
      await page.getByTestId('agent-feedback-email-input').fill('feedback@example.com');
      await page.getByTestId('agent-feedback-summary-input').fill('Rapid double click guard');
      const sendBtn = page.getByTestId('send-agent-feedback-btn');
      const cancelFeedbackBtn = page.getByTestId('cancel-agent-feedback-btn');
      await expect(sendBtn).toBeEnabled();
      await sendBtn.evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await expect(sendBtn).toBeDisabled();
      await expect(sendBtn).toHaveAttribute('aria-busy', 'true');
      await expect(cancelFeedbackBtn).toBeDisabled();
      await expect(feedbackDialog).toHaveCount(0, { timeout: 10_000 });
      expect(await mockCalls(page, 'files.openExternal')).toBe(1);
      await expect(page.locator('.k-snackbar--error')).toHaveCount(0);

      // 2. AiProviderForm: rapid double-click on Save triggers settings.update exactly once.
      const beforeUpdates = await mockCalls(page, 'settings.update');
      const apiKeyInput = page.getByTestId('gemini-fields').locator('input').first();
      await apiKeyInput.fill('AIza-double-submit-guard');
      const aiSaveBtn = page.getByTestId('ai-save-btn');
      await expect(aiSaveBtn).toBeEnabled();
      await aiSaveBtn.evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await expect(aiSaveBtn).toBeDisabled();
      await expect(aiSaveBtn).toHaveAttribute('aria-busy', 'true');
      await expect(aiSaveBtn).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
      await expect(aiSaveBtn).toBeDisabled();
      expect((await mockCalls(page, 'settings.update')) - beforeUpdates).toBe(1);
      await expect(page.locator('.k-snackbar--error')).toHaveCount(0);

      // 3. EditSeriesDialog: rapid double-click on Save triggers anime.updateSeries exactly once.
      await page.locator('nav .k-nav-item').nth(0).click();
      await page.getByTestId('series-series-kotori').click();
      await page.getByTestId('edit-series-btn').click();
      const editDialog = page.getByTestId('edit-series-dialog');
      await expect(editDialog).toBeVisible();
      await page.getByTestId('edit-series-title-input').fill('ことりの約束（双击防重）');
      const editSaveBtn = page.getByTestId('edit-series-save-btn');
      const editCancelBtn = page.getByTestId('edit-series-cancel-btn');
      await expect(editSaveBtn).toBeEnabled();
      await editSaveBtn.evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await expect(editSaveBtn).toBeDisabled();
      await expect(editSaveBtn).toHaveAttribute('aria-busy', 'true');
      await expect(editCancelBtn).toBeDisabled();
      await expect(editDialog).toHaveCount(0, { timeout: 10_000 });
      expect(await mockCalls(page, 'anime.updateSeries')).toBe(1);
      await expect(page.getByRole('heading', { name: 'ことりの約束（双击防重）' })).toBeVisible();
      await expect(page.locator('.k-snackbar--error')).toHaveCount(0);

      for (const scheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await assertNoHorizontalOverflow(page, `feedback & forms double-submit ${scheme}`);
      }
      errors.assertZeroErrors('feedback & forms double-submit desktop');
    } finally {
      await context.close();
    }

    // Narrow sidecar + mobile: feedback dialog and edit series dialog fit cleanly in light & dark themes.
    for (const preset of ['sidecar', 'mobile'] as const) {
      const narrow = await openPresetPage(browser, preset, '/?tab=settings&latency=0', baseURL);
      try {
        await narrow.page.getByTestId('open-agent-feedback-btn').click();
        const fb = narrow.page.getByTestId('agent-feedback-dialog');
        await expect(fb).toBeVisible();
        for (const scheme of ['dark', 'light'] as const) {
          await narrow.page.emulateMedia({ colorScheme: scheme });
          await assertNoHorizontalOverflow(narrow.page, `agent-feedback-dialog ${preset} ${scheme}`);
          await assertWithinViewport(fb, narrow.page, `agent-feedback-dialog ${preset} ${scheme}`);
        }
        await narrow.page.getByTestId('cancel-agent-feedback-btn').click();
        await expect(fb).toHaveCount(0);

        await narrow.page.locator('nav .k-nav-item').nth(0).click();
        await narrow.page.getByTestId('series-series-kotori').click();
        await narrow.page.getByTestId('edit-series-btn').click();
        const ed = narrow.page.getByTestId('edit-series-dialog');
        await expect(ed).toBeVisible();
        for (const scheme of ['dark', 'light'] as const) {
          await narrow.page.emulateMedia({ colorScheme: scheme });
          await assertNoHorizontalOverflow(narrow.page, `edit-series-dialog ${preset} ${scheme}`);
          await assertWithinViewport(ed, narrow.page, `edit-series-dialog ${preset} ${scheme}`);
        }
        await narrow.page.getByTestId('edit-series-cancel-btn').click();
        await expect(ed).toHaveCount(0);
        narrow.errors.assertZeroErrors(`feedback & forms dialogs ${preset}`);
      } finally {
        await narrow.context.close();
      }
    }
  });
});
