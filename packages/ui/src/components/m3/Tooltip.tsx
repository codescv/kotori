/** Plain M3 tooltip: portals to escape overflow clipping and clamps/flips inside the viewport. */
import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const VIEWPORT_MARGIN = 8;
const TRIGGER_GAP = 6;

interface TooltipPos {
  readonly placement: 'top' | 'bottom';
  readonly left: number;
  readonly top?: number;
  readonly bottom?: number;
}

export function Tooltip({ text, children }: { readonly text: string; readonly children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<TooltipPos | null>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);

  const update = useCallback(() => {
    const anchorEl = anchorRef.current;
    const tipEl = tipRef.current;
    if (!anchorEl || !tipEl) return;
    const anchor = anchorEl.getBoundingClientRect();
    const tip = tipEl.getBoundingClientRect();
    const vw = typeof window !== 'undefined' ? window.innerWidth : 0;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 0;
    const tipW = tip.width || tipEl.offsetWidth;
    const tipH = tip.height || tipEl.offsetHeight;
    const availAbove = anchor.top - TRIGGER_GAP - VIEWPORT_MARGIN;
    const availBelow = vh - VIEWPORT_MARGIN - (anchor.bottom + TRIGGER_GAP);
    const placement: 'top' | 'bottom' =
      (tipH > 0 ? tipH <= availAbove : availAbove >= 28) || availAbove >= availBelow ? 'top' : 'bottom';
    const center = anchor.left + anchor.width / 2 - tipW / 2;
    const maxLeft = Math.max(VIEWPORT_MARGIN, vw - VIEWPORT_MARGIN - tipW);
    const left = Math.round(Math.min(Math.max(center, VIEWPORT_MARGIN), maxLeft));
    if (placement === 'top') {
      const bottom = Math.round(vh - (anchor.top - TRIGGER_GAP));
      setPos({ placement, left, bottom });
    } else {
      const top = Math.max(VIEWPORT_MARGIN, Math.round(anchor.bottom + TRIGGER_GAP));
      setPos({ placement, left, top });
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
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
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      {children}
      {bubble && (portalTarget ? createPortal(bubble, portalTarget) : bubble)}
    </span>
  );
}
