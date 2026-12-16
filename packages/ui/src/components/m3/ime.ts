/**
 * Helpers for guarding keyboard shortcuts (`Escape`, `Enter`) while a CJK /
 * dead-key Input Method Editor (IME) composition session is active.
 *
 * Checks both DOM / React `isComposing` and the legacy `keyCode === 229` /
 * `key === 'Process'` markers so Chromium, Firefox, and Safari/WebKit (which
 * fires `compositionend` just before the committing `keydown` with
 * `keyCode === 229`) are all handled consistently.
 */
import { useCallback, useRef } from 'react';

export interface KeyEventLike {
  readonly key?: string;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly nativeEvent?: {
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  };
}

/** True when a keyboard event belongs to an active IME composition. */
export function isImeComposingEvent(e: KeyEventLike): boolean {
  return Boolean(
    e.isComposing ||
      e.nativeEvent?.isComposing ||
      e.keyCode === 229 ||
      e.nativeEvent?.keyCode === 229 ||
      e.key === 'Process',
  );
}

/**
 * Tracks element-level IME composition state (`compositionstart` /
 * `compositionend` / `blur`) so `onKeyDown` handlers also ignore synthetic or
 * platform events that omit `isComposing` while composing.
 */
export function useImeCompositionGuard(): {
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: () => void;
  readonly resetComposition: () => void;
  readonly isComposing: (e: KeyEventLike) => boolean;
} {
  const composingRef = useRef(false);
  const onCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);
  const onCompositionEnd = useCallback(() => {
    composingRef.current = false;
  }, []);
  const resetComposition = useCallback(() => {
    composingRef.current = false;
  }, []);
  const isComposing = useCallback((e: KeyEventLike) => composingRef.current || isImeComposingEvent(e), []);
  return { onCompositionStart, onCompositionEnd, resetComposition, isComposing };
}

/**
 * Attaches capture-phase `compositionstart` / `compositionend` / `blur`
 * listeners on `window` and returns a predicate for global `keydown` handlers
 * (e.g. Dialog / Sheet / Menu Escape dismissal).
 */
export function createWindowImeTracker(): {
  readonly isComposing: (e: KeyEventLike) => boolean;
  readonly dispose: () => void;
} {
  let composing = false;
  let composingTarget: EventTarget | null = null;
  const onStart = (e: Event): void => {
    composing = true;
    composingTarget = e.target;
  };
  const onEnd = (): void => {
    composing = false;
    composingTarget = null;
  };
  const onBlur = (e: Event): void => {
    if (composing && (composingTarget === null || e.target === composingTarget)) {
      composing = false;
      composingTarget = null;
    }
  };
  window.addEventListener('compositionstart', onStart, true);
  window.addEventListener('compositionend', onEnd, true);
  window.addEventListener('blur', onBlur, true);
  return {
    isComposing: (e: KeyEventLike) => composing || isImeComposingEvent(e),
    dispose: () => {
      window.removeEventListener('compositionstart', onStart, true);
      window.removeEventListener('compositionend', onEnd, true);
      window.removeEventListener('blur', onBlur, true);
    },
  };
}
