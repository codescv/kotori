/**
 * Per-key in-flight (`pending`) and completed (`started`) download lock state.
 * Uses synchronous refs alongside React state so rapid double-clicks (within the
 * same event tick or while `host.downloads.start()` is still pending) never create
 * duplicate download tasks, while failed requests automatically unlock for retry.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface DownloadLocks {
  readonly pending: ReadonlySet<string>;
  readonly started: ReadonlySet<string>;
  isPending(key: string): boolean;
  isStarted(key: string): boolean;
  isLocked(key: string): boolean;
  /**
   * Executes `fn` once for `key` if not already pending or started.
   * Marks `key` pending synchronously before calling `fn`, promotes it to `started`
   * only when `fn` resolves, and always clears `pending` in `finally` so failed
   * attempts unlock the button for retry.
   */
  runOnce(key: string, fn: () => Promise<void>): Promise<boolean>;
}

export function useDownloadLocks(): DownloadLocks {
  const mountedRef = useRef(true);
  const pendingRef = useRef(new Set<string>());
  const startedRef = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [started, setStarted] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runOnce = useCallback(async (key: string, fn: () => Promise<void>): Promise<boolean> => {
    if (pendingRef.current.has(key) || startedRef.current.has(key)) return false;
    pendingRef.current.add(key);
    if (mountedRef.current) setPending(new Set(pendingRef.current));
    try {
      await fn();
      startedRef.current.add(key);
      if (mountedRef.current) setStarted(new Set(startedRef.current));
      return true;
    } finally {
      pendingRef.current.delete(key);
      if (mountedRef.current) setPending(new Set(pendingRef.current));
    }
  }, []);

  return useMemo(
    () => ({
      pending,
      started,
      isPending: (key: string) => pending.has(key),
      isStarted: (key: string) => started.has(key),
      isLocked: (key: string) => pending.has(key) || started.has(key),
      runOnce,
    }),
    [pending, started, runOnce],
  );
}
