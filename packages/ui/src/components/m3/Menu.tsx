/** M3 menu anchored to a trigger; portals to avoid overflow clipping, flips/clamps within viewport, closes on outside click / Esc / selection. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { registerBackInterceptor } from '../../app/routes';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';
import { createWindowImeTracker } from './ime';

export interface MenuItem {
  readonly key: string;
  readonly label: ReactNode;
  readonly icon?: IconName;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly selected?: boolean;
  readonly testId?: string | undefined;
}

export interface MenuHeading {
  readonly key: string;
  readonly heading: ReactNode;
}

export type MenuPlacement = 'auto' | 'top' | 'bottom';

export interface MenuProps {
  readonly trigger: (props: { open: boolean; toggle: () => void }) => ReactNode;
  readonly items: readonly (MenuItem | MenuHeading)[];
  readonly align?: 'start' | 'end';
  readonly placement?: MenuPlacement;
  readonly className?: string | undefined;
  readonly header?: ReactNode;
  readonly children?: ReactNode;
}

interface ViewportBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
  readonly layoutVh: number;
}

interface MenuPosition {
  readonly placement: 'top' | 'bottom';
  readonly left: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly maxHeight: number;
}

const VIEWPORT_MARGIN = 8;
const TRIGGER_GAP = 4;
const MAX_VIEWPORT_HEIGHT_RATIO = 0.6;

function getPortalTarget(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return (document.fullscreenElement as HTMLElement | null) || document.body;
}

function getViewportBounds(): ViewportBounds {
  const winW = typeof window !== 'undefined' ? window.innerWidth : 0;
  const winH = typeof window !== 'undefined' ? window.innerHeight : 0;
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  const vw = docEl && docEl.clientWidth > 0 ? Math.min(winW, docEl.clientWidth) : winW;
  const vh = docEl && docEl.clientHeight > 0 ? Math.min(winH, docEl.clientHeight) : winH;
  const layoutVh = docEl && docEl.clientHeight > 0 ? docEl.clientHeight : winH;

  if (typeof document !== 'undefined' && document.fullscreenElement) {
    const fsRect = document.fullscreenElement.getBoundingClientRect();
    if (fsRect.width > 0 && fsRect.height > 0) {
      return {
        left: fsRect.left,
        top: fsRect.top,
        right: fsRect.right,
        bottom: fsRect.bottom,
        width: fsRect.width,
        height: fsRect.height,
        layoutVh: layoutVh || fsRect.bottom,
      };
    }
  }

  return { left: 0, top: 0, right: vw, bottom: vh, width: vw, height: vh, layoutVh };
}

function computeMenuPosition(
  anchor: DOMRect,
  menuRect: DOMRect,
  menuEl: HTMLElement,
  bounds: ViewportBounds,
  align: 'start' | 'end',
  placement: MenuPlacement,
): MenuPosition {
  const availBelow = Math.max(0, bounds.bottom - VIEWPORT_MARGIN - (anchor.bottom + TRIGGER_GAP));
  const availAbove = Math.max(0, anchor.top - TRIGGER_GAP - (bounds.top + VIEWPORT_MARGIN));
  const naturalHeight = Math.max(menuEl.scrollHeight, menuRect.height);
  const menuWidth = menuRect.width || menuEl.offsetWidth;

  let resolved: 'top' | 'bottom';
  if (placement === 'top') {
    resolved = 'top';
  } else if (placement === 'bottom') {
    resolved = 'bottom';
  } else if (naturalHeight > 0) {
    resolved = naturalHeight <= availBelow || availBelow >= availAbove ? 'bottom' : 'top';
  } else {
    resolved = availBelow >= availAbove ? 'bottom' : 'top';
  }

  const viewportMaxHeight = Math.max(0, Math.floor(bounds.height * MAX_VIEWPORT_HEIGHT_RATIO));
  const chosenAvail = resolved === 'top' ? availAbove : availBelow;
  const maxHeight = Math.max(
    0,
    Math.floor(viewportMaxHeight > 0 ? Math.min(viewportMaxHeight, chosenAvail) : chosenAvail),
  );

  const desiredLeft = align === 'end' ? anchor.right - menuWidth : anchor.left;
  const minLeft = bounds.left + VIEWPORT_MARGIN;
  const maxLeft = Math.max(minLeft, bounds.right - VIEWPORT_MARGIN - menuWidth);
  const left = Math.round(Math.min(Math.max(desiredLeft, minLeft), maxLeft));

  if (resolved === 'top') {
    const bottomEdge = Math.min(bounds.bottom - VIEWPORT_MARGIN, anchor.top - TRIGGER_GAP);
    const bottom = Math.round(bounds.layoutVh - bottomEdge);
    return { placement: 'top', left, bottom, maxHeight };
  }

  const top = Math.max(Math.round(bounds.top + VIEWPORT_MARGIN), Math.round(anchor.bottom + TRIGGER_GAP));
  return { placement: 'bottom', left, top, maxHeight };
}

function samePosition(a: MenuPosition | null, b: MenuPosition): boolean {
  return (
    a !== null &&
    a.placement === b.placement &&
    a.left === b.left &&
    a.top === b.top &&
    a.bottom === b.bottom &&
    a.maxHeight === b.maxHeight
  );
}

export function Menu({ trigger, items, align = 'end', placement = 'auto', className, header, children }: MenuProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<MenuPosition | null>(null);
  const [, setFsVersion] = useState(0);
  const anchorRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const updatePosition = useCallback(() => {
    const anchorEl = anchorRef.current;
    const menuEl = menuRef.current;
    if (!anchorEl || !menuEl) return;
    const next = computeMenuPosition(
      anchorEl.getBoundingClientRect(),
      menuEl.getBoundingClientRect(),
      menuEl,
      getViewportBounds(),
      align,
      placement,
    );
    setPos((prev) => (samePosition(prev, next) ? prev : next));
  }, [align, placement]);

  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    return registerBackInterceptor(() => {
      setOpen(false);
      return true;
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (anchorRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const ime = createWindowImeTracker();
    const onKey = (e: KeyboardEvent) => {
      if (ime.isComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      ime.dispose();
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();

    const onScroll = (e: Event) => {
      const target = e.target;
      if (target instanceof Node && (target === menuRef.current || menuRef.current?.contains(target))) return;
      const anchorEl = anchorRef.current;
      if (!anchorEl) return;
      const rect = anchorEl.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        const bounds = getViewportBounds();
        if (
          rect.bottom <= bounds.top ||
          rect.top >= bounds.bottom ||
          rect.right <= bounds.left ||
          rect.left >= bounds.right
        ) {
          setOpen(false);
          return;
        }
        if (target instanceof Element && target.contains(anchorEl)) {
          const containerRect = target.getBoundingClientRect();
          if (
            (containerRect.width > 0 || containerRect.height > 0) &&
            (rect.bottom <= containerRect.top ||
              rect.top >= containerRect.bottom ||
              rect.right <= containerRect.left ||
              rect.left >= containerRect.right)
          ) {
            setOpen(false);
            return;
          }
        }
      }
      updatePosition();
    };

    const onFullscreenChange = () => {
      setFsVersion((v) => v + 1);
      updatePosition();
    };

    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', onScroll, true);
    document.addEventListener('fullscreenchange', onFullscreenChange);

    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(updatePosition);
      if (menuRef.current) ro.observe(menuRef.current);
      if (anchorRef.current) ro.observe(anchorRef.current);
    }

    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      ro?.disconnect();
    };
  }, [open, updatePosition, items.length]);

  const menuStyle: CSSProperties | undefined = pos
    ? {
        left: `${pos.left}px`,
        ...(pos.placement === 'top'
          ? { bottom: `${pos.bottom ?? 0}px` }
          : { top: `${pos.top ?? 0}px` }),
        ...(pos.maxHeight > 0 ? { maxHeight: `${pos.maxHeight}px` } : {}),
      }
    : undefined;

  const menuSurface = open ? (
    <div
      ref={menuRef}
      className={cx('k-menu', `k-menu--${align}`)}
      role="menu"
      data-placement={pos?.placement ?? (placement === 'top' ? 'top' : 'bottom')}
      style={menuStyle}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {header && <div className="k-menu__header">{header}</div>}
      {items.map((it) =>
        'heading' in it ? (
          <div key={it.key} className="k-menu__heading" role="presentation">
            {it.heading}
          </div>
        ) : (
          <button
            key={it.key}
            type="button"
            role="menuitem"
            data-testid={it.testId}
            className={cx('k-menu__item', it.selected && 'is-selected')}
            disabled={it.disabled}
            aria-busy={it.busy || undefined}
            onClick={() => {
              if (it.disabled) return;
              setOpen(false);
              it.onSelect();
            }}
          >
            {it.icon ? <Icon name={it.icon} size={20} /> : it.selected ? <Icon name="check" size={20} /> : <span className="k-menu__spacer" />}
            <span className="k-menu__label" title={typeof it.label === 'string' ? it.label : undefined}>
              {it.label}
            </span>
          </button>
        ),
      )}
      {children}
    </div>
  ) : null;

  const portalTarget = open ? getPortalTarget() : null;

  return (
    <div className={cx('k-menu-anchor', className)} ref={anchorRef} data-open={open ? 'true' : undefined}>
      {trigger({ open, toggle: () => setOpen((o) => !o) })}
      {menuSurface && (portalTarget ? createPortal(menuSurface, portalTarget) : menuSurface)}
    </div>
  );
}
