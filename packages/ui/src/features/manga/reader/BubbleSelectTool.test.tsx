import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MangaPage } from '@kotori/core';
import { HostProvider } from '../../../host/HostContext';
import { createMockPlatformHost } from '../../../host/mock-host';
import { useBreakdownStore } from '../../../stores/breakdown';
import { useSettingsStore } from '../../../stores/settings';
import { BubbleSelectTool } from './BubbleSelectTool';

const VOL = 'vol-hoshikuzu-raw-1';

beforeAll(() => {
  // jsdom: no PointerEvent, no image loading, no canvas.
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
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});

beforeEach(() => {
  useBreakdownStore.getState().reset();
  useSettingsStore.getState().reset();
});
afterEach(cleanup);

describe('BubbleSelectTool', () => {
  it('drag-select → ocrBubble({explain:true}) → breakdown → save as vlm block', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const page = (await host.manga.getPages(VOL))[3] as MangaPage;
    expect(page.blocks).toHaveLength(0);
    const ocr = vi.spyOn(host.ai, 'ocrBubble');
    const onPageUpdated = vi.fn();
    render(
      <HostProvider host={host}>
        <BubbleSelectTool volumeId={VOL} page={page} onPageUpdated={onPageUpdated} />
      </HostProvider>,
    );
    const tool = screen.getByTestId('select-tool-3');
    tool.getBoundingClientRect = () => ({ left: 0, top: 0, width: page.width, height: page.height, right: page.width, bottom: page.height, x: 0, y: 0, toJSON: () => ({}) });

    // Drag over the 「行かなきゃ」 bubble (page px == client px here), bottom-right → top-left.
    fireEvent.pointerDown(tool, { clientX: 1070, clientY: 370, button: 0, pointerId: 1 });
    fireEvent.pointerMove(tool, { clientX: 990, clientY: 140, pointerId: 1 });
    fireEvent.pointerUp(tool, { clientX: 980, clientY: 100, pointerId: 1 });

    await waitFor(() => expect(ocr).toHaveBeenCalledTimes(1));
    const req = ocr.mock.calls[0]![0];
    expect(req).toMatchObject({ volumeId: VOL, pageIndex: 3, explain: true, rect: { left: 980, top: 100, right: 1070, bottom: 370 } });
    expect(req.image.mimeType).toBe('image/jpeg');

    await waitFor(() => expect(useBreakdownStore.getState().explanation?.sentence).toBe('行かなきゃ'));
    const s = useBreakdownStore.getState();
    expect(s.isOpen).toBe(true);
    expect(s.request?.source).toEqual({ kind: 'manga', volumeId: VOL, pageIndex: 3 });
    expect(await screen.findByText('行かなきゃ')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '保存为文本块' }));
    await waitFor(() => expect(onPageUpdated).toHaveBeenCalledTimes(1));
    const updated = onPageUpdated.mock.calls[0]![0] as MangaPage;
    expect(updated.blocks).toHaveLength(1);
    expect(updated.blocks[0]).toMatchObject({ index: 0, source: 'vlm', text: '行かなきゃ', vertical: true });
  });

  it('ignores tiny accidental drags', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const page = (await host.manga.getPages(VOL))[1] as MangaPage;
    const ocr = vi.spyOn(host.ai, 'ocrBubble');
    render(
      <HostProvider host={host}>
        <BubbleSelectTool volumeId={VOL} page={page} onPageUpdated={() => {}} />
      </HostProvider>,
    );
    const tool = screen.getByTestId('select-tool-1');
    tool.getBoundingClientRect = () => ({ left: 0, top: 0, width: page.width, height: page.height, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.pointerDown(tool, { clientX: 100, clientY: 100, button: 0 });
    fireEvent.pointerUp(tool, { clientX: 104, clientY: 103 });
    await new Promise((r) => setTimeout(r, 10));
    expect(ocr).not.toHaveBeenCalled();
  });

  it('flips result popover upward and anchors to right edge when selection is near bottom-right', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const page = (await host.manga.getPages(VOL))[3] as MangaPage;
    render(
      <HostProvider host={host}>
        <BubbleSelectTool volumeId={VOL} page={page} onPageUpdated={() => {}} />
      </HostProvider>,
    );
    const tool = screen.getByTestId('select-tool-3');
    tool.getBoundingClientRect = () => ({ left: 0, top: 0, width: page.width, height: page.height, right: page.width, bottom: page.height, x: 0, y: 0, toJSON: () => ({}) });

    const left = Math.round(page.width * 0.72);
    const right = Math.round(page.width * 0.96);
    const top = Math.round(page.height * 0.78);
    const bottom = Math.round(page.height * 0.96);

    fireEvent.pointerDown(tool, { clientX: left, clientY: top, button: 0, pointerId: 1 });
    fireEvent.pointerMove(tool, { clientX: right, clientY: bottom, pointerId: 1 });
    fireEvent.pointerUp(tool, { clientX: right, clientY: bottom, pointerId: 1 });

    await waitFor(() => {
      const card = tool.querySelector<HTMLElement>('.k-select-tool__result');
      expect(card).not.toBeNull();
      expect(card).toHaveAttribute('data-placement', 'top');
      expect(card!.style.bottom).not.toBe('');
      expect(card!.style.top).toBe('');
      expect(card!.style.right).not.toBe('');
      expect(card!.style.left).toBe('');
      expect(card!.style.maxHeight).toMatch(/^calc\(.+ - 16px\)$/);
    });
  });

  it('bounds maxHeight to available space above when a tall bottom-reaching selection flips upward', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const page = (await host.manga.getPages(VOL))[3] as MangaPage;
    render(
      <HostProvider host={host}>
        <BubbleSelectTool volumeId={VOL} page={page} onPageUpdated={() => {}} />
      </HostProvider>,
    );
    const tool = screen.getByTestId('select-tool-3');
    tool.getBoundingClientRect = () => ({ left: 0, top: 0, width: page.width, height: page.height, right: page.width, bottom: page.height, x: 0, y: 0, toJSON: () => ({}) });

    // Selection spans from 10% down to 95% (spaceBelow = 5%, spaceAbove = 10% -> flips top, bottom capped at 85% -> avail = 15%).
    fireEvent.pointerDown(tool, { clientX: Math.round(page.width * 0.1), clientY: Math.round(page.height * 0.1), button: 0, pointerId: 1 });
    fireEvent.pointerMove(tool, { clientX: Math.round(page.width * 0.4), clientY: Math.round(page.height * 0.95), pointerId: 1 });
    fireEvent.pointerUp(tool, { clientX: Math.round(page.width * 0.4), clientY: Math.round(page.height * 0.95), pointerId: 1 });

    await waitFor(() => {
      const card = tool.querySelector<HTMLElement>('.k-select-tool__result');
      expect(card).not.toBeNull();
      expect(card).toHaveAttribute('data-placement', 'top');
      expect(card!.style.bottom).toBe('85%');
      expect(card!.style.maxHeight).toBe('calc(15% - 16px)');
    });
  });

  it('aborts in-flight OCR and clears selection/result immediately when page changes without unmounting', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const pages = await host.manga.getPages(VOL);
    const page3 = pages[3] as MangaPage;
    const page4 = pages[4] as MangaPage;

    let capturedSignal: AbortSignal | undefined;
    let resolveOcr: ((res: Awaited<ReturnType<typeof host.ai.ocrBubble>>) => void) | undefined;
    vi.spyOn(host.ai, 'ocrBubble').mockImplementation(
      (req, opts) =>
        new Promise((resolve) => {
          capturedSignal = opts?.signal;
          resolveOcr = resolve;
          void req;
        }),
    );

    const onPageUpdated = vi.fn();
    const { rerender } = render(
      <HostProvider host={host}>
        <BubbleSelectTool volumeId={VOL} page={page3} onPageUpdated={onPageUpdated} />
      </HostProvider>,
    );
    const tool3 = screen.getByTestId('select-tool-3');
    tool3.getBoundingClientRect = () => ({ left: 0, top: 0, width: page3.width, height: page3.height, right: page3.width, bottom: page3.height, x: 0, y: 0, toJSON: () => ({}) });

    fireEvent.pointerDown(tool3, { clientX: 1070, clientY: 370, button: 0, pointerId: 1 });
    fireEvent.pointerMove(tool3, { clientX: 990, clientY: 140, pointerId: 1 });
    fireEvent.pointerUp(tool3, { clientX: 980, clientY: 100, pointerId: 1 });

    await waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);
    expect(tool3.querySelector('.k-select-tool__rect')).not.toBeNull();
    expect(tool3.querySelector('.k-select-tool__result')).not.toBeNull();

    // Switch to page 4 while page 3 OCR is still in flight.
    rerender(
      <HostProvider host={host}>
        <BubbleSelectTool volumeId={VOL} page={page4} onPageUpdated={onPageUpdated} />
      </HostProvider>,
    );

    const tool4 = screen.getByTestId('select-tool-4');
    expect(capturedSignal?.aborted).toBe(true);
    expect(tool4.querySelector('.k-select-tool__rect')).toBeNull();
    expect(tool4.querySelector('.k-select-tool__result')).toBeNull();

    // Even if a host ignores AbortSignal and resolves later, stale OCR must not appear or open breakdown.
    resolveOcr?.({
      volumeId: VOL,
      pageIndex: 3,
      rect: { left: 980, top: 100, right: 1070, bottom: 370 },
      lines: ['行かなきゃ'],
      text: '行かなきゃ',
      vertical: true,
      confidence: 0.93,
      model: 'mock',
      createdAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(tool4.querySelector('.k-select-tool__result')).toBeNull();
    expect(useBreakdownStore.getState().isOpen).toBe(false);
    expect(onPageUpdated).not.toHaveBeenCalled();
  });

  it('clears completed selection/result immediately on page change so old bubble cannot be saved to the new page', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const pages = await host.manga.getPages(VOL);
    const page3 = pages[3] as MangaPage;
    const page4 = pages[4] as MangaPage;
    const onPageUpdated = vi.fn();

    const { rerender } = render(
      <HostProvider host={host}>
        <BubbleSelectTool volumeId={VOL} page={page3} onPageUpdated={onPageUpdated} />
      </HostProvider>,
    );
    const tool3 = screen.getByTestId('select-tool-3');
    tool3.getBoundingClientRect = () => ({ left: 0, top: 0, width: page3.width, height: page3.height, right: page3.width, bottom: page3.height, x: 0, y: 0, toJSON: () => ({}) });

    fireEvent.pointerDown(tool3, { clientX: 1070, clientY: 370, button: 0, pointerId: 1 });
    fireEvent.pointerMove(tool3, { clientX: 990, clientY: 140, pointerId: 1 });
    fireEvent.pointerUp(tool3, { clientX: 980, clientY: 100, pointerId: 1 });

    expect(await screen.findByText('行かなきゃ')).toBeInTheDocument();
    expect(screen.getByTestId('select-tool-save-btn')).toBeEnabled();

    // Flip to page 4 -> old selection box and save button vanish immediately.
    rerender(
      <HostProvider host={host}>
        <BubbleSelectTool volumeId={VOL} page={page4} onPageUpdated={onPageUpdated} />
      </HostProvider>,
    );

    const tool4 = screen.getByTestId('select-tool-4');
    expect(tool4.querySelector('.k-select-tool__rect')).toBeNull();
    expect(tool4.querySelector('.k-select-tool__result')).toBeNull();
    expect(screen.queryByTestId('select-tool-save-btn')).toBeNull();
    expect(screen.queryByText('行かなきゃ')).toBeNull();
  });

  it('locks save synchronously on rapid double-click to write only one block, and unlocks on error for retry', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const page = (await host.manga.getPages(VOL))[3] as MangaPage;
    const realAddBlocks = host.manga.addBlocks.bind(host.manga);

    let releaseFirstSave!: () => void;
    let callCount = 0;
    const addBlocksSpy = vi.spyOn(host.manga, 'addBlocks').mockImplementation(async (volId, pageIndex, blocks) => {
      callCount += 1;
      if (callCount === 1) {
        // Simulate first save failing after delay so we verify lock + error unlock.
        await new Promise<void>((resolve) => {
          releaseFirstSave = resolve;
        });
        throw new Error('temporary network error');
      }
      // Second save succeeds after a short async delay.
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      return realAddBlocks(volId, pageIndex, blocks);
    });

    const onPageUpdated = vi.fn();
    render(
      <HostProvider host={host}>
        <BubbleSelectTool volumeId={VOL} page={page} onPageUpdated={onPageUpdated} />
      </HostProvider>,
    );
    const tool = screen.getByTestId('select-tool-3');
    tool.getBoundingClientRect = () => ({ left: 0, top: 0, width: page.width, height: page.height, right: page.width, bottom: page.height, x: 0, y: 0, toJSON: () => ({}) });

    fireEvent.pointerDown(tool, { clientX: 1070, clientY: 370, button: 0, pointerId: 1 });
    fireEvent.pointerMove(tool, { clientX: 990, clientY: 140, pointerId: 1 });
    fireEvent.pointerUp(tool, { clientX: 980, clientY: 100, pointerId: 1 });

    const saveBtn = await screen.findByTestId('select-tool-save-btn');
    expect(saveBtn).toBeEnabled();

    // Two native clicks inside a single act() before React commits disabled -> exercises synchronous savingRef lock.
    act(() => {
      saveBtn.click();
      saveBtn.click();
    });
    expect(addBlocksSpy).toHaveBeenCalledTimes(1);
    expect(saveBtn).toBeDisabled();
    expect(saveBtn).toHaveAttribute('aria-busy', 'true');
    expect(saveBtn).toHaveTextContent('正在保存…');

    // First save fails -> lock clears and button re-enables for retry.
    releaseFirstSave();
    await waitFor(() => expect(saveBtn).toBeEnabled());
    expect(saveBtn).not.toHaveAttribute('aria-busy');
    expect(saveBtn).toHaveTextContent('保存为文本块');
    expect(onPageUpdated).not.toHaveBeenCalled();

    // Rapid same-tick double-click on retry -> still sends exactly one addBlocks call and writes 1 block.
    act(() => {
      saveBtn.click();
      saveBtn.click();
    });
    expect(addBlocksSpy).toHaveBeenCalledTimes(2);
    expect(saveBtn).toBeDisabled();
    expect(saveBtn).toHaveAttribute('aria-busy', 'true');

    await waitFor(() => expect(onPageUpdated).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(saveBtn).toHaveTextContent('已保存到本页'));
    expect(saveBtn).toBeDisabled();
    const updated = onPageUpdated.mock.calls[0]![0] as MangaPage;
    expect(updated.blocks).toHaveLength(1);
    expect((await host.manga.getPage(VOL, 3)).blocks).toHaveLength(1);
  });

  it('does not let an earlier in-flight save mark a newly selected bubble as saved', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const page = (await host.manga.getPages(VOL))[3] as MangaPage;
    const realAddBlocks = host.manga.addBlocks.bind(host.manga);

    let releaseFirstSave!: () => void;
    vi.spyOn(host.manga, 'addBlocks').mockImplementationOnce(async (volId, pageIndex, blocks) => {
      await new Promise<void>((resolve) => {
        releaseFirstSave = resolve;
      });
      return realAddBlocks(volId, pageIndex, blocks);
    });

    const onPageUpdated = vi.fn();
    render(
      <HostProvider host={host}>
        <BubbleSelectTool volumeId={VOL} page={page} onPageUpdated={onPageUpdated} />
      </HostProvider>,
    );
    const tool = screen.getByTestId('select-tool-3');
    tool.getBoundingClientRect = () => ({ left: 0, top: 0, width: page.width, height: page.height, right: page.width, bottom: page.height, x: 0, y: 0, toJSON: () => ({}) });

    // Select bubble 1 and start saving.
    fireEvent.pointerDown(tool, { clientX: 1070, clientY: 370, button: 0, pointerId: 1 });
    fireEvent.pointerMove(tool, { clientX: 990, clientY: 140, pointerId: 1 });
    fireEvent.pointerUp(tool, { clientX: 980, clientY: 100, pointerId: 1 });
    const saveBtn1 = await screen.findByTestId('select-tool-save-btn');
    fireEvent.click(saveBtn1);
    expect(saveBtn1).toBeDisabled();

    // Immediately drag bubble 2 before bubble 1 save settles.
    fireEvent.pointerDown(tool, { clientX: 520, clientY: 1180, button: 0, pointerId: 2 });
    fireEvent.pointerMove(tool, { clientX: 340, clientY: 920, pointerId: 2 });
    fireEvent.pointerUp(tool, { clientX: 340, clientY: 880, pointerId: 2 });

    expect(await screen.findByText('体だけは大切にしてくださいね。')).toBeInTheDocument();
    const saveBtn2 = screen.getByTestId('select-tool-save-btn');
    expect(saveBtn2).toBeEnabled();

    // Now bubble 1's save finishes -> bubble 2's save button must stay enabled (not marked saved).
    releaseFirstSave();
    await waitFor(() => expect(onPageUpdated).toHaveBeenCalledTimes(1));
    expect(saveBtn2).toBeEnabled();
    expect(saveBtn2).toHaveTextContent('保存为文本块');
  });

  it('clears an in-progress drag if the page changes mid-drag and does not invoke OCR on pointerUp', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const pages = await host.manga.getPages(VOL);
    const page3 = pages[3] as MangaPage;
    const page4 = pages[4] as MangaPage;
    const ocrSpy = vi.spyOn(host.ai, 'ocrBubble');

    const { rerender } = render(
      <HostProvider host={host}>
        <BubbleSelectTool volumeId={VOL} page={page3} onPageUpdated={() => {}} />
      </HostProvider>,
    );
    const tool3 = screen.getByTestId('select-tool-3');
    tool3.getBoundingClientRect = () => ({ left: 0, top: 0, width: page3.width, height: page3.height, right: page3.width, bottom: page3.height, x: 0, y: 0, toJSON: () => ({}) });

    fireEvent.pointerDown(tool3, { clientX: 1070, clientY: 370, button: 0, pointerId: 1 });
    fireEvent.pointerMove(tool3, { clientX: 980, clientY: 100, pointerId: 1 });
    expect(tool3.querySelector('.k-select-tool__rect')).not.toBeNull();

    // Page turns before pointerUp -> drag is cleared.
    rerender(
      <HostProvider host={host}>
        <BubbleSelectTool volumeId={VOL} page={page4} onPageUpdated={() => {}} />
      </HostProvider>,
    );
    const tool4 = screen.getByTestId('select-tool-4');
    expect(tool4.querySelector('.k-select-tool__rect')).toBeNull();

    fireEvent.pointerUp(tool4, { clientX: 980, clientY: 100, pointerId: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(ocrSpy).not.toHaveBeenCalled();
    expect(tool4.querySelector('.k-select-tool__rect')).toBeNull();
  });

  it('aborts before calling host.ai.ocrBubble if the page changes while cropPageImage is still decoding', async () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const pages = await host.manga.getPages(VOL);
    const page3 = pages[3] as MangaPage;
    const page4 = pages[4] as MangaPage;
    const ocrSpy = vi.spyOn(host.ai, 'ocrBubble');

    // Hold image load so cropPageImage stays pending across the page switch.
    const origSrc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
    const pendingImages: HTMLImageElement[] = [];
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      configurable: true,
      get(this: HTMLImageElement) {
        return this.getAttribute('src') ?? '';
      },
      set(this: HTMLImageElement, v: string) {
        this.setAttribute('src', v);
        pendingImages.push(this);
      },
    });
    try {
      const { rerender } = render(
        <HostProvider host={host}>
          <BubbleSelectTool volumeId={VOL} page={page3} onPageUpdated={() => {}} />
        </HostProvider>,
      );
      const tool3 = screen.getByTestId('select-tool-3');
      tool3.getBoundingClientRect = () => ({ left: 0, top: 0, width: page3.width, height: page3.height, right: page3.width, bottom: page3.height, x: 0, y: 0, toJSON: () => ({}) });

      fireEvent.pointerDown(tool3, { clientX: 1070, clientY: 370, button: 0, pointerId: 1 });
      fireEvent.pointerMove(tool3, { clientX: 990, clientY: 140, pointerId: 1 });
      fireEvent.pointerUp(tool3, { clientX: 980, clientY: 100, pointerId: 1 });
      expect(pendingImages.length).toBeGreaterThanOrEqual(1);

      // Turn to page 4 before image finishes decoding.
      rerender(
        <HostProvider host={host}>
          <BubbleSelectTool volumeId={VOL} page={page4} onPageUpdated={() => {}} />
        </HostProvider>,
      );

      // Now finish decoding the old image -> aborted check must stop before calling host.ai.ocrBubble.
      for (const img of pendingImages) img.onload?.(new Event('load'));
      await new Promise((r) => setTimeout(r, 20));
      expect(ocrSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId('select-tool-4').querySelector('.k-select-tool__result')).toBeNull();
    } finally {
      if (origSrc) Object.defineProperty(HTMLImageElement.prototype, 'src', origSrc);
    }
  });
});
