import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchBackNavigation } from '../../app/routes';
import { resetStores } from '../../test/utils';
import { Menu, type MenuProps } from './Menu';
import { Tooltip } from './Tooltip';

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height });
}

function mockElementRects(rects: {
  anchor?: DOMRect;
  menu?: DOMRect;
  tooltip?: DOMRect;
}): () => void {
  const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (rects.anchor && (this.classList.contains('k-menu-anchor') || this.classList.contains('k-tooltip'))) {
      return rects.anchor;
    }
    if (rects.menu && this.classList.contains('k-menu')) {
      return rects.menu;
    }
    if (rects.tooltip && this.classList.contains('k-tooltip__bubble')) {
      return rects.tooltip;
    }
    return makeRect(0, 0, 0, 0);
  });
  return () => spy.mockRestore();
}

function renderMenu(props: Partial<MenuProps> = {}) {
  const onSelectA = vi.fn();
  const onSelectB = vi.fn();
  const utils = render(
    <div style={{ overflow: 'hidden', height: 56 }} data-testid="overflow-box">
      <Menu
        items={[
          { key: 'a', label: '0.75×', onSelect: onSelectA, testId: 'item-a' },
          { key: 'b', label: '1×', selected: true, onSelect: onSelectB, testId: 'item-b' },
        ]}
        trigger={({ open, toggle }) => (
          <button type="button" data-testid="menu-trigger" aria-expanded={open} onClick={toggle}>
            Speed
          </button>
        )}
        {...props}
      />
    </div>,
  );
  return { ...utils, onSelectA, onSelectB };
}

describe('Menu', () => {
  beforeEach(() => {
    resetStores();
    setViewport(1024, 768);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
  });

  it('portals .k-menu into document.body to escape overflow:hidden ancestors and marks anchor data-open', () => {
    renderMenu();
    const overflowBox = screen.getByTestId('overflow-box');
    const anchor = overflowBox.querySelector('.k-menu-anchor')!;
    expect(anchor).not.toHaveAttribute('data-open');
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(screen.getByTestId('menu-trigger'));

    const menu = screen.getByRole('menu');
    expect(anchor).toHaveAttribute('data-open', 'true');
    expect(overflowBox.contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
  });

  it('opens downward when there is sufficient room below the trigger', () => {
    setViewport(1280, 720);
    mockElementRects({
      anchor: makeRect(600, 100, 60, 36),
      menu: makeRect(0, 0, 200, 180),
    });

    renderMenu({ align: 'end' });
    fireEvent.click(screen.getByTestId('menu-trigger'));

    const menu = screen.getByRole('menu');
    expect(menu).toHaveAttribute('data-placement', 'bottom');
    expect(menu.style.top).toBe('140px');
    expect(menu.style.bottom).toBe('');
    expect(menu.style.left).toBe('460px');
    expect(menu.style.maxHeight).toBe('432px');
  });

  it('auto-flips upward when trigger is near the bottom of the viewport', () => {
    setViewport(1280, 720);
    mockElementRects({
      anchor: makeRect(740, 676, 60, 36),
      menu: makeRect(0, 0, 196, 260),
    });

    renderMenu({ align: 'end' });
    fireEvent.click(screen.getByTestId('menu-trigger'));

    const menu = screen.getByRole('menu');
    expect(menu).toHaveAttribute('data-placement', 'top');
    // bottom edge sits 4px above anchor.top (676 - 4 = 672) => bottom = 720 - 672 = 48px
    expect(menu.style.bottom).toBe('48px');
    expect(menu.style.top).toBe('');
    expect(menu.style.left).toBe('604px');
    expect(menu.style.maxHeight).toBe('432px');
  });

  it('honours explicit placement="top" and placement="bottom"', () => {
    setViewport(1000, 800);
    mockElementRects({
      anchor: makeRect(400, 200, 60, 36),
      menu: makeRect(0, 0, 200, 150),
    });

    const { unmount } = renderMenu({ placement: 'top' });
    fireEvent.click(screen.getByTestId('menu-trigger'));
    expect(screen.getByRole('menu')).toHaveAttribute('data-placement', 'top');
    unmount();

    mockElementRects({
      anchor: makeRect(400, 740, 60, 36),
      menu: makeRect(0, 0, 200, 150),
    });
    renderMenu({ placement: 'bottom' });
    fireEvent.click(screen.getByTestId('menu-trigger'));
    expect(screen.getByRole('menu')).toHaveAttribute('data-placement', 'bottom');
  });

  it('clamps left edge inside viewport when align="end" is near the left edge', () => {
    setViewport(360, 800);
    mockElementRects({
      anchor: makeRect(80, 48, 40, 36),
      menu: makeRect(0, 0, 260, 200),
    });

    renderMenu({ align: 'end' });
    fireEvent.click(screen.getByTestId('menu-trigger'));

    const menu = screen.getByRole('menu');
    // Unclamped would be 120 - 260 = -140; clamped to 8px margin.
    expect(menu.style.left).toBe('8px');
  });

  it('clamps right edge inside viewport when align="start" is near the right edge', () => {
    setViewport(400, 800);
    mockElementRects({
      anchor: makeRect(320, 100, 60, 36),
      menu: makeRect(0, 0, 200, 150),
    });

    renderMenu({ align: 'start' });
    fireEvent.click(screen.getByTestId('menu-trigger'));

    const menu = screen.getByRole('menu');
    // Max left = 400 - 8 - 200 = 192px.
    expect(menu.style.left).toBe('192px');
  });

  it('clamps maxHeight to Math.min(0.6 * viewportHeight, availableSpaceOnChosenSide)', () => {
    setViewport(800, 360);
    mockElementRects({
      anchor: makeRect(600, 220, 60, 36),
      menu: makeRect(0, 0, 200, 320),
    });

    renderMenu();
    fireEvent.click(screen.getByTestId('menu-trigger'));

    const menu = screen.getByRole('menu');
    // availBelow = 360 - 8 - 260 = 92; availAbove = 216 - 8 = 208; 0.6 * 360 = 216 => picks top, maxHeight = 208
    expect(menu).toHaveAttribute('data-placement', 'top');
    expect(menu.style.maxHeight).toBe('208px');
  });

  it('keeps menu open on clicks inside custom children, closes on item select or outside click', () => {
    const onChildClick = vi.fn();
    const { onSelectA } = renderMenu({
      children: (
        <div data-testid="custom-footer">
          <button type="button" data-testid="child-btn" onClick={onChildClick}>
            Delay +100
          </button>
        </div>
      ),
    });

    fireEvent.click(screen.getByTestId('menu-trigger'));
    expect(screen.getByRole('menu')).toBeInTheDocument();

    // Clicking custom children inside portaled menu must not close it.
    fireEvent.mouseDown(screen.getByTestId('child-btn'));
    fireEvent.click(screen.getByTestId('child-btn'));
    expect(onChildClick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('menu')).toBeInTheDocument();

    // Outside click closes it.
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();

    // Re-open and select a menuitem -> invokes onSelect and closes.
    fireEvent.click(screen.getByTestId('menu-trigger'));
    fireEvent.click(screen.getByTestId('item-a'));
    expect(onSelectA).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes on Escape and stops propagation', () => {
    const outerKey = vi.fn();
    window.addEventListener('keydown', outerKey);
    try {
      renderMenu();
      fireEvent.click(screen.getByTestId('menu-trigger'));
      expect(screen.getByRole('menu')).toBeInTheDocument();

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(outerKey).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', outerKey);
    }
  });

  it('closes via Android back interceptor before falling through', () => {
    renderMenu();
    fireEvent.click(screen.getByTestId('menu-trigger'));
    expect(screen.getByRole('menu')).toBeInTheDocument();

    let handled = false;
    act(() => {
      handled = dispatchBackNavigation();
    });
    expect(handled).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();

    act(() => {
      handled = dispatchBackNavigation();
    });
    expect(handled).toBe(false);
  });

  it('portals into document.fullscreenElement when fullscreen is active', () => {
    const fsRoot = document.createElement('div');
    document.body.appendChild(fsRoot);
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: fsRoot });
    fsRoot.getBoundingClientRect = () => makeRect(0, 0, 1280, 720);
    mockElementRects({
      anchor: makeRect(1100, 660, 60, 36),
      menu: makeRect(0, 0, 196, 240),
    });

    try {
      renderMenu();
      fireEvent.click(screen.getByTestId('menu-trigger'));
      const menu = screen.getByRole('menu');
      expect(menu.parentElement).toBe(fsRoot);
      expect(menu).toHaveAttribute('data-placement', 'top');
    } finally {
      fsRoot.remove();
    }
  });

  it('ignores internal menu scrolls, repositions on ancestor scroll, and closes if anchor scrolls out of view', () => {
    setViewport(1000, 800);
    let anchorTop = 200;
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('k-menu-anchor')) return makeRect(400, anchorTop, 60, 36);
      if (this.classList.contains('k-menu')) return makeRect(0, 0, 200, 160);
      return makeRect(0, 0, 0, 0);
    });

    try {
      renderMenu();
      fireEvent.click(screen.getByTestId('menu-trigger'));
      const menu = screen.getByRole('menu');
      expect(menu.style.top).toBe('240px');

      // Internal scroll inside .k-menu keeps menu open and unchanged.
      fireEvent.scroll(menu);
      expect(screen.getByRole('menu')).toBeInTheDocument();

      // Ancestor scroll moves anchor down -> menu repositions.
      anchorTop = 300;
      fireEvent.scroll(window);
      expect(screen.getByRole('menu').style.top).toBe('340px');

      // Anchor scrolls completely off the top of the viewport -> menu closes.
      anchorTop = -50;
      fireEvent.scroll(window);
      expect(screen.queryByRole('menu')).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('closes when anchor scrolls out of an inner scroll container even if still within the viewport', () => {
    setViewport(1000, 800);
    let anchorTop = 200;
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'overflow-box') return makeRect(0, 80, 1000, 720);
      if (this.classList.contains('k-menu-anchor')) return makeRect(400, anchorTop, 60, 36);
      if (this.classList.contains('k-menu')) return makeRect(0, 0, 200, 160);
      return makeRect(0, 0, 0, 0);
    });

    try {
      renderMenu();
      const scrollBox = screen.getByTestId('overflow-box');
      fireEvent.click(screen.getByTestId('menu-trigger'));
      expect(screen.getByRole('menu')).toBeInTheDocument();

      // Anchor scrolled inside the scroll box (still visible: 120..156 within 80..800) -> stays open & repositions.
      anchorTop = 120;
      fireEvent.scroll(scrollBox);
      expect(screen.getByRole('menu').style.top).toBe('160px');

      // Anchor scrolled above the scroll box top (40..76 <= container.top 80), even though y>=0 in viewport -> closes.
      anchorTop = 40;
      fireEvent.scroll(scrollBox);
      expect(screen.queryByRole('menu')).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('falls back cleanly in jsdom when getBoundingClientRect returns zeros', () => {
    renderMenu();
    fireEvent.click(screen.getByTestId('menu-trigger'));
    const menu = screen.getByRole('menu');
    expect(menu).toHaveAttribute('data-placement', 'bottom');
    expect(menu.style.left).toBe('8px');
    expect(menu.style.top).toBe('8px');
    expect(menu.style.maxHeight).toBe('460px');
  });
});

describe('Tooltip', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('portals to document.body, flips downward near top edge, and clamps horizontally', () => {
    setViewport(360, 640);
    mockElementRects({
      anchor: makeRect(10, 4, 32, 32),
      tooltip: makeRect(0, 0, 160, 28),
    });

    render(
      <div style={{ overflow: 'hidden' }} data-testid="clip-wrap">
        <Tooltip text="Playback speed">
          <button type="button" data-testid="tip-target">
            1×
          </button>
        </Tooltip>
      </div>,
    );

    fireEvent.mouseEnter(screen.getByTestId('tip-target').parentElement!);
    const tip = screen.getByRole('tooltip');
    expect(screen.getByTestId('clip-wrap').contains(tip)).toBe(false);
    expect(tip.parentElement).toBe(document.body);
    expect(tip).toHaveAttribute('data-placement', 'bottom');
    expect(tip.style.left).toBe('8px');

    fireEvent.mouseLeave(screen.getByTestId('tip-target').parentElement!);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('dismisses on Escape and does not stick open on touch taps', () => {
    setViewport(360, 640);
    mockElementRects({
      anchor: makeRect(100, 200, 32, 32),
      tooltip: makeRect(0, 0, 120, 28),
    });

    render(
      <Tooltip text="Repeat line">
        <button type="button" data-testid="tip-btn">
          R
        </button>
      </Tooltip>,
    );

    const wrapper = screen.getByTestId('tip-btn').parentElement!;
    fireEvent.focus(wrapper);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();

    // Touch tap should suppress subsequent synthetic mouseenter/focus.
    const touchDown = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(touchDown, 'pointerType', { value: 'touch' });
    fireEvent(wrapper, touchDown);
    fireEvent.mouseEnter(wrapper);
    fireEvent.focus(wrapper);
    expect(screen.queryByRole('tooltip')).toBeNull();

    // Non-touch pointer restores normal hover behavior.
    const mouseMove = new Event('pointermove', { bubbles: true });
    Object.defineProperty(mouseMove, 'pointerType', { value: 'mouse' });
    fireEvent(wrapper, mouseMove);
    fireEvent.mouseEnter(wrapper);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
  });
});
