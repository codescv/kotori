/** Plain M3 tooltip: portals to escape overflow clipping and clamps/flips inside the viewport. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { createWindowImeTracker } from './ime';

const VIEWPORT_MARGIN = 8;
const TRIGGER_GAP = 6;

interface TooltipPos {
  readonly placement: 'top' | 'bottom';
  readonly left: number;
  readonly top?: number;
  readonly bottom?: number;
}

function getTooltipBounds() {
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
        layoutVh: layoutVh || fsRect.bottom,
      };
    }
  }
  return { left: 0, top: 0, right: vw, bottom: vh, layoutVh };
}

export function Tooltip({ text, children }: { readonly text: string; readonly children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<TooltipPos | null>(null);
  const [, setFsVersion] = useState(0);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const suppressTouchRef = useRef(false);

  const update = useCallback(() => {
    const anchorEl = anchorRef.current;
    const tipEl = tipRef.current;
    if (!anchorEl || !tipEl) return;
    const anchor = anchorEl.getBoundingClientRect();
    const tip = tipEl.getBoundingClientRect();
    const bounds = getTooltipBounds();
    const tipW = tip.width || tipEl.offsetWidth;
    const tipH = tip.height || tipEl.offsetHeight;
    const availAbove = anchor.top - TRIGGER_GAP - (bounds.top + VIEWPORT_MARGIN);
    const availBelow = bounds.bottom - VIEWPORT_MARGIN - (anchor.bottom + TRIGGER_GAP);
    const placement: 'top' | 'bottom' =
      (tipH > 0 ? tipH <= availAbove : availAbove >= 28) || availAbove >= availBelow ? 'top' : 'bottom';
    const center = anchor.left + anchor.width / 2 - tipW / 2;
    const minLeft = bounds.left + VIEWPORT_MARGIN;
    const maxLeft = Math.max(minLeft, bounds.right - VIEWPORT_MARGIN - tipW);
    const left = Math.round(Math.min(Math.max(center, minLeft), maxLeft));
    if (placement === 'top') {
      const bottomEdge = Math.min(bounds.bottom - VIEWPORT_MARGIN, anchor.top - TRIGGER_GAP);
      const bottom = Math.round(bounds.layoutVh - bottomEdge);
      setPos({ placement, left, bottom });
    } else {
      const top = Math.max(Math.round(bounds.top + VIEWPORT_MARGIN), Math.round(anchor.bottom + TRIGGER_GAP));
      setPos({ placement, left, top });
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const ime = createWindowImeTracker();
    const onKey = (e: KeyboardEvent) => {
      if (ime.isComposing(e)) return;
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      ime.dispose();
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    update();
    const onFullscreenChange = () => {
      setFsVersion((v) => v + 1);
      update();
    };
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
    };
  }, [open, update, text]);

  const portalTarget =
    open && typeof document !== 'undefined'
      ? (document.fullscreenElement as HTMLElement | null) || document.body
      : null;

  const style: CSSProperties | undefined = pos
    ? {
        left: `${pos.left}px`,
        ...(pos.placement === 'top' ? { bottom: `${pos.bottom ?? 0}px` } : { top: `${pos.top ?? 0}px` }),
      }
    : undefined;

  const bubble = open ? (
    <span
      ref={tipRef}
      className="k-tooltip__bubble"
      role="tooltip"
      data-placement={pos?.placement ?? 'top'}
      style={style}
    >
      {text}
    </span>
  ) : null;

  return (
    <span
      ref={anchorRef}
      className="k-tooltip"
      data-tooltip={text}
      onTouchStart={() => {
        suppressTouchRef.current = true;
        setOpen(false);
      }}
      onPointerDown={(e) => {
        if (e.pointerType === 'touch') {
          suppressTouchRef.current = true;
          setOpen(false);
        } else if (e.pointerType) {
          suppressTouchRef.current = false;
        }
      }}
      onPointerMove={(e) => {
        if (e.pointerType === 'mouse' || e.pointerType === 'pen') {
          suppressTouchRef.current = false;
        }
      }}
      onMouseEnter={() => {
        if (!suppressTouchRef.current) setOpen(true);
      }}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => {
        if (!suppressTouchRef.current) setOpen(true);
      }}
      onBlur={() => setOpen(false)}
    >
      {children}
      {bubble && (portalTarget ? createPortal(bubble, portalTarget) : bubble)}
    </span>
  );
}
