/**
 * VLM crop-to-explain for raw (non-OCR) pages: drag a rectangle over a bubble
 * → crop in the browser canvas (JPEG q0.9, long edge ≤ 1024 px) →
 * `ai.ocrBubble({ explain: true })` → breakdown panel. "Save block" persists
 * the recognised text as a `vlm` block via `manga.addBlocks`, after which it
 * behaves like a mokuro bubble.
 */
import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import type { MangaBlock, MangaBubbleOcrResult, MangaPage, MangaRect } from '@kotori/core';
import { Button } from '../../../components/m3/Button';
import { CircularProgress } from '../../../components/m3/Progress';
import { useHost } from '../../../host/HostContext';
import { useT } from '../../../i18n';
import { clientToPage, normaliseDragRect } from '../../../lib/manga';
import { useBreakdownStore } from '../../../stores/breakdown';
import { useSettingsStore } from '../../../stores/settings';
import { showSnackbar } from '../../../stores/snackbar';
import { cropPageImage, isUsableSelection } from './crop';

export interface BubbleSelectToolProps {
  readonly volumeId: string;
  readonly page: MangaPage;
  readonly onPageUpdated: (page: MangaPage) => void;
}

type Point = { x: number; y: number };

/** Block payload for `manga.addBlocks` from an OCR result. */
export function blockFromOcr(res: MangaBubbleOcrResult, zIndex: number): Omit<MangaBlock, 'index'> {
  const w = res.rect.right - res.rect.left;
  const h = res.rect.bottom - res.rect.top;
  const lines = res.lines.length > 0 ? res.lines : [res.text];
  const longest = Math.max(1, ...lines.map((l) => Array.from(l).length));
  const fontSize = Math.max(8, Math.round(res.vertical ? Math.min(w / lines.length, h / longest) : Math.min(h / lines.length, w / longest)));
  return {
    rect: res.rect,
    vertical: res.vertical,
    fontSize,
    zIndex,
    lines,
    text: lines.join(''),
    source: 'vlm',
    ...(res.confidence !== undefined ? { confidence: res.confidence } : {}),
  };
}

const pct = (v: number, of: number): string => `${(v / Math.max(1, of)) * 100}%`;

export function BubbleSelectTool({ volumeId, page, onPageUpdated }: BubbleSelectToolProps) {
  const host = useHost();
  const t = useT();
  const targetLanguage = useSettingsStore((s) => s.settings.ai.targetLanguage);
  const pageKey = `${volumeId}:${page.index}`;
  const [boundPageKey, setBoundPageKey] = useState(pageKey);
  const [drag, setDrag] = useState<{ a: Point; b: Point } | null>(null);
  const [selection, setSelection] = useState<MangaRect | undefined>();
  const [status, setStatus] = useState<'idle' | 'running' | 'done' | 'error'>('idle');
  const [result, setResult] = useState<MangaBubbleOcrResult | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const latestPageKey = useRef(pageKey);
  const latestVolumeId = useRef(volumeId);
  const runSeq = useRef(0);
  const saveSeq = useRef(0);
  const savingRef = useRef(false);
  const savedRef = useRef(false);

  // Immediately clear stale selection/result UI if the component is reused across page/volume changes.
  if (boundPageKey !== pageKey) {
    setBoundPageKey(pageKey);
    setDrag(null);
    setSelection(undefined);
    setStatus('idle');
    setResult(undefined);
    setError(undefined);
    setSaving(false);
    setSaved(false);
  }

  // Synchronously abort in-flight OCR and invalidate async transitions at DOM commit on page/volume change or unmount.
  useLayoutEffect(() => {
    latestPageKey.current = pageKey;
    latestVolumeId.current = volumeId;
    return () => {
      runSeq.current += 1;
      saveSeq.current += 1;
      savingRef.current = false;
      savedRef.current = false;
      abort.current?.abort();
      abort.current = null;
    };
  }, [pageKey, volumeId]);

  const toPage = (e: PointerEvent<HTMLDivElement>): Point => clientToPage(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), page.width, page.height);

  const run = async (rect: MangaRect): Promise<void> => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    const seq = ++runSeq.current;
    saveSeq.current += 1;
    savingRef.current = false;
    savedRef.current = false;
    const targetVolumeId = volumeId;
    const targetPageIndex = page.index;
    const targetPageKey = pageKey;
    setStatus('running');
    setResult(undefined);
    setError(undefined);
    setSaving(false);
    setSaved(false);
    try {
      const image = await cropPageImage(page.imageUrl, rect, page);
      if (controller.signal.aborted || runSeq.current !== seq || latestPageKey.current !== targetPageKey) return;
      const res = await host.ai.ocrBubble(
        { volumeId: targetVolumeId, pageIndex: targetPageIndex, rect, image, explain: true, targetLanguage },
        { signal: controller.signal },
      );
      if (controller.signal.aborted || runSeq.current !== seq || latestPageKey.current !== targetPageKey) return;
      setResult(res);
      setStatus('done');
      const source = { kind: 'manga' as const, volumeId: targetVolumeId, pageIndex: targetPageIndex };
      if (res.explanation) useBreakdownStore.getState().show(res.explanation, source, 0);
      else if (res.text.trim()) void useBreakdownStore.getState().open(host, { sentence: res.text, source, focusCharIndex: 0 });
    } catch (e) {
      if (
        controller.signal.aborted ||
        runSeq.current !== seq ||
        latestPageKey.current !== targetPageKey ||
        (e as { code?: string } | null | undefined)?.code === 'cancelled'
      ) {
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
      setStatus('error');
    } finally {
      if (abort.current === controller) abort.current = null;
    }
  };

  const save = async (): Promise<void> => {
    if (!result || savingRef.current || savedRef.current) return;
    if (result.volumeId !== volumeId || result.pageIndex !== page.index) return;
    if (!result.text.trim()) return;
    const mySaveSeq = ++saveSeq.current;
    const targetVolumeId = volumeId;
    const targetPageIndex = page.index;
    const targetPageKey = pageKey;
    const block = blockFromOcr(result, page.blocks.length);
    savingRef.current = true;
    setSaving(true);
    try {
      const updated = await host.manga.addBlocks(targetVolumeId, targetPageIndex, [block]);
      if (latestVolumeId.current === targetVolumeId) onPageUpdated(updated);
      if (saveSeq.current !== mySaveSeq || latestPageKey.current !== targetPageKey) return;
      savedRef.current = true;
      setSaved(true);
      showSnackbar(t('manga.reader.saved'));
    } catch (e) {
      if (saveSeq.current !== mySaveSeq || latestPageKey.current !== targetPageKey) return;
      showSnackbar(t('common.error', { message: e instanceof Error ? e.message : String(e) }), { tone: 'error' });
    } finally {
      if (saveSeq.current === mySaveSeq && latestPageKey.current === targetPageKey) {
        savingRef.current = false;
        setSaving(false);
      }
    }
  };

  const live = drag ? normaliseDragRect(drag.a, drag.b, page.width, page.height) : selection;
  return (
    <div
      className="k-select-tool"
      data-testid={`select-tool-${page.index}`}
      onPointerDown={(e) => {
        if (e.button !== 0 || (e.target as Element).closest('.k-select-tool__result')) return;
        e.stopPropagation();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        const p = toPage(e);
        setDrag({ a: p, b: p });
      }}
      onPointerMove={(e) => drag && setDrag({ a: drag.a, b: toPage(e) })}
      onPointerUp={(e) => {
        if (!drag) return;
        const rect = normaliseDragRect(drag.a, toPage(e), page.width, page.height);
        setDrag(null);
        if (!isUsableSelection(rect)) return;
        setSelection(rect);
        void run(rect);
      }}
      onPointerCancel={() => setDrag(null)}
      onClick={(e) => e.stopPropagation()}
    >
      {!live && <div className="k-select-tool__hint">{t('manga.reader.selectHint')}</div>}
      {live && (
        <div
          className={`k-select-tool__rect${status === 'running' ? ' is-running' : ''}`}
          style={{ left: pct(live.left, page.width), top: pct(live.top, page.height), width: pct(live.right - live.left, page.width), height: pct(live.bottom - live.top, page.height) }}
        />
      )}
      {selection && !drag && status !== 'idle' && (() => {
        const spaceBelow = page.height - selection.bottom;
        const spaceAbove = selection.top;
        const placeAbove = spaceBelow < page.height * 0.3 && spaceAbove > spaceBelow;
        const alignRight = selection.left > page.width * 0.5;
        const bottomOffset = Math.min(page.height - selection.top, page.height * 0.85);
        const topOffset = Math.min(selection.bottom, page.height * 0.7);
        const availHeight = placeAbove ? page.height - bottomOffset : page.height - topOffset;
        const clampedMaxHeight = Math.max(0, Math.min(availHeight, page.height * 0.75));
        const resultStyle = {
          ...(alignRight
            ? { right: pct(Math.max(page.width * 0.02, Math.min(page.width - selection.right, page.width * 0.3)), page.width) }
            : { left: pct(Math.max(page.width * 0.02, Math.min(selection.left, page.width * 0.3)), page.width) }),
          ...(placeAbove
            ? { bottom: pct(bottomOffset, page.height) }
            : { top: pct(topOffset, page.height) }),
          maxHeight: `calc(${pct(clampedMaxHeight, page.height)} - 16px)`,
        };
        return (
          <div
            className="k-select-tool__result"
            data-placement={placeAbove ? 'top' : 'bottom'}
            style={resultStyle}
            onPointerDown={(e) => e.stopPropagation()}
          >
            {status === 'running' && (
              <span className="k-row">
                <CircularProgress size={20} /> {t('manga.reader.ocrRunning')}
              </span>
            )}
            {status === 'error' && <span className="k-error-text">{t('common.error', { message: error ?? '' })}</span>}
            {status === 'done' && result && (
              <>
                <p className="k-select-tool__text" lang="ja">
                  {result.text}
                </p>
                {result.confidence !== undefined && <span className="k-muted k-label-medium">{Math.round(result.confidence * 100)}%</span>}
                <div className="k-row">
                  <Button
                    variant="tonal"
                    {...(saving ? {} : { icon: saved ? ('check' as const) : ('add' as const) })}
                    disabled={saved || saving || !result.text.trim()}
                    aria-busy={saving || undefined}
                    data-testid="select-tool-save-btn"
                    onClick={() => void save()}
                  >
                    {saving ? (
                      <span className="k-row">
                        <CircularProgress size={16} /> {t('manga.reader.savingBlock')}
                      </span>
                    ) : saved ? (
                      t('manga.reader.saved')
                    ) : (
                      t('manga.reader.saveBlock')
                    )}
                  </Button>
                </div>
              </>
            )}
          </div>
        );
      })()}
    </div>
  );
}
