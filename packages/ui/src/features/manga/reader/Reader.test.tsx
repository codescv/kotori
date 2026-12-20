import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostProvider } from '../../../host/HostContext';
import { createMockPlatformHost, type MockPlatformHost } from '../../../host/mock-host';
import { MOBILE_PORTRAIT_QUERY } from '../../../hooks/useMediaQuery';
import { useBreakdownStore } from '../../../stores/breakdown';
import { useSettingsStore } from '../../../stores/settings';
import { setAiCacheDeps, useAiCacheStore } from '../../ai-cache/useAiCacheStore';
import { Reader } from './Reader';

const VOL = 'vol-houkago-1';
const mangaCss = readFileSync(resolve(import.meta.dirname, '../manga.css'), 'utf8');

function setup(host: MockPlatformHost = createMockPlatformHost({ latencyMs: 0 }), volumeId = VOL) {
  render(
    <HostProvider host={host}>
      <Reader volumeId={volumeId} onExit={() => {}} />
    </HostProvider>,
  );
  return host;
}

const spread = (): HTMLElement => screen.getByTestId('spread');
const slotPage = (side: 'left' | 'right'): string | null | undefined =>
  spread().querySelector(`[data-slot="${side}"] [data-page-index]`)?.getAttribute('data-page-index');
const key = (k: string): void => {
  act(() => {
    fireEvent.keyDown(window, { key: k });
  });
};

beforeEach(() => {
  useBreakdownStore.getState().reset();
  useSettingsStore.getState().reset();
  useAiCacheStore.getState().reset();
  setAiCacheDeps({ loadPageImage: async (p) => ({ mimeType: 'image/jpeg', base64: 'AAAA', width: p.width, height: p.height }) });
});
afterEach(cleanup);

describe('Reader — spread-rtl navigation', () => {
  it('opens at the saved page with page 1 in the RIGHT slot, and navigates RTL with the arrow keys', async () => {
    setup();
    // Saved progress is page 1 → spread [1,2].
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1,2'));
    expect(slotPage('right')).toBe('1');
    expect(slotPage('left')).toBe('2');

    // ArrowRight goes back (RTL): the cover sits alone in the right slot.
    key('ArrowRight');
    expect(spread().dataset['pageIndexes']).toBe('0');
    expect(slotPage('right')).toBe('0');
    expect(spread().querySelector('[data-slot="left"]')).toHaveClass('is-blank');

    // ArrowLeft advances.
    key('ArrowLeft');
    expect(spread().dataset['pageIndexes']).toBe('1,2');
    key('ArrowLeft');
    expect(spread().dataset['pageIndexes']).toBe('3,4');
    expect(slotPage('right')).toBe('3');

    // Page 5 is a wide double page → alone, without a blank partner.
    key('ArrowLeft');
    expect(spread().dataset['pageIndexes']).toBe('5');
    expect(spread().querySelectorAll('[data-slot]')).toHaveLength(1);
    key('ArrowLeft');
    expect(spread().dataset['pageIndexes']).toBe('6,7');
  });

  it('edge buttons follow the reading direction', async () => {
    setup();
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1,2'));
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(spread().dataset['pageIndexes']).toBe('3,4');
    expect(screen.getByRole('button', { name: '下一页' }).className).toContain('k-reader__edge--left');
    fireEvent.click(screen.getByRole('button', { name: '上一页' }));
    expect(spread().dataset['pageIndexes']).toBe('1,2');
  });

  it('cover-offset toggle regroups spreads and keeps the current page', async () => {
    const host = setup();
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1,2'));
    key('ArrowLeft');
    key('ArrowLeft');
    expect(spread().dataset['pageIndexes']).toBe('5');

    fireEvent.click(screen.getByTestId('toc-toggle'));
    fireEvent.click(screen.getByTestId('cover-toggle'));
    await waitFor(() => expect(screen.getByTestId('cover-toggle')).toHaveAttribute('aria-pressed', 'false'));
    expect((await host.manga.getVolume(VOL)).coverIsSingle).toBe(false);
    expect(spread().dataset['pageIndexes']).toBe('5');
    key('Escape');

    key('Home');
    expect(spread().dataset['pageIndexes']).toBe('0,1');
    expect(slotPage('right')).toBe('0');
    key('ArrowLeft');
    expect(spread().dataset['pageIndexes']).toBe('2,3');
    key('ArrowLeft');
    // Page 4 precedes the wide page 5, so it sits alone.
    expect(spread().dataset['pageIndexes']).toBe('4');
  });

  it('saves progress after a page turn', async () => {
    const host = setup();
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1,2'));
    expect(host.calls.get('manga.saveProgress') ?? 0).toBe(0); // restoring is not a save
    key('ArrowLeft');
    await waitFor(() => expect(host.calls.get('manga.saveProgress')).toBe(1), { timeout: 3000 });
    expect((await host.manga.getVolume(VOL)).progress?.pageIndex).toBe(3);
  });
});

describe('Reader — other modes', () => {
  it('spread-ltr: ArrowRight advances and page 1 is on the LEFT', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    await host.manga.setReadingMode(VOL, 'spread-ltr');
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1,2'));
    expect(slotPage('left')).toBe('1');
    expect(slotPage('right')).toBe('2');
    key('ArrowRight');
    expect(spread().dataset['pageIndexes']).toBe('3,4');
    key('ArrowLeft');
    expect(spread().dataset['pageIndexes']).toBe('1,2');
  });

  it('single-rtl raw volume: one page per view and the bubble select tool can be toggled', async () => {
    setup(createMockPlatformHost({ latencyMs: 0 }), 'vol-hoshikuzu-raw-1');
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('0'));
    key('ArrowLeft');
    expect(spread().dataset['pageIndexes']).toBe('1');
    expect(screen.queryByTestId('block-overlay-1')).toBeNull();
    fireEvent.click(screen.getByTestId('select-toggle'));
    expect(screen.getByTestId('select-tool-1')).toBeInTheDocument();
  });

  it('switches mode from the menu and persists it per volume', async () => {
    const host = setup();
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1,2'));
    fireEvent.click(screen.getByRole('button', { name: '阅读模式' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /单页（右→左）/ }));
    await waitFor(() => expect(screen.getByTestId('manga-reader').dataset['mode']).toBe('single-rtl'));
    expect(spread().dataset['pageIndexes']).toBe('1');
    expect((await host.manga.getVolume(VOL)).readingMode).toBe('single-rtl');
  });
});

describe('Reader — Android default width-fit & touch gestures', () => {
  it('defaults to single-rtl and fits 100% of stage width on Android (including async stage mount)', async () => {
    const origW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const origH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 448 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 778 });
    try {
      const host = createMockPlatformHost({ latencyMs: 10, platform: 'android' });
      setup(host);
      await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));
      expect(screen.getByTestId('manga-reader').dataset['mode']).toBe('single-rtl');
      expect(spread()).toHaveClass('k-spread--width');
      const slot = spread().querySelector<HTMLElement>('[data-slot]');
      expect(slot?.style.width).toBe('448px');
    } finally {
      if (origW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origW);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      if (origH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origH);
      else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
  });

  it('supports single-finger horizontal swipe and edge-tap page turning in RTL', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, platform: 'android' });
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));
    const zp = screen.getByTestId('zoompan');

    // RTL swipe right (left -> right, dx > 0) advances to next page (page 2).
    fireEvent.touchStart(zp, { touches: [{ clientX: 150, clientY: 400 }] });
    fireEvent.touchMove(zp, { touches: [{ clientX: 280, clientY: 405 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(spread().dataset['pageIndexes']).toBe('2');

    // RTL swipe left (right -> left, dx < 0) returns to previous page (page 1).
    fireEvent.touchStart(zp, { touches: [{ clientX: 300, clientY: 400 }] });
    fireEvent.touchMove(zp, { touches: [{ clientX: 160, clientY: 400 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(spread().dataset['pageIndexes']).toBe('1');

    // RTL left-edge tap (x = 100 / 1000 = 0.10 <= 0.28) advances to page 2.
    fireEvent.touchStart(zp, { touches: [{ clientX: 100, clientY: 400 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(spread().dataset['pageIndexes']).toBe('2');

    // RTL right-edge tap (x = 900 / 1000 = 0.90 >= 0.72) returns to page 1.
    fireEvent.touchStart(zp, { touches: [{ clientX: 900, clientY: 400 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(spread().dataset['pageIndexes']).toBe('1');
  });

  it('supports two-finger pinch-to-zoom, zoomed single-finger pan, and double-tap zoom toggle', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, platform: 'android' });
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));
    const zp = screen.getByTestId('zoompan');
    expect(zp.dataset['scale']).toBe('1.00');

    // Two-finger pinch from distance 100px to 250px -> 2.50x zoom without turning the page.
    fireEvent.touchStart(zp, {
      touches: [
        { clientX: 450, clientY: 400 },
        { clientX: 550, clientY: 400 },
      ],
    });
    fireEvent.touchMove(zp, {
      touches: [
        { clientX: 375, clientY: 400 },
        { clientX: 625, clientY: 400 },
      ],
    });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(zp.dataset['scale']).toBe('2.50');
    expect(zp).toHaveClass('is-zoomed');
    expect(spread().dataset['pageIndexes']).toBe('1');

    // While zoomed in, single-finger horizontal drag pans instead of turning the page.
    fireEvent.touchStart(zp, { touches: [{ clientX: 500, clientY: 400 }] });
    fireEvent.touchMove(zp, { touches: [{ clientX: 650, clientY: 420 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(spread().dataset['pageIndexes']).toBe('1');
    expect(zp.dataset['scale']).toBe('2.50');

    // Double-tap while zoomed in resets zoom to 1.00x.
    fireEvent.touchStart(zp, { touches: [{ clientX: 500, clientY: 400 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    fireEvent.touchStart(zp, { touches: [{ clientX: 505, clientY: 402 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(zp.dataset['scale']).toBe('1.00');
  });

  it('opens the AI breakdown on the very first tap on a speech bubble even right after a swipe page turn', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, platform: 'android' });
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));
    const zp = screen.getByTestId('zoompan');

    // First swipe to turn to page 2 (which previously left suppressClick.current = true).
    fireEvent.touchStart(zp, { touches: [{ clientX: 150, clientY: 400 }] });
    fireEvent.touchMove(zp, { touches: [{ clientX: 280, clientY: 405 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(spread().dataset['pageIndexes']).toBe('2');

    // Now perform a single tap on the first speech bubble of page 2.
    const overlay = await screen.findByTestId('block-overlay-2');
    const block = overlay.querySelector('[data-block-index="0"]') as HTMLElement;
    expect(block).toBeTruthy();
    fireEvent.touchStart(block, { touches: [{ clientX: 400, clientY: 300 }] });
    fireEvent.touchEnd(block, { touches: [], changedTouches: [{ clientX: 400, clientY: 300 }] });

    await waitFor(() => expect(useBreakdownStore.getState().isOpen).toBe(true));
    expect(useBreakdownStore.getState().request?.sentence.length).toBeGreaterThan(0);

    // Even if Android WebView fires a trailing compatibility mousedown on the newly mounted scrim,
    // the BottomSheet remains open within the 350ms guard window.
    const scrim = document.querySelector('.k-bottom-sheet-scrim');
    if (scrim) fireEvent.mouseDown(scrim);
    expect(useBreakdownStore.getState().isOpen).toBe(true);
  });

  it('opens the page numbers & directory sheet from the book button in single-page mode and jumps to any page', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, platform: 'android' });
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));

    const tocBtn = screen.getByTestId('toc-toggle');
    expect(tocBtn).not.toBeDisabled();
    fireEvent.click(tocBtn);

    const tocSheet = await screen.findByTestId('manga-toc-sheet');
    expect(tocSheet).toBeInTheDocument();

    // Jump directly to page 5 (0-based index 4) from the page directory list
    fireEvent.click(screen.getByTestId('toc-page-4'));
    expect(spread().dataset['pageIndexes']).toBe('4');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(screen.queryByTestId('manga-toc-sheet')).toBeNull());

    // Jumping >= 3 pages shows the floating "跳回第 2 页" pill button with monochrome undo SVG icon, which returns on click
    const jumpBackBtn = screen.getByTestId('jump-return-btn');
    expect(jumpBackBtn).toHaveTextContent('跳回第 2 页');
    expect(jumpBackBtn.querySelector('svg.k-icon')).not.toBeNull();
    fireEvent.click(jumpBackBtn);
    expect(spread().dataset['pageIndexes']).toBe('1');
  });

  it('never pre-explains in the background: staying on a spread makes 0 ai.explainBatch / ai.explain calls', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1,2'));
    expect(screen.queryByTestId('manga-pre-explain-toggle')).toBeNull();
    key('ArrowLeft');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 700));
    });
    expect(host.calls.get('ai.explainBatch') ?? 0).toBe(0);
    expect(host.calls.get('ai.explain') ?? 0).toBe(0);
    expect(host.calls.get('ai.getCachedExplanation') ?? 0).toBe(0);
  });

  it('「缓存AI解读」 caches the whole .mokuro volume in batches with progress, then resumes at 0 extra LLM calls', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1,2'));
    const btn = screen.getByTestId('manga-cache-explain-btn');
    expect(btn).toHaveAttribute('aria-label', '缓存AI解读');
    fireEvent.click(btn);
    await waitFor(() => expect(useAiCacheStore.getState().jobs[`manga:${VOL}`]?.phase).toBe('done'));
    const job = useAiCacheStore.getState().jobs[`manga:${VOL}`]!;
    expect(job.totalItems).toBeGreaterThan(5);
    expect(job.cachedInitially + job.completedItems).toBe(job.totalItems);
    expect(job.failedItems).toBe(0);
    expect(host.calls.get('ai.getCachedStatus')).toBe(1);
    const batches = host.calls.get('ai.explainBatch') ?? 0;
    expect(batches).toBe(Math.ceil(job.totalItems / 8));
    expect(screen.getByTestId('manga-cache-explain-btn')).toHaveAttribute('aria-label', `已缓存 ${job.totalItems}/${job.totalItems}`);

    // Every OCR bubble of the volume is now an instant cache hit (same key as a tap).
    const pages = await host.manga.getPages(VOL);
    const someBlock = pages.flatMap((p) => p.blocks).find((b) => b.text.length >= 2)!;
    expect(await host.ai.getCachedExplanation({ sentence: someBlock.text, source: { kind: 'manual' }, targetLanguage: 'zh-CN' })).toBeDefined();

    // Re-running only re-checks the cache: no new LLM calls.
    fireEvent.click(screen.getByTestId('manga-cache-explain-btn'));
    await waitFor(() => expect(host.calls.get('ai.getCachedStatus')).toBe(2));
    await waitFor(() => expect(useAiCacheStore.getState().jobs[`manga:${VOL}`]?.phase).toBe('done'));
    expect(host.calls.get('ai.explainBatch') ?? 0).toBe(batches);
    expect(useAiCacheStore.getState().jobs[`manga:${VOL}`]?.cachedInitially).toBe(job.totalItems);
  });

  it('「缓存AI解读」 shows a cancellable progress pill and keeps cached chunks when cancelled', async () => {
    const host = createMockPlatformHost({ latencyMs: 20 });
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1,2'));
    fireEvent.click(screen.getByTestId('manga-cache-explain-btn'));
    const pill = await screen.findByTestId('manga-cache-progress');
    await waitFor(() => expect(useAiCacheStore.getState().jobs[`manga:${VOL}`]?.phase).toBe('explaining'));
    expect(screen.getByTestId('manga-cache-explain-btn')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(pill.querySelector('button')!);
    await waitFor(() => expect(useAiCacheStore.getState().jobs[`manga:${VOL}`]?.phase).toBe('cancelled'));
    expect(screen.queryByTestId('manga-cache-progress')).toBeNull();
    expect(screen.getByTestId('manga-cache-explain-btn')).toHaveAttribute('aria-pressed', 'false');
  });

  it('「缓存AI解读」 supports raw (OCR-less) volumes via ai.pageGuide + batched bubble caching', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    setup(host, 'vol-hoshikuzu-raw-1');
    await screen.findByTestId('manga-cache-explain-btn');
    fireEvent.click(screen.getByTestId('manga-cache-explain-btn'));
    await waitFor(() => expect(useAiCacheStore.getState().jobs['manga:vol-hoshikuzu-raw-1']?.phase).toBe('done'), { timeout: 4000 });
    const job = useAiCacheStore.getState().jobs['manga:vol-hoshikuzu-raw-1']!;
    const pages = await host.manga.getPages('vol-hoshikuzu-raw-1');
    expect(job.ocrTotal).toBe(pages.length);
    expect(job.ocrDone).toBe(pages.length);
    expect(host.calls.get('ai.pageGuide')).toBe(pages.length);
    expect(job.totalItems).toBeGreaterThan(0);
    expect(job.completedItems).toBe(job.totalItems);
    expect(host.calls.get('ai.explainBatch')).toBeGreaterThanOrEqual(1);
  });

  it('toggles immersive mode (hiding top & bottom UI) when single-tapping a blank center area, while keeping UI state on double-tap zoom', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, platform: 'android' });
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));
    const reader = screen.getByTestId('manga-reader');
    const zp = screen.getByTestId('zoompan');
    expect(reader.dataset['immersive']).toBe('false');
    expect(reader).not.toHaveClass('is-immersive');

    // Single tap in center blank area (x = 500 / 1000 = 0.50) hides top and bottom UI
    fireEvent.touchStart(zp, { touches: [{ clientX: 500, clientY: 400 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(reader.dataset['immersive']).toBe('true');
    expect(reader).toHaveClass('is-immersive');

    // Wait > 320ms (or tap at a different spot > 36px away) to single-tap again and restore UI
    fireEvent.touchStart(zp, { touches: [{ clientX: 560, clientY: 460 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(reader.dataset['immersive']).toBe('false');
    expect(reader).not.toHaveClass('is-immersive');

    // Double-tap in center blank area zooms to 2.00x and keeps immersive mode false
    fireEvent.touchStart(zp, { touches: [{ clientX: 500, clientY: 400 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    fireEvent.touchStart(zp, { touches: [{ clientX: 504, clientY: 402 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(zp.dataset['scale']).toBe('2.00');
    expect(reader.dataset['immersive']).toBe('false');
  });

  it('turns the page when single-finger dragging past the horizontal boundary while zoomed in, and prioritizes double-tap 2x zoom over speech-bubble breakdown', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, platform: 'android' });
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));
    const zp = screen.getByTestId('zoompan');

    // 1. Double-tapping directly on a speech bubble (.k-block) zooms to 2.00x and does NOT open the AI breakdown
    const overlay1 = await screen.findByTestId('block-overlay-1');
    const block1 = overlay1.querySelector('[data-block-index="0"]') as HTMLElement;
    expect(block1).toBeTruthy();

    fireEvent.touchStart(block1, { touches: [{ clientX: 400, clientY: 300 }] });
    fireEvent.touchEnd(block1, { touches: [], changedTouches: [{ clientX: 400, clientY: 300 }] });
    fireEvent.touchStart(block1, { touches: [{ clientX: 404, clientY: 302 }] });
    fireEvent.touchEnd(block1, { touches: [], changedTouches: [{ clientX: 404, clientY: 302 }] });

    expect(zp.dataset['scale']).toBe('2.00');
    // Wait past the 230ms single-tap timer to verify the breakdown was cancelled
    await new Promise((r) => setTimeout(r, 270));
    expect(useBreakdownStore.getState().isOpen).toBe(false);

    // 2. While zoomed in (2.00x), single-finger drag past the horizontal boundary shows edge-turn-indicator, turns to next page (page 2 in RTL), and preserves 2.00x zoom
    // At 2.00x on a 1000px stage, view.x starts at +96 and maxX is +500; clientX=524 pans +424px -> overscrollX = +20px
    fireEvent.touchStart(zp, { touches: [{ clientX: 100, clientY: 400 }] });
    fireEvent.touchMove(zp, { touches: [{ clientX: 524, clientY: 402 }] });
    const partialHint = screen.getByTestId('edge-turn-indicator');
    expect(partialHint.dataset['side']).toBe('left');
    expect(partialHint.dataset['armed']).toBe('false');
    expect(partialHint).toHaveTextContent('继续拖动下一页');

    fireEvent.touchMove(zp, { touches: [{ clientX: 560, clientY: 405 }] });
    fireEvent.touchMove(zp, { touches: [{ clientX: 820, clientY: 405 }] });
    const armedHint = screen.getByTestId('edge-turn-indicator');
    expect(armedHint.dataset['armed']).toBe('true');
    expect(armedHint).toHaveTextContent('松手下一页');

    fireEvent.touchEnd(zp, { touches: [] });

    expect(screen.queryByTestId('edge-turn-indicator')).toBeNull();
    expect(spread().dataset['pageIndexes']).toBe('2');
    // Turning the page preserves zoom at 2.00x AND starts at the RTL reading-start right edge (-maxX = -500) + top (+maxY).
    expect(zp.dataset['scale']).toBe('2.00');
    const content = zp.querySelector<HTMLElement>('.k-zoompan__content')!;
    const match = /^translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(2\)$/.exec(content.style.transform);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(-500);
    expect(Number(match![2])).toBeCloseTo(1016.67, 1);
  });

  it('snaps zoomed page turns to the reading-direction start edge in RTL vs LTR (next and prev)', async () => {
    const origW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const origH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 360 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 500 });
    try {
      const host = createMockPlatformHost({ latencyMs: 0, platform: 'android' });
      setup(host);
      await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));
      const zp = screen.getByTestId('zoompan');
      const content = zp.querySelector<HTMLElement>('.k-zoompan__content')!;

      // Double-tap to zoom to 2.00x. On a 360×500 portrait stage with 1200×1700 pages, fit="width" gives cw=360, ch=510 -> maxX=180, maxY=260.
      fireEvent.touchStart(zp, { touches: [{ clientX: 180, clientY: 250 }] });
      fireEvent.touchEnd(zp, { touches: [] });
      fireEvent.touchStart(zp, { touches: [{ clientX: 182, clientY: 251 }] });
      fireEvent.touchEnd(zp, { touches: [] });
      expect(zp.dataset['scale']).toBe('2.00');

      // RTL next page (ArrowLeft -> page 2): starts at right edge (x = -180) and top (y = +260).
      key('ArrowLeft');
      expect(spread().dataset['pageIndexes']).toBe('2');
      expect(content.style.transform).toBe('translate(-180px, 260px) scale(2)');

      // RTL previous page (ArrowRight -> page 1): starts at left edge (x = +180) and top (y = +260).
      key('ArrowRight');
      expect(spread().dataset['pageIndexes']).toBe('1');
      expect(content.style.transform).toBe('translate(180px, 260px) scale(2)');

      // Switch to single-ltr and verify LTR mirrors RTL.
      fireEvent.click(screen.getByRole('button', { name: '阅读模式' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /单页（左→右）/ }));
      await waitFor(() => expect(screen.getByTestId('manga-reader').dataset['mode']).toBe('single-ltr'));

      // LTR next page (ArrowRight -> page 2): starts at left edge (x = +180) and top (y = +260).
      key('ArrowRight');
      expect(spread().dataset['pageIndexes']).toBe('2');
      expect(content.style.transform).toBe('translate(180px, 260px) scale(2)');

      // LTR previous page (ArrowLeft -> page 1): starts at right edge (x = -180) and top (y = +260).
      key('ArrowLeft');
      expect(spread().dataset['pageIndexes']).toBe('1');
      expect(content.style.transform).toBe('translate(-180px, 260px) scale(2)');
    } finally {
      if (origW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origW);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      if (origH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origH);
      else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
  });
});

describe('Reader — guide context, HUD & no bubble stepper', () => {
  // jsdom never loads images and lacks PointerEvent: polyfill both so bubble-select and page-guide run.
  const origSrc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  const origPointerEvent = window.PointerEvent;
  beforeAll(() => {
    if (typeof window.PointerEvent === 'undefined') {
      class PointerEventPolyfill extends MouseEvent {
        readonly pointerId: number;
        constructor(type: string, init: PointerEventInit = {}) {
          super(type, init);
          this.pointerId = init.pointerId ?? 1;
        }
      }
      window.PointerEvent = PointerEventPolyfill as unknown as typeof PointerEvent;
    }
    HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      configurable: true,
      get(this: HTMLImageElement) {
        return this.getAttribute('src') ?? '';
      },
      set(this: HTMLImageElement, v: string) {
        this.setAttribute('src', v);
        setTimeout(() => this.onload?.(new Event('load')), 0);
      },
    });
  });
  afterAll(() => {
    HTMLCanvasElement.prototype.getContext = origGetContext;
    if (origSrc) Object.defineProperty(HTMLImageElement.prototype, 'src', origSrc);
    window.PointerEvent = origPointerEvent;
  });

  it('does not render the sequential bubble stepper on the stage or in the breakdown header, and ignores [ / ] keys', async () => {
    setup();
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1,2'));
    expect(screen.queryByTestId('bubble-step-count')).toBeNull();
    expect(screen.queryByTestId('bubble-step-prev')).toBeNull();
    expect(screen.queryByTestId('bubble-step-next')).toBeNull();

    // Pressing [ and ] neither opens the breakdown nor turns the spread.
    key(']');
    key('[');
    expect(useBreakdownStore.getState().isOpen).toBe(false);
    expect(spread().dataset['pageIndexes']).toBe('1,2');

    // Opening a bubble directly via BlockOverlay also has no stepper in the sheet header.
    const overlay1 = await screen.findByTestId('block-overlay-1');
    const block = overlay1.querySelector('[data-block-index="0"]') as HTMLElement;
    fireEvent.click(block);
    await waitFor(() => expect(useBreakdownStore.getState().isOpen).toBe(true));
    expect(screen.queryByTestId('bubble-step-count')).toBeNull();
    expect(screen.queryByTestId('bubble-step-prev')).toBeNull();
    expect(screen.queryByTestId('bubble-step-next')).toBeNull();
  });

  it('passes the guide speaker and neighbouring guide bubbles as context when picking a ✨ 陪读本页 bubble', async () => {
    setup();
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1,2'));
    fireEvent.click(screen.getByTestId('guide-toggle'));
    fireEvent.click(await screen.findByTestId('guide-item-1-2'));
    await waitFor(() => expect(useBreakdownStore.getState().request?.sentence).toBe('今日も早いね。'));
    const req = useBreakdownStore.getState().request;
    expect(req?.speaker).toBe('湊');
    expect(req?.contextBefore).toEqual(['[湊] おはよう、ことり。']);
    expect(req?.contextAfter).toEqual(['[ことり] 朝の空気が好きなんだ。']);
  });

  it('gives 「缓存AI解读」 its own icon distinct from ✨ 陪读本页, persists outlines, and shows a page HUD in immersive mode', async () => {
    const host = setup();
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1,2'));
    const toc = screen.getByTestId('toc-toggle');
    expect(toc).toHaveClass('k-reader__page-indicator');
    expect(toc).toHaveTextContent('▾');
    expect(screen.getByTestId('page-indicator')).toHaveTextContent('第 2–3 / 10 页');

    const cacheBtn = screen.getByTestId('manga-cache-explain-btn');
    const guide = screen.getByTestId('guide-toggle');
    expect(screen.queryByTestId('manga-pre-explain-toggle')).toBeNull();
    expect(cacheBtn.querySelector('svg')?.innerHTML).not.toBe(guide.querySelector('svg')?.innerHTML);

    // Opening guide then clicking toc-toggle closes guide and opens TOC.
    fireEvent.click(guide);
    expect(guide).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(toc);
    expect(toc).toHaveAttribute('aria-pressed', 'true');
    expect(guide).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toc);

    // Outlines toggle persists to settings.manga.showBlockOutlines.
    const outlinesBtn = screen.getByTestId('outlines-toggle');
    const initialOutlines = useSettingsStore.getState().settings.manga.showBlockOutlines;
    fireEvent.click(outlinesBtn);
    await waitFor(async () => {
      expect((await host.settings.get()).manga.showBlockOutlines).toBe(!initialOutlines);
    });

    expect(screen.queryByTestId('immersive-page-hud')).toBeNull();
    key('f');
    expect(screen.getByTestId('immersive-page-hud')).toHaveTextContent('2–3 / 10');
    key('f');
    expect(screen.queryByTestId('immersive-page-hud')).toBeNull();
  });

  it('resets raw-manga BubbleSelectTool state and aborts in-flight OCR when turning pages so previous results never leak or save to the next page', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const rawVol = 'vol-hoshikuzu-raw-1';
    const ocrSpy = vi.spyOn(host.ai, 'ocrBubble');
    setup(host, rawVol);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('0'));

    // Navigate to page 3 (raw page with 「行かなきゃ」 bubble) and turn on bubble select tool.
    key('ArrowLeft');
    key('ArrowLeft');
    key('ArrowLeft');
    expect(spread().dataset['pageIndexes']).toBe('3');
    fireEvent.click(screen.getByTestId('select-toggle'));

    const tool3 = screen.getByTestId('select-tool-3');
    tool3.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1200, height: 1700, right: 1200, bottom: 1700, x: 0, y: 0, toJSON: () => ({}) });

    // 1. Completed OCR on page 3 -> turn to page 4 -> selection box, result popover, and breakdown all clear.
    fireEvent.pointerDown(tool3, { clientX: 1070, clientY: 370, button: 0, pointerId: 1 });
    fireEvent.pointerMove(tool3, { clientX: 990, clientY: 140, pointerId: 1 });
    fireEvent.pointerUp(tool3, { clientX: 980, clientY: 100, pointerId: 1 });
    expect(await screen.findByText('行かなきゃ')).toBeInTheDocument();
    expect(screen.getByTestId('select-tool-save-btn')).toBeEnabled();

    key('ArrowLeft');
    expect(spread().dataset['pageIndexes']).toBe('4');
    const tool4 = screen.getByTestId('select-tool-4');
    expect(tool4.querySelector('.k-select-tool__rect')).toBeNull();
    expect(tool4.querySelector('.k-select-tool__result')).toBeNull();
    expect(screen.queryByTestId('select-tool-save-btn')).toBeNull();
    await waitFor(() => expect(useBreakdownStore.getState().isOpen).toBe(false));
    expect((await host.manga.getPage(rawVol, 4)).blocks).toHaveLength(0);

    // 2. In-flight OCR on page 4 -> immediately turn to page 5 -> AbortSignal fires and late response never leaks.
    let inFlightSignal: AbortSignal | undefined;
    let resolveStaleOcr: ((res: Awaited<ReturnType<typeof host.ai.ocrBubble>>) => void) | undefined;
    ocrSpy.mockImplementationOnce(
      (_req, opts) =>
        new Promise((resolve) => {
          inFlightSignal = opts?.signal;
          resolveStaleOcr = resolve;
        }),
    );

    tool4.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1200, height: 1700, right: 1200, bottom: 1700, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.pointerDown(tool4, { clientX: 780, clientY: 740, button: 0, pointerId: 2 });
    fireEvent.pointerMove(tool4, { clientX: 560, clientY: 420, pointerId: 2 });
    fireEvent.pointerUp(tool4, { clientX: 540, clientY: 400, pointerId: 2 });
    await waitFor(() => expect(inFlightSignal).toBeDefined());
    expect(inFlightSignal?.aborted).toBe(false);

    key('ArrowLeft');
    expect(spread().dataset['pageIndexes']).toBe('5');
    expect(inFlightSignal?.aborted).toBe(true);
    const tool5 = screen.getByTestId('select-tool-5');
    expect(tool5.querySelector('.k-select-tool__rect')).toBeNull();
    expect(tool5.querySelector('.k-select-tool__result')).toBeNull();

    resolveStaleOcr?.({
      volumeId: rawVol,
      pageIndex: 4,
      rect: { left: 540, top: 400, right: 780, bottom: 740 },
      lines: ['俺は絶対に諦めないからな'],
      text: '俺は絶対に諦めないからな',
      vertical: true,
      confidence: 0.93,
      model: 'mock',
      createdAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(tool5.querySelector('.k-select-tool__result')).toBeNull();
    expect(useBreakdownStore.getState().isOpen).toBe(false);
    expect((await host.manga.getPage(rawVol, 5)).blocks).toHaveLength(0);
  });
});

describe('Reader — mobile one-hand dock, edge-page-peek, non-modal bubble switch & zoom reset', () => {
  it('renders edge-page-peek with a 16px gap alongside edge-turn-indicator for next and previous pages in RTL', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, platform: 'android' });
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));
    key('Home');
    expect(spread().dataset['pageIndexes']).toBe('0');

    const zp = screen.getByTestId('zoompan');
    const content = zp.querySelector<HTMLElement>('.k-zoompan__content')!;

    // On page 0 in RTL, pulling rightward from the left edge (dx = +90px -> dragX = +54px, peekWidth = 38px) previews page 1.
    fireEvent.touchStart(zp, { touches: [{ clientX: 24, clientY: 400 }] });
    fireEvent.touchMove(zp, { touches: [{ clientX: 114, clientY: 402 }] });
    const leftPeek = screen.getByTestId('edge-page-peek');
    expect(leftPeek.dataset['side']).toBe('left');
    expect(leftPeek.dataset['pageIndex']).toBe('1');
    expect(leftPeek.dataset['gap']).toBe('16');
    expect(leftPeek.dataset['scale']).toBe('1.00');
    expect(leftPeek.dataset['armed']).toBe('true');
    expect(leftPeek.style.width).toBe('38px');
    expect(content.style.transform).toContain('translate(54px,');
    expect(screen.getByTestId('edge-turn-indicator').dataset['side']).toBe('left');

    fireEvent.touchEnd(zp, { touches: [] });
    expect(screen.queryByTestId('edge-page-peek')).toBeNull();
    expect(spread().dataset['pageIndexes']).toBe('1');

    // On page 1 (2nd page) in RTL, pulling leftward from the right edge (dx = -90px -> dragX = -54px, peekWidth = 38px) previews page 0.
    fireEvent.touchStart(zp, { touches: [{ clientX: 350, clientY: 400 }] });
    fireEvent.touchMove(zp, { touches: [{ clientX: 260, clientY: 402 }] });
    const rightPeek = screen.getByTestId('edge-page-peek');
    expect(rightPeek.dataset['side']).toBe('right');
    expect(rightPeek.dataset['pageIndex']).toBe('0');
    expect(rightPeek.dataset['gap']).toBe('16');
    expect(rightPeek.dataset['scale']).toBe('1.00');
    expect(rightPeek.style.width).toBe('38px');
    expect(content.style.transform).toContain('translate(-54px,');
    expect(screen.getByTestId('edge-turn-indicator').dataset['side']).toBe('right');

    fireEvent.touchEnd(zp, { touches: [] });
    expect(screen.queryByTestId('edge-page-peek')).toBeNull();
    expect(spread().dataset['pageIndexes']).toBe('0');
  });

  it('aligns edge-page-peek top, height, and image scale with the current page at 1x and 2x zoom', async () => {
    const origW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const origH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 390 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 707 });
    try {
      const host = createMockPlatformHost({ latencyMs: 0, platform: 'android' });
      setup(host);
      await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));
      const zp = screen.getByTestId('zoompan');
      const pageCanvas = zp.querySelector<HTMLElement>('.k-page-canvas')!;
      // 1200x1700 page fit to 390px width -> cw = 390, ch = 552.5, centered in sh = 707 -> top = 77.25 (77px), height = 553px.
      expect(pageCanvas.style.width).toBe('390px');
      expect(pageCanvas.style.height).toBe('552.5px');

      // 1x pull rightward from left edge: dx = +100px -> dragX = +60px -> currentLeft = 60px -> peekWidth = 44px (16px gap).
      fireEvent.touchStart(zp, { touches: [{ clientX: 20, clientY: 350 }] });
      fireEvent.touchMove(zp, { touches: [{ clientX: 120, clientY: 352 }] });
      const peek1x = screen.getByTestId('edge-page-peek');
      const peekImg1x = peek1x.querySelector<HTMLElement>('.k-zoompan__peek-img')!;
      const peekBadge1x = peek1x.querySelector<HTMLElement>('.k-zoompan__peek-badge')!;
      expect(peek1x.dataset['scale']).toBe('1.00');
      expect(peek1x.style.top).toBe('77px');
      expect(peek1x.style.height).toBe('553px');
      expect(peek1x.style.width).toBe('44px');
      expect(peekImg1x.style.width).toBe('390px');
      expect(peekImg1x.style.height).toBe('553px');
      expect(peekImg1x.style.objectFit).toBe('fill');
      expect(peekBadge1x.style.bottom).toBe('12px');

      fireEvent.touchCancel(zp);
      expect(screen.queryByTestId('edge-page-peek')).toBeNull();
      expect(spread().dataset['pageIndexes']).toBe('1');

      // Double-tap center (195, 353.5) to zoom to 2.00x (scaledW = 780, scaledH = 1105, maxX = 195, maxY = 199).
      fireEvent.touchStart(zp, { touches: [{ clientX: 195, clientY: 353.5 }] });
      fireEvent.touchEnd(zp, { touches: [] });
      fireEvent.touchStart(zp, { touches: [{ clientX: 195, clientY: 353.5 }] });
      fireEvent.touchEnd(zp, { touches: [] });
      expect(zp.dataset['scale']).toBe('2.00');

      // Pan to left boundary (+195) with vertical pan (+80) and pull overscroll +100px (dragX = +60px).
      fireEvent.touchStart(zp, { touches: [{ clientX: 20, clientY: 270 }] });
      fireEvent.touchMove(zp, { touches: [{ clientX: 30, clientY: 350 }] });
      fireEvent.touchMove(zp, { touches: [{ clientX: 315, clientY: 350 }] });
      const peek2x = screen.getByTestId('edge-page-peek');
      const peekImg2x = peek2x.querySelector<HTMLElement>('.k-zoompan__peek-img')!;
      const peekBadge2x = peek2x.querySelector<HTMLElement>('.k-zoompan__peek-badge')!;
      // currentTop = 707/2 + 80 - 1105/2 = -119; currentLeft = 390/2 + 195 + 60 - 780/2 = 60 -> peekWidth = 44px.
      expect(peek2x.dataset['scale']).toBe('2.00');
      expect(peek2x.style.top).toBe('-119px');
      expect(peek2x.style.height).toBe('1105px');
      expect(peek2x.style.width).toBe('44px');
      expect(peekImg2x.style.width).toBe('780px');
      expect(peekImg2x.style.height).toBe('1105px');
      expect(peekBadge2x.style.bottom).toBe('291px');

      fireEvent.touchCancel(zp);
    } finally {
      if (origW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origW);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      if (origH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origH);
      else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
  });

  it('moves reader learning controls and scrubber into a single-instance bottom dock when MOBILE_PORTRAIT_QUERY matches', async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string): MediaQueryList =>
      ({
        matches: query === MOBILE_PORTRAIT_QUERY,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList) as typeof window.matchMedia;
    try {
      const host = createMockPlatformHost({ latencyMs: 0 });
      setup(host);
      await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));

      const reader = screen.getByTestId('manga-reader');
      expect(reader).toHaveClass('k-reader--mobile-portrait');

      const dock = screen.getByTestId('reader-bottom-dock');
      expect(dock.querySelector('.k-reader__scrubber')).toBeTruthy();
      expect(reader.querySelectorAll('.k-reader__scrubber')).toHaveLength(1);

      for (const id of [
        'toc-toggle',
        'page-indicator',
        'manga-cache-explain-btn',
        'outlines-toggle',
        'select-toggle',
        'guide-toggle',
      ]) {
        expect(screen.getAllByTestId(id)).toHaveLength(1);
        expect(dock.querySelector(`[data-testid="${id}"]`)).toBeTruthy();
      }
      expect(screen.getByTestId('page-indicator')).toHaveTextContent('第 2 / 10 页');

      // Mobile RTL scrubber shows 10 (left) -> 1 (right) bounds and updates --k-scrub-pct as pages turn.
      const row = dock.querySelector<HTMLElement>('.k-reader__scrubber-row')!;
      expect(row.dataset['direction']).toBe('rtl');
      const bounds = [...row.querySelectorAll('.k-reader__scrubber-bound')].map((el) => [
        el.getAttribute('data-bound'),
        el.textContent,
      ]);
      expect(bounds).toEqual([
        ['end', '10'],
        ['start', '1'],
      ]);
      const input = dock.querySelector<HTMLInputElement>('.k-reader__scrubber')!;
      expect(input).toHaveClass('is-rtl');
      expect(parseFloat(input.style.getPropertyValue('--k-scrub-pct'))).toBeCloseTo((1 / 9) * 100, 3);

      key('ArrowLeft');
      expect(parseFloat(input.style.getPropertyValue('--k-scrub-pct'))).toBeCloseTo((2 / 9) * 100, 3);

      // TOC sheet scrubber mirrors bounds and --k-scrub-pct.
      fireEvent.click(screen.getByTestId('toc-toggle'));
      const tocSheet = await screen.findByTestId('manga-toc-sheet');
      const tocRow = tocSheet.querySelector<HTMLElement>('.k-reader__scrubber-row')!;
      expect(tocRow.dataset['direction']).toBe('rtl');
      expect([...tocRow.querySelectorAll('.k-reader__scrubber-bound')].map((el) => el.textContent)).toEqual(['10', '1']);
      const tocInput = tocRow.querySelector<HTMLInputElement>('.k-reader__scrubber')!;
      expect(parseFloat(tocInput.style.getPropertyValue('--k-scrub-pct'))).toBeCloseTo((2 / 9) * 100, 3);
      fireEvent.click(screen.getByTestId('toc-toggle'));

      // Switching to single-ltr flips bounds to 1 -> 10 and drops .is-rtl.
      fireEvent.click(screen.getByRole('button', { name: '阅读模式' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /单页（左→右）/ }));
      await waitFor(() => expect(row.dataset['direction']).toBe('ltr'));
      expect([...row.querySelectorAll('.k-reader__scrubber-bound')].map((el) => el.textContent)).toEqual(['1', '10']);
      expect(input).not.toHaveClass('is-rtl');
      expect(mangaCss).toMatch(/\.k-reader__scrubber\.is-rtl::-webkit-slider-runnable-track\s*\{[^}]*linear-gradient\(to left,\s*var\(--md-sys-color-primary\)\s+var\(--k-scrub-pct/s);
      expect(mangaCss).toMatch(/\.k-reader__scrubber::-webkit-slider-runnable-track\s*\{[^}]*linear-gradient\(to right,\s*var\(--md-sys-color-primary\)\s+var\(--k-scrub-pct/s);
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it('switches bubbles in 1 tap while non-modal peek breakdown is open, and closes on blank/edge tap without turning the page', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, platform: 'android' });
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));

    const zp = screen.getByTestId('zoompan');
    const overlay = await screen.findByTestId('block-overlay-1');
    const block0 = overlay.querySelector('[data-block-index="0"]') as HTMLElement;
    const block1 = overlay.querySelector('[data-block-index="1"]') as HTMLElement;

    // 1. Tap first bubble -> non-modal peek BottomSheet opens.
    fireEvent.click(block0);
    await waitFor(() => expect(useBreakdownStore.getState().isOpen).toBe(true));
    expect(useBreakdownStore.getState().request?.sentence).toBe('おはよう、ことり。');
    expect(document.querySelector('.k-bottom-sheet-scrim')).toHaveClass('is-passthrough');
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'false');

    // 2. Tap second bubble directly while sheet is open -> switches breakdown in 1 tap!
    fireEvent.click(block1);
    await waitFor(() => expect(useBreakdownStore.getState().request?.sentence).toBe('今日も早いね。'));
    expect(useBreakdownStore.getState().isOpen).toBe(true);

    // 3. Tap left edge while breakdown is open -> closes breakdown WITHOUT turning the page or toggling immersive!
    fireEvent.touchStart(zp, { touches: [{ clientX: 80, clientY: 200 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(useBreakdownStore.getState().isOpen).toBe(false);
    expect(spread().dataset['pageIndexes']).toBe('1');
    expect(screen.getByTestId('manga-reader').dataset['immersive']).toBe('false');

    // 4. Re-open bubble, then tap blank center -> closes breakdown without entering immersive mode.
    fireEvent.click(block0);
    await waitFor(() => expect(useBreakdownStore.getState().isOpen).toBe(true));
    fireEvent.touchStart(zp, { touches: [{ clientX: 500, clientY: 200 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(useBreakdownStore.getState().isOpen).toBe(false);
    expect(screen.getByTestId('manga-reader').dataset['immersive']).toBe('false');

    // 5. Re-open bubble, then swipe to next page -> auto-closes breakdown for old page.
    fireEvent.click(block0);
    await waitFor(() => expect(useBreakdownStore.getState().isOpen).toBe(true));
    fireEvent.touchStart(zp, { touches: [{ clientX: 120, clientY: 220 }] });
    fireEvent.touchMove(zp, { touches: [{ clientX: 260, clientY: 222 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(spread().dataset['pageIndexes']).toBe('2');
    await waitFor(() => expect(useBreakdownStore.getState().isOpen).toBe(false));
  });

  it('shows zoom-reset-pill when zoomed in (2x) and resets scale to 1.00 on click', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, platform: 'android' });
    setup(host);
    await waitFor(() => expect(spread().dataset['pageIndexes']).toBe('1'));
    const zp = screen.getByTestId('zoompan');
    expect(screen.queryByTestId('zoom-reset-pill')).toBeNull();

    // Double-tap to zoom to 2.00x.
    fireEvent.touchStart(zp, { touches: [{ clientX: 500, clientY: 400 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    fireEvent.touchStart(zp, { touches: [{ clientX: 504, clientY: 402 }] });
    fireEvent.touchEnd(zp, { touches: [] });
    expect(zp.dataset['scale']).toBe('2.00');

    const pill = screen.getByTestId('zoom-reset-pill');
    expect(pill).toHaveTextContent('1×');
    fireEvent.click(pill);
    expect(zp.dataset['scale']).toBe('1.00');
    expect(screen.queryByTestId('zoom-reset-pill')).toBeNull();
  });
});
