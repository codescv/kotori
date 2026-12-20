/**
 * Manga reader: single (RTL/LTR), spread (RTL/LTR) and webtoon modes.
 *
 * - Navigation is anchored on a page index, so changing the mode or the cover
 *   offset keeps the reader on the same page. In RTL modes ArrowLeft / the
 *   left edge advance (Japanese reading direction); LTR mirrors it.
 * - `.mokuro` blocks are clickable (`BlockOverlay`); raw pages get the VLM
 *   `BubbleSelectTool`; ✨ 陪读本页 opens `PageGuideSheet`.
 * - The AI breakdown docks as a SideSheet on expanded windows and a modal
 *   BottomSheet on phones (`AdaptiveSheet` + `BreakdownPanel`).
 * - Progress is saved (fire-and-forget, debounced) and neighbouring pages are
 *   preloaded (±`settings.manga.preloadPages`).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { MangaGuideBubble, MangaPage, MangaPageGuideResult, MangaReadingMode, MangaVolume } from '@kotori/core';
import { BreakdownPanel } from '../../../components/breakdown/AiBreakdownPanel';
import { Button } from '../../../components/m3/Button';
import { Chip } from '../../../components/m3/Chip';
import { CircularProgress } from '../../../components/m3/Progress';
import { cx } from '../../../components/m3/cx';
import { IconButton } from '../../../components/m3/IconButton';
import { isImeComposingEvent } from '../../../components/m3/ime';
import { Menu } from '../../../components/m3/Menu';
import { AdaptiveSheet } from '../../../components/m3/Sheet';
import { Icon, type IconName } from '../../../components/m3/Icon';
import { useIsExpanded, useIsMobilePortrait } from '../../../hooks/useMediaQuery';
import { useHost } from '../../../host/HostContext';
import { useT } from '../../../i18n';
import { buildSpreads, findNextSeriesVolume, formatMangaVolumeTitle, spreadIndexForPage } from '../../../lib/manga';
import { useBackInterceptor, useRouteStore } from '../../../app/routes';
import { useBreakdownStore } from '../../../stores/breakdown';
import { useSettingsStore } from '../../../stores/settings';
import { showSnackbar } from '../../../stores/snackbar';
import { BlockOverlay, blockContext } from './BlockOverlay';
import { BubbleSelectTool } from './BubbleSelectTool';
import { GuideMarkers, PageGuideSheet } from './PageGuideSheet';
import { ZoomPan } from './PageCanvas';
import { computeSpreadLayout, SpreadLayout } from './SpreadLayout';
import { useElementSize } from './useElementSize';
import { CacheExplainButton } from '../../ai-cache/CacheExplainButton';
import { AiCacheProgressPill } from '../../ai-cache/AiCacheGlobalBar';
import { Webtoon } from './Webtoon';
import '../manga.css';

export interface ReaderProps {
  readonly volumeId: string;
  readonly onExit: () => void;
  readonly onOpenVolume?: ((volumeId: string) => void) | undefined;
}

const MODES: readonly { readonly mode: MangaReadingMode; readonly icon: IconName }[] = [
  { mode: 'spread-rtl', icon: 'spread' },
  { mode: 'spread-ltr', icon: 'spread' },
  { mode: 'single-rtl', icon: 'single' },
  { mode: 'single-ltr', icon: 'single' },
  { mode: 'webtoon', icon: 'webtoon' },
];

export const isRtl = (mode: MangaReadingMode): boolean => mode === 'spread-rtl' || mode === 'single-rtl';

const scrubPercent = (value: number, max: number): string =>
  `${max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0}%`;

const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

export function Reader({ volumeId, onExit, onOpenVolume }: ReaderProps) {
  const host = useHost();
  const t = useT();
  const mangaSettings = useSettingsStore((s) => s.settings.manga);
  const updateSettings = useSettingsStore((s) => s.update);
  const [volume, setVolume] = useState<MangaVolume | undefined>();
  const [allVolumes, setAllVolumes] = useState<readonly MangaVolume[]>([]);
  const [pages, setPages] = useState<MangaPage[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [anchor, setAnchor] = useState(0);
  const outlines = mangaSettings.showBlockOutlines;
  const [selectTool, setSelectTool] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [tocOpen, setTocOpen] = useState(false);
  const [tocFilter, setTocFilter] = useState<'all' | 'dialogue'>('all');
  const [guides, setGuides] = useState<ReadonlyMap<number, MangaPageGuideResult>>(new Map());
  const [scrubPreviewSpreadIdx, setScrubPreviewSpreadIdx] = useState<number | undefined>(undefined);
  const [jumpBackPage, setJumpBackPage] = useState<number | undefined>(undefined);
  const jumpBackTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const stageRef = useRef<HTMLDivElement>(null);
  const stage = useElementSize(stageRef);
  const isMobilePortrait = useIsMobilePortrait();
  const isExpanded = useIsExpanded();

  const breakdownOpen = useBreakdownStore((s) => s.isOpen);
  const breakdownRequest = useBreakdownStore((s) => s.request);
  const closeBreakdown = useBreakdownStore((s) => s.close);
  const immersive = useRouteStore((s) => s.readerImmersive);
  const toggleImmersive = useRouteStore((s) => s.toggleReaderImmersive);

  useBackInterceptor(() => {
    if (useBreakdownStore.getState().isOpen) {
      closeBreakdown();
      return true;
    }
    if (tocOpen) {
      setTocOpen(false);
      return true;
    }
    if (guideOpen) {
      setGuideOpen(false);
      return true;
    }
    if (selectTool) {
      setSelectTool(false);
      return true;
    }
    return false;
  });

  // ---- load -----------------------------------------------------------------
  useEffect(() => {
    let alive = true;
    Promise.all([
      host.manga.getVolume(volumeId),
      host.manga.getPages(volumeId),
      host.manga.listVolumes().catch(() => [] as readonly MangaVolume[]),
    ])
      .then(([v, ps, list]) => {
        if (!alive) return;
        setVolume(v);
        setPages([...ps]);
        setAllVolumes(list);
        setAnchor(Math.min(Math.max(0, v.progress?.pageIndex ?? 0), Math.max(0, ps.length - 1)));
      })
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [host, volumeId]);

  // Close the breakdown and reset immersive mode when leaving the reader.
  useEffect(
    () => () => {
      useBreakdownStore.getState().close();
      useRouteStore.getState().setReaderImmersive(false);
    },
    [],
  );

  const isPortraitStage = stage.width > 0 && stage.height > 0 && stage.width < stage.height;
  const isMobileDefault = isPortraitStage || isMobilePortrait || host.info.platform === 'android' || host.info.platform === 'ios';
  const rawMode: MangaReadingMode = volume?.readingMode ?? mangaSettings.defaultReadingMode;
  const mode: MangaReadingMode =
    volume?.readingMode === undefined && isMobileDefault
      ? rawMode === 'spread-rtl'
        ? 'single-rtl'
        : rawMode === 'spread-ltr'
          ? 'single-ltr'
          : rawMode
      : rawMode;
  const effectiveFit = isMobileDefault && !mode.startsWith('spread') && mangaSettings.fit === 'contain' ? 'width' : mangaSettings.fit;
  const coverIsSingle = volume?.coverIsSingle ?? true;
  const rtl = isRtl(mode);
  const spreads = useMemo(() => (pages ? buildSpreads(pages, { mode, coverIsSingle }) : []), [pages, mode, coverIsSingle]);
  const spreadIdx = spreadIndexForPage(spreads, anchor);
  const spread = spreads[spreadIdx];
  const pageAt = useCallback((i: number) => pages?.[i], [pages]);
  const leftNeighborSpread = rtl ? spreads[spreadIdx + 1] : spreads[spreadIdx - 1];
  const rightNeighborSpread = rtl ? spreads[spreadIdx - 1] : spreads[spreadIdx + 1];
  const leftPeekPage = useMemo(() => {
    if (!leftNeighborSpread || leftNeighborSpread.pageIndexes.length === 0) return undefined;
    const idx = rtl ? leftNeighborSpread.pageIndexes[0]! : leftNeighborSpread.pageIndexes[leftNeighborSpread.pageIndexes.length - 1]!;
    return pageAt(idx);
  }, [leftNeighborSpread, rtl, pageAt]);
  const rightPeekPage = useMemo(() => {
    if (!rightNeighborSpread || rightNeighborSpread.pageIndexes.length === 0) return undefined;
    const idx = rtl ? rightNeighborSpread.pageIndexes[rightNeighborSpread.pageIndexes.length - 1]! : rightNeighborSpread.pageIndexes[0]!;
    return pageAt(idx);
  }, [rightNeighborSpread, rtl, pageAt]);
  const spreadPages = useMemo(() => (spread ? spread.pageIndexes.map((i) => pages?.[i]).filter((p): p is MangaPage => p !== undefined) : []), [spread, pages]);
  const spreadBox = useMemo(
    () => (spread ? computeSpreadLayout(spread, pageAt, mode, stage, effectiveFit) : undefined),
    [spread, pageAt, mode, stage, effectiveFit],
  );

  // ---- navigation -------------------------------------------------------------
  const go = useCallback(
    (delta: number) => {
      const next = spreads[Math.min(spreads.length - 1, Math.max(0, spreadIdx + delta))];
      if (next?.pageIndexes[0] !== undefined) setAnchor(next.pageIndexes[0]);
    },
    [spreads, spreadIdx],
  );
  const goNext = useCallback(() => go(1), [go]);
  const goPrev = useCallback(() => go(-1), [go]);
  const handleEdgeTap = useCallback(
    (side: 'left' | 'right') => {
      if (side === 'left') {
        if (rtl) goNext();
        else goPrev();
      } else if (rtl) {
        goPrev();
      } else {
        goNext();
      }
    },
    [rtl, goNext, goPrev],
  );
  const handleStageBlankOrEdgeTap = useCallback(
    (side?: 'left' | 'right') => {
      if (useBreakdownStore.getState().isOpen && !isExpanded) {
        closeBreakdown();
        return;
      }
      if (side) handleEdgeTap(side);
      else toggleImmersive();
    },
    [isExpanded, closeBreakdown, handleEdgeTap, toggleImmersive],
  );
  useEffect(() => {
    if (
      breakdownOpen &&
      breakdownRequest?.source.kind === 'manga' &&
      breakdownRequest.source.volumeId === volumeId &&
      breakdownRequest.source.pageIndex !== undefined &&
      spread &&
      !spread.pageIndexes.includes(breakdownRequest.source.pageIndex)
    ) {
      closeBreakdown();
    }
  }, [anchor, spread, breakdownOpen, breakdownRequest, volumeId, closeBreakdown]);
  const onPageNaturalSize = useCallback((pageIndex: number, width: number, height: number) => {
    setPages((ps) => ps?.map((p) => (p.index === pageIndex && (p.width <= 0 || p.height <= 0) ? { ...p, width, height } : p)));
  }, []);

  // The listener is registered once and always calls the latest handler (kept
  // in a ref updated during render), so a key press right after a re-render
  // never sees stale spreads while passive effects are still pending.
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandler.current = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || isImeComposingEvent(e) || isTyping(e.target) || e.altKey || e.ctrlKey || e.metaKey) return;
    if (mode === 'webtoon') return;
    let handled = true;
    switch (e.key) {
      case 'ArrowLeft':
        if (rtl) goNext();
        else goPrev();
        break;
      case 'ArrowRight':
        if (rtl) goPrev();
        else goNext();
        break;
      case 'PageDown':
      case ' ':
        goNext();
        break;
      case 'PageUp':
        goPrev();
        break;
      case 'Home':
        setAnchor(0);
        break;
      case 'End':
        setAnchor(Math.max(0, (pages?.length ?? 1) - 1));
        break;
      case 'Escape':
        if (useBreakdownStore.getState().isOpen) useBreakdownStore.getState().close();
        else if (tocOpen) setTocOpen(false);
        else if (selectTool) setSelectTool(false);
        else if (immersive) useRouteStore.getState().setReaderImmersive(false);
        else handled = false;
        break;
      case 'f':
      case 'F':
        toggleImmersive();
        break;
      default:
        handled = false;
    }
    if (handled) e.preventDefault();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => keyHandler.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ---- progress (debounced, fire-and-forget) -------------------------------------
  const loaded = pages !== undefined;
  const lastSaved = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!loaded) return;
    if (lastSaved.current === undefined) {
      // First render after load: the restored position is already persisted.
      lastSaved.current = anchor;
      return;
    }
    if (lastSaved.current === anchor) return;
    const timer = setTimeout(() => {
      lastSaved.current = anchor;
      void host.manga.saveProgress(volumeId, { pageIndex: anchor, updatedAt: Date.now() }).catch(() => {});
    }, 400);
    return () => clearTimeout(timer);
  }, [host, volumeId, anchor, loaded]);

  // ---- preload neighbours -----------------------------------------------------------
  useEffect(() => {
    if (!pages || mode === 'webtoon' || typeof Image === 'undefined') return;
    const n = Math.max(0, mangaSettings.preloadPages);
    for (let d = -n; d <= n; d++) {
      const s = spreads[spreadIdx + d];
      if (!s || d === 0) continue;
      for (const i of s.pageIndexes) {
        const url = pages[i]?.imageUrl;
        if (url) new Image().src = url;
      }
    }
  }, [pages, spreads, spreadIdx, mode, mangaSettings.preloadPages]);

  // ---- volume settings ----------------------------------------------------------------
  const setMode = async (m: MangaReadingMode): Promise<void> => {
    try {
      setVolume(await host.manga.setReadingMode(volumeId, m));
    } catch (e) {
      showSnackbar(t('common.error', { message: e instanceof Error ? e.message : String(e) }), { tone: 'error' });
    }
  };
  const toggleCover = async (): Promise<void> => {
    try {
      setVolume(await host.manga.setCoverIsSingle(volumeId, !coverIsSingle));
    } catch (e) {
      showSnackbar(t('common.error', { message: e instanceof Error ? e.message : String(e) }), { tone: 'error' });
    }
  };
  const activeVolumeIdRef = useRef(volumeId);
  activeVolumeIdRef.current = volumeId;
  const onPageUpdated = useCallback(
    (p: MangaPage) => {
      if (activeVolumeIdRef.current !== volumeId) return;
      setPages((ps) => ps?.map((x) => (x.index === p.index ? (p.blocks.length >= x.blocks.length ? p : x) : x)));
    },
    [volumeId],
  );

  const sceneHint = volume ? (volume.seriesTitle ?? volume.title) : undefined;
  const cacheTarget = useMemo(() => ({ kind: 'manga' as const, volumeId, title: volume ? formatMangaVolumeTitle(volume) : undefined }), [volumeId, volume]);

  const jumpToPage = useCallback(
    (targetPage: number) => {
      if (Math.abs(targetPage - anchor) >= 3) {
        setJumpBackPage(anchor);
        if (jumpBackTimerRef.current !== undefined) clearTimeout(jumpBackTimerRef.current);
        jumpBackTimerRef.current = setTimeout(() => setJumpBackPage(undefined), 8000);
      }
      setAnchor(targetPage);
    },
    [anchor],
  );
  useEffect(
    () => () => {
      if (jumpBackTimerRef.current !== undefined) clearTimeout(jumpBackTimerRef.current);
    },
    [],
  );

  // Compute vertical auto-avoidance when a lower-half bubble is opened on mobile (`BottomSheet`).
  const avoidOffsetY = useMemo(() => {
    if (!breakdownOpen || !isMobileDefault || breakdownRequest?.source.kind !== 'manga') return 0;
    const src = breakdownRequest.source;
    if (src.volumeId !== volumeId) return 0;
    const page = spreadPages.find((p) => p.index === src.pageIndex);
    if (!page) return 0;
    const block = src.blockIndex !== undefined ? page.blocks.find((b) => b.index === src.blockIndex) : undefined;
    if (!block) return 0;
    const ph = page.height > 0 ? page.height : 1200;
    const centerRatio = (block.rect.top + block.rect.bottom) / (2 * ph);
    if (centerRatio <= 0.45) return 0;
    const sh = stage.height > 0 ? stage.height : 640;
    return -Math.round(sh * 0.28);
  }, [breakdownOpen, isMobileDefault, breakdownRequest, volumeId, spreadPages, stage.height]);

  const nextVolume = useMemo(() => findNextSeriesVolume(allVolumes, volumeId), [allVolumes, volumeId]);
  const isLastSpread = spreads.length > 0 && spreadIdx >= spreads.length - 1;

  const pickGuideBubble = useCallback(
    (page: MangaPage, b: MangaGuideBubble) => {
      const block = b.blockIndex !== undefined ? page.blocks.find((x) => x.index === b.blockIndex) : undefined;
      // Context = the neighbouring guide bubbles on that page (the VLM's reading order),
      // falling back to the geometric OCR neighbours when no guide result is known.
      const ordered = [...(guides.get(page.index)?.bubbles ?? [])].sort((x, y) => x.order - y.order);
      const gi = ordered.findIndex((x) => x.order === b.order);
      const context =
        gi >= 0
          ? {
              contextBefore: ordered.slice(Math.max(0, gi - 3), gi).map((x) => (x.speaker ? `[${x.speaker}] ${x.text}` : x.text)),
              contextAfter: ordered.slice(gi + 1, gi + 3).map((x) => (x.speaker ? `[${x.speaker}] ${x.text}` : x.text)),
            }
          : block
            ? blockContext(page, block.index)
            : {};
      void useBreakdownStore.getState().open(host, {
        sentence: block ? block.text : b.text,
        source: block ? { kind: 'manga', volumeId, pageIndex: page.index, blockIndex: block.index } : { kind: 'manga', volumeId, pageIndex: page.index },
        focusCharIndex: 0,
        ...context,
        sceneHint,
        speaker: b.speaker,
        ...(block
          ? {
              bubblePreview: {
                imageUrl: page.imageUrl,
                pageWidth: page.width > 0 ? page.width : 800,
                pageHeight: page.height > 0 ? page.height : 1200,
                rect: block.rect,
              },
            }
          : {}),
      });
    },
    [host, volumeId, sceneHint, guides],
  );

  const renderOverlay = (page: MangaPage) => (
    <>
      <BlockOverlay key={`blocks:${volumeId}:${page.index}`} volumeId={volumeId} page={page} showOutlines={outlines} sceneHint={sceneHint} />
      {guideOpen && guides.get(page.index) && <GuideMarkers result={guides.get(page.index)!} page={page} onPick={pickGuideBubble} />}
      {selectTool && <BubbleSelectTool key={`select:${volumeId}:${page.index}`} volumeId={volumeId} page={page} onPageUpdated={onPageUpdated} />}
    </>
  );

  // ---- render -------------------------------------------------------------------------
  const total = pages?.length ?? volume?.pageCount ?? 0;
  const pageLabel = spread ? spread.pageIndexes.map((i) => i + 1).join('–') : String(anchor + 1);
  const rawPage = spreadPages.some((p) => p.blocks.length === 0);
  const dialoguePages = useMemo(() => (pages ?? []).filter((p) => p.blocks.length > 0), [pages]);
  const tocPages = tocFilter === 'dialogue' ? dialoguePages : (pages ?? []);
  const progressPct = total > 0 ? Math.round(((anchor + 1) / total) * 100) : 0;

  const renderTocToggle = () => (
    <button
      type="button"
      className={cx('k-reader__page k-reader__page-indicator k-label-large', tocOpen && 'is-active')}
      aria-pressed={tocOpen}
      disabled={total <= 0}
      data-testid="toc-toggle"
      onClick={() => {
        if (!tocOpen) {
          closeBreakdown();
          setGuideOpen(false);
        }
        setTocOpen((v) => !v);
      }}
    >
      <span data-testid="page-indicator">{t('manga.reader.page', { current: pageLabel, total })}</span>
      <span aria-hidden="true"> ▾</span>
    </button>
  );

  const renderLearningTools = () => (
    <>
      <CacheExplainButton target={cacheTarget} variant="icon" data-testid="manga-cache-explain-btn" />
      <IconButton
        icon={outlines ? 'visibility' : 'visibilityOff'}
        label={t('manga.reader.outlines')}
        selected={outlines}
        data-testid="outlines-toggle"
        onClick={() => void updateSettings(host, { manga: { showBlockOutlines: !outlines } })}
      />
      <IconButton
        icon="crop"
        label={t('manga.reader.select')}
        selected={selectTool}
        variant={rawPage && !selectTool ? 'tonal' : 'standard'}
        onClick={() => setSelectTool((s) => !s)}
        data-testid="select-toggle"
      />
      <IconButton
        icon="sparkle"
        label={t('manga.reader.guide')}
        selected={guideOpen}
        onClick={() => {
          if (!guideOpen) {
            closeBreakdown();
            setTocOpen(false);
          }
          setGuideOpen((g) => !g);
        }}
        data-testid="guide-toggle"
      />
    </>
  );

  const renderScrubber = () => {
    if (!pages || spreads.length <= 1) return null;
    return (
      <div
        className="k-reader__scrubber-wrap"
        onPointerLeave={() => setScrubPreviewSpreadIdx(undefined)}
      >
        {scrubPreviewSpreadIdx !== undefined && spreads[scrubPreviewSpreadIdx] && (() => {
          const previewPageIdx = spreads[scrubPreviewSpreadIdx]!.pageIndexes[0] ?? 0;
          const previewPage = pages[previewPageIdx];
          if (!previewPage) return null;
          return (
            <div className="k-reader__scrubber-preview" data-testid="scrubber-preview">
              <img className="k-reader__scrubber-thumb" src={previewPage.imageUrl} alt="" />
              <div className="k-reader__scrubber-meta">
                <strong>{t('manga.reader.pageNumber', { page: previewPageIdx + 1 })}</strong>
                {previewPage.blocks[0]?.text && (
                  <span lang="ja">{previewPage.blocks[0].text}</span>
                )}
              </div>
            </div>
          );
        })()}
        <div className="k-reader__scrubber-row" data-direction={rtl ? 'rtl' : 'ltr'}>
          <span className="k-reader__scrubber-bound" data-bound={rtl ? 'end' : 'start'} aria-hidden="true">
            {rtl ? total : 1}
          </span>
          <input
            className={cx('k-reader__scrubber', rtl && 'is-rtl')}
            type="range"
            min={0}
            max={spreads.length - 1}
            value={spreadIdx}
            aria-label={t('manga.reader.page', { current: pageLabel, total })}
            style={{ '--k-scrub-pct': scrubPercent(spreadIdx, spreads.length - 1) } as CSSProperties}
            onPointerMove={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              if (rect.width <= 0) return;
              const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
              const norm = rtl ? 1 - ratio : ratio;
              const idx = Math.round(norm * (spreads.length - 1));
              setScrubPreviewSpreadIdx(idx);
            }}
            onChange={(e) => {
              const idx = Number(e.currentTarget.value);
              setScrubPreviewSpreadIdx(idx);
              const s = spreads[idx];
              if (s?.pageIndexes[0] !== undefined) jumpToPage(s.pageIndexes[0]);
            }}
          />
          <span className="k-reader__scrubber-bound" data-bound={rtl ? 'start' : 'end'} aria-hidden="true">
            {rtl ? 1 : total}
          </span>
        </div>
      </div>
    );
  };

  return (
    <div
      className={cx(
        'k-reader',
        `k-reader--bg-${mangaSettings.background}`,
        isMobilePortrait && 'k-reader--mobile-portrait',
        immersive && 'is-immersive',
      )}
      data-testid="manga-reader"
      data-mode={mode}
      data-immersive={immersive ? 'true' : 'false'}
    >
      <header className="k-reader__bar" aria-hidden={immersive}>
        <IconButton icon="back" label={t('common.back')} onClick={onExit} />
        <h1 className="k-reader__title k-title-medium" lang="ja" title={volume?.title}>
          {volume ? formatMangaVolumeTitle(volume, t) : t('common.loading')}
        </h1>
        {!isMobilePortrait && renderTocToggle()}
        <span className="k-spacer" />
        <Menu
          trigger={({ toggle }) => <IconButton icon={MODES.find((m) => m.mode === mode)?.icon ?? 'spread'} label={t('manga.reader.mode')} onClick={toggle} />}
          header={t('manga.reader.mode')}
          items={MODES.map((m) => ({ key: m.mode, label: t(`manga.mode.${m.mode}`), selected: m.mode === mode, onSelect: () => void setMode(m.mode) }))}
        />
        {!isMobilePortrait && renderLearningTools()}
      </header>

      <div className="k-reader__body">
        <div className="k-reader__stage-wrap">
          {error && <p className="k-error-text k-empty">{t('common.error', { message: error })}</p>}
          {!pages && !error && (
            <div className="k-empty">
              <CircularProgress label={t('common.loading')} />
            </div>
          )}
          {pages && mode === 'webtoon' && (
            <Webtoon
              pages={pages}
              initialPage={anchor}
              onPageChange={setAnchor}
              renderOverlay={renderOverlay}
              onBlankTap={() => handleStageBlankOrEdgeTap()}
              preload={Math.max(1, mangaSettings.preloadPages)}
            />
          )}
          {pages && mode !== 'webtoon' && spread && (
            <>
              <div className="k-reader__stage" ref={stageRef}>
                <ZoomPan
                  disabled={selectTool}
                  resetKey={spreadIdx}
                  rtl={rtl}
                  stageSize={stage}
                  contentSize={spreadBox ? { width: spreadBox.width, height: spreadBox.height } : undefined}
                  onSwipeLeft={(rtl ? spreadIdx > 0 : spreadIdx < spreads.length - 1) ? (rtl ? goPrev : goNext) : undefined}
                  onSwipeRight={(rtl ? spreadIdx < spreads.length - 1 : spreadIdx > 0) ? (rtl ? goNext : goPrev) : undefined}
                  leftTurnLabel={(rtl ? spreadIdx < spreads.length - 1 : spreadIdx > 0) ? (rtl ? t('manga.reader.next') : t('manga.reader.prev')) : undefined}
                  rightTurnLabel={(rtl ? spreadIdx > 0 : spreadIdx < spreads.length - 1) ? (rtl ? t('manga.reader.prev') : t('manga.reader.next')) : undefined}
                  leftPeekPage={leftPeekPage}
                  rightPeekPage={rightPeekPage}
                  onEdgeTap={(side) => handleStageBlankOrEdgeTap(side)}
                  onBlankTap={() => handleStageBlankOrEdgeTap()}
                  avoidOffsetY={avoidOffsetY}
                >
                  <SpreadLayout
                    spread={spread}
                    page={pageAt}
                    mode={mode}
                    stage={stage}
                    fit={effectiveFit}
                    renderOverlay={renderOverlay}
                    onPageNaturalSize={onPageNaturalSize}
                  />
                </ZoomPan>
              </div>
              {jumpBackPage !== undefined && jumpBackPage !== anchor && (
                <button
                  type="button"
                  className="k-reader__jump-back"
                  data-testid="jump-return-btn"
                  onClick={() => {
                    const target = jumpBackPage;
                    setJumpBackPage(undefined);
                    setAnchor(target);
                  }}
                >
                  <Icon name="undo" size={15} />
                  <span>{t('manga.reader.jumpBack', { page: jumpBackPage + 1 })}</span>
                </button>
              )}
              {isLastSpread && nextVolume && onOpenVolume && (
                <button
                  type="button"
                  className="k-reader__next-volume"
                  data-testid="next-volume-banner"
                  onClick={() => onOpenVolume(nextVolume.id)}
                >
                  {t('manga.reader.nextVolume', { title: formatMangaVolumeTitle(nextVolume, t) })}
                </button>
              )}
              <button
                type="button"
                className="k-reader__edge k-reader__edge--left"
                aria-label={rtl ? t('manga.reader.next') : t('manga.reader.prev')}
                onClick={rtl ? goNext : goPrev}
                disabled={rtl ? spreadIdx >= spreads.length - 1 : spreadIdx <= 0}
              >
                <span className="k-reader__edge-icon">‹</span>
              </button>
              <button
                type="button"
                className="k-reader__edge k-reader__edge--right"
                aria-label={rtl ? t('manga.reader.prev') : t('manga.reader.next')}
                onClick={rtl ? goPrev : goNext}
                disabled={rtl ? spreadIdx <= 0 : spreadIdx >= spreads.length - 1}
              >
                <span className="k-reader__edge-icon">›</span>
              </button>
              {!isMobilePortrait && renderScrubber()}
            </>
          )}
          <AiCacheProgressPill jobKey={`manga:${volumeId}`} data-testid="manga-cache-progress" />
          {immersive && total > 0 && (
            <div className="k-reader__hud" data-testid="immersive-page-hud" aria-hidden="true">
              {`${pageLabel} / ${total}`}
            </div>
          )}
        </div>

        <AdaptiveSheet
          open={breakdownOpen}
          onClose={closeBreakdown}
          modal={false}
          title={t('breakdown.title')}
          closeLabel={t('common.close')}
        >
          <BreakdownPanel />
        </AdaptiveSheet>
        <AdaptiveSheet
          open={tocOpen && !breakdownOpen}
          onClose={() => setTocOpen(false)}
          title={t('manga.toc.title', { current: pageLabel, total, percent: progressPct })}
          closeLabel={t('common.close')}
        >
          <div className="k-toc" data-testid="manga-toc-sheet">
            <div className="k-toc__controls">
              <div className="k-row">
                <Button variant="tonal" onClick={() => setAnchor(0)} disabled={anchor <= 0}>
                  {t('manga.toc.firstPage')}
                </Button>
                <Button variant="tonal" onClick={() => setAnchor((a) => Math.max(0, a - 10))} disabled={anchor <= 0}>
                  {t('manga.toc.back10')}
                </Button>
                <Button
                  variant="tonal"
                  onClick={() => setAnchor((a) => Math.min(Math.max(0, total - 1), a + 10))}
                  disabled={anchor >= total - 1}
                >
                  {t('manga.toc.forward10')}
                </Button>
                <Button
                  variant="tonal"
                  onClick={() => setAnchor(Math.max(0, total - 1))}
                  disabled={anchor >= total - 1}
                >
                  {t('manga.toc.lastPage')}
                </Button>
              </div>
              {total > 1 && (
                <div className="k-reader__scrubber-row" data-direction={rtl ? 'rtl' : 'ltr'}>
                  <span className="k-reader__scrubber-bound" data-bound={rtl ? 'end' : 'start'} aria-hidden="true">
                    {rtl ? total : 1}
                  </span>
                  <input
                    className={cx('k-reader__scrubber', rtl && 'is-rtl')}
                    type="range"
                    min={0}
                    max={total - 1}
                    value={anchor}
                    aria-label={t('manga.toc.jumpPage')}
                    style={{ '--k-scrub-pct': scrubPercent(anchor, total - 1) } as CSSProperties}
                    onChange={(e) => setAnchor(Number(e.currentTarget.value))}
                  />
                  <span className="k-reader__scrubber-bound" data-bound={rtl ? 'start' : 'end'} aria-hidden="true">
                    {rtl ? 1 : total}
                  </span>
                </div>
              )}
              <div className="k-row">
                <Chip kind="filter" selected={tocFilter === 'all'} onClick={() => setTocFilter('all')}>
                  {t('manga.toc.allPages', { count: pages?.length ?? 0 })}
                </Chip>
                <Chip kind="filter" selected={tocFilter === 'dialogue'} onClick={() => setTocFilter('dialogue')}>
                  {t('manga.toc.dialoguePages', { count: dialoguePages.length })}
                </Chip>
                <button
                  type="button"
                  className={cx('k-toc__cover-btn', coverIsSingle && 'is-active')}
                  aria-pressed={coverIsSingle}
                  disabled={!mode.startsWith('spread')}
                  onClick={() => void toggleCover()}
                  data-testid="cover-toggle"
                >
                  {t('manga.reader.cover')}
                </button>
              </div>
            </div>
            <div className="k-toc__list" role="list">
              {tocPages.map((p) => {
                const isCurrent = spread ? spread.pageIndexes.includes(p.index) : p.index === anchor;
                const firstLine = p.blocks[0]?.text;
                return (
                  <button
                    key={p.index}
                    type="button"
                    className={cx('k-toc__item', isCurrent && 'is-current')}
                    data-testid={`toc-page-${p.index}`}
                    onClick={() => {
                      jumpToPage(p.index);
                      setTocOpen(false);
                    }}
                  >
                    <img className="k-toc__thumb" src={p.imageUrl} alt="" loading="lazy" />
                    <div className="k-toc__item-body">
                      <div className="k-row">
                        <span className="k-title-small">{t('manga.reader.pageNumber', { page: p.index + 1 })}</span>
                        {p.blocks.length > 0 && (
                          <span className="k-tag">
                            <Icon name="chatBubble" size={12} />
                            <span>{t('manga.toc.dialogueCount', { count: p.blocks.length })}</span>
                          </span>
                        )}
                        {isCurrent && <span className="k-tag k-tag--tone">{t('manga.toc.currentPage')}</span>}
                      </div>
                      <span className="k-toc__preview" lang={firstLine ? 'ja' : undefined}>
                        {firstLine ?? t('manga.toc.noDialogue')}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </AdaptiveSheet>
        <PageGuideSheet
          open={guideOpen && !breakdownOpen && !tocOpen}
          onClose={() => setGuideOpen(false)}
          volumeId={volumeId}
          pages={spreadPages}
          results={guides}
          onResult={(r) => setGuides((m) => new Map(m).set(r.pageIndex, r))}
          onPick={pickGuideBubble}
        />
      </div>

      {isMobilePortrait && (
        <footer className="k-reader__dock" data-testid="reader-bottom-dock" aria-hidden={immersive}>
          {pages && mode !== 'webtoon' && spread && spreads.length > 1 && renderScrubber()}
          <div className="k-reader__dock-bar">
            {renderTocToggle()}
            <span className="k-spacer" />
            {renderLearningTools()}
          </div>
        </footer>
      )}
    </div>
  );
}
