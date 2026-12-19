/**
 * AI breakdown panel (unified 0-tab single flow).
 *
 * `AiBreakdownPanel` is presentational: `{ explanation, focusCharIndex,
 * onFocusChange, onFollowUp }` (+ thread state). The sentence (RubyText) and
 * the chunk cards are wired through `useBreakdownSelection`, so clicking a
 * character highlights its chunk card (and scrolls to it) and clicking a card
 * highlights its span in the sentence — both purely local, 0 ms.
 *
 * `BreakdownPanel` is the connected container used by the player and the
 * reader: it reads `useBreakdownStore` and renders loading / error / empty.
 *
 * Focus contract: the panel always opens at `scrollTop = 0` when the first
 * chunk (or none) is focused, so the sticky sentence, the translation and the
 * first chunk are visible immediately (the follow-up thread never scrolls on
 * mount). Subtitle sources get `🔊 原声`, `🐢 0.75×` slow replay and `🗣 跟读`
 * shadowing (listen → countdown pause of 1.2 × the slice → listen again).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type TouchEvent } from 'react';
import type { CharSpan, FollowUpMessage, GrammarPoint, SentenceExplanation, VocabEntry } from '@kotori/core';
import { useHost } from '../../host/HostContext';
import { useT, type Translate } from '../../i18n';
import { useBreakdownStore, type BubbleCropPreview } from '../../stores/breakdown';
import { useSettingsStore } from '../../stores/settings';
import { showSnackbar } from '../../stores/snackbar';
import { copyTextToClipboard } from '../../lib/clipboard';
import { grammarForChunk, orphanGrammar, partitionVocabByChunk } from '../../lib/explanation';
import { speakJapanese } from '../../lib/tts';
import { AssistantAvatar } from '../AssistantAvatar';
import { Button } from '../m3/Button';
import { cx } from '../m3/cx';
import { Icon, type IconName } from '../m3/Icon';
import { IconButton } from '../m3/IconButton';
import { LinearProgress } from '../m3/Progress';
import { ChunkCard } from './ChunkCard';
import { FollowUpThread } from './FollowUpThread';
import { inferWordSpanAt, RubyText } from './RubyText';
import { useBreakdownSelection } from './useBreakdownSelection';
import { useVocabEnrichment, VocabItem } from './VocabList';
import './breakdown.css';

const EMPTY_VOCAB: readonly VocabEntry[] = [];
const EMPTY_GRAMMAR: readonly GrammarPoint[] = [];
const CHUNK_SWIPE_IGNORE_SELECTOR =
  'button, a, input, textarea, select, [role="slider"], .k-followup, .k-breakdown__meta, .k-dict-candidates, .k-breakdown__bubble-crop';

/**
 * Audio slice replay as registered by the player. The store types it as
 * `(startMs, endMs) => void`; the player's handler additionally accepts an
 * optional one-shot playback `rate` (restored when the slice ends).
 */
export type AudioSliceReplay = (startMs: number, endMs: number, rate?: number) => void;

/** Playback rate of the `🐢` slow replay pill. */
export const SLOW_REPLAY_RATE = 0.75;
/** Shadowing pause = slice duration × this factor. */
export const SHADOW_PAUSE_FACTOR = 1.2;
/** Seek padding the player adds around a replayed slice (≈ 80 ms + 120 ms). */
const SLICE_PADDING_MS = 300;

type ShadowPhase = 'idle' | 'listen' | 'speak' | 'compare';

interface ChunkSwipeStart {
  readonly x: number;
  readonly y: number;
  lastX: number;
  lastY: number;
  cancelled: boolean;
}

/** Nearest scrollable ancestor element (the sheet body), if any. */
function scrollParentOf(el: HTMLElement | null): HTMLElement | undefined {
  let cur = el?.parentElement ?? null;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const oy = getComputedStyle(cur).overflowY;
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return cur;
    cur = cur.parentElement;
  }
  return undefined;
}

export interface AiBreakdownPanelProps {
  readonly explanation: SentenceExplanation;
  readonly focusCharIndex: number | undefined;
  readonly onFocusChange: (charIndex: number) => void;
  readonly onFollowUp?: (question: string) => void;
  readonly thread?: readonly FollowUpMessage[];
  readonly streamingText?: string | undefined;
  readonly followUpPending?: boolean;
  readonly onRegenerate?: () => void;
  /** Replay the source audio slice (subtitles), optionally at a one-shot `rate`. */
  readonly onReplayAudio?: ((rate?: number) => void) | undefined;
  /** Duration of the source audio slice — enables `🗣 跟读` shadowing. */
  readonly audioDurationMs?: number | undefined;
  readonly bubblePreview?: BubbleCropPreview | undefined;
  /** Optional session discriminator so repeated `show()` calls (even with identical text) reset transient per-sentence UI state. */
  readonly sessionKey?: string | number | undefined;
  readonly t?: Translate;
  readonly className?: string | undefined;
}

function BubbleCropHeader({ preview, t }: { readonly preview: BubbleCropPreview; readonly t: Translate }) {
  const [expanded, setExpanded] = useState(false);
  const pw = Math.max(1, preview.pageWidth || 800);
  const ph = Math.max(1, preview.pageHeight || 1200);
  const bw = Math.max(24, preview.rect.right - preview.rect.left);
  const bh = Math.max(24, preview.rect.bottom - preview.rect.top);
  const padX = Math.round(bw * (expanded ? 0.55 : 0.25));
  const padY = Math.round(bh * (expanded ? 0.55 : 0.25));
  const vx = Math.max(0, preview.rect.left - padX);
  const vy = Math.max(0, preview.rect.top - padY);
  const vw = Math.min(pw - vx, bw + padX * 2);
  const vh = Math.min(ph - vy, bh + padY * 2);

  return (
    <div
      className={cx('k-breakdown__bubble-crop', expanded && 'is-expanded')}
      onClick={() => setExpanded((v) => !v)}
      title={expanded ? t('breakdown.bubbleCropCollapseTitle') : t('breakdown.bubbleCropExpandTitle')}
      data-testid="breakdown-bubble-crop"
    >
      <svg
        className="k-breakdown__bubble-crop-svg"
        viewBox={`${vx} ${vy} ${vw} ${vh}`}
        preserveAspectRatio="xMidYMid meet"
      >
        <image href={preview.imageUrl} width={pw} height={ph} />
        <rect
          x={preview.rect.left}
          y={preview.rect.top}
          width={bw}
          height={bh}
          rx={4}
          fill="none"
          stroke="var(--md-sys-color-primary)"
          strokeWidth={Math.max(2, Math.round(Math.min(pw, ph) * 0.003))}
        />
      </svg>
      <span className="k-breakdown__bubble-crop-hint">
        <Icon name={expanded ? 'search' : 'image'} size={14} />
        <span>{expanded ? t('breakdown.bubbleCropExpanded') : t('breakdown.bubbleCropCollapsed')}</span>
      </span>
    </div>
  );
}

export function AiBreakdownPanel({
  explanation,
  focusCharIndex,
  onFocusChange,
  onFollowUp,
  thread = [],
  streamingText,
  followUpPending = false,
  onRegenerate,
  onReplayAudio,
  audioDurationMs,
  bubblePreview,
  sessionKey,
  t: tProp,
  className,
}: AiBreakdownPanelProps) {
  const tHook = useT();
  const t = tProp ?? tHook;
  const explanationKey = `${explanation.id}\u0000${explanation.sentence}${sessionKey !== undefined ? `\u0000${sessionKey}` : ''}`;
  const sel = useBreakdownSelection(explanation, focusCharIndex, onFocusChange);
  const enrichments = useVocabEnrichment(explanation.vocab);
  const { byChunk, orphans } = useMemo(() => partitionVocabByChunk(explanation), [explanation]);
  const unlinkedGrammar = useMemo(() => orphanGrammar(explanation), [explanation]);
  const grammarByChunk = useMemo(() => {
    const map = new Map<string, readonly GrammarPoint[]>();
    for (const chunk of explanation.chunks) {
      const items = grammarForChunk(explanation, chunk.id);
      if (items.length > 0) map.set(chunk.id, items);
    }
    return map;
  }, [explanation]);

  const effectiveFocusSpan = useMemo<CharSpan | undefined>(() => {
    if (focusCharIndex === undefined) return undefined;
    return sel.focusWordSpan ?? inferWordSpanAt(explanation.sentence, focusCharIndex, explanation.ruby, 0);
  }, [focusCharIndex, sel.focusWordSpan, explanation.sentence, explanation.ruby]);
  const persona = useSettingsStore((s) => s.settings.ai.persona);
  const personaName = persona?.name?.trim();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef(0);
  const mountedRef = useRef(true);
  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearCopyTimer();
    };
  }, [clearCopyTimer]);
  useEffect(() => {
    copySeqRef.current += 1;
    clearCopyTimer();
    setCopyState('idle');
  }, [explanationKey, clearCopyTimer]);
  const copy = useCallback(() => {
    const seq = ++copySeqRef.current;
    void copyTextToClipboard(explanation.sentence).then((ok) => {
      if (!mountedRef.current || seq !== copySeqRef.current) return;
      clearCopyTimer();
      setCopyState(ok ? 'copied' : 'failed');
      showSnackbar(ok ? t('breakdown.copied') : t('breakdown.copyFailed'), ok ? undefined : { tone: 'error' });
      copyTimerRef.current = setTimeout(() => {
        if (!mountedRef.current || seq !== copySeqRef.current) return;
        copyTimerRef.current = null;
        setCopyState('idle');
      }, 2000);
    });
  }, [explanation.sentence, clearCopyTimer, t]);
  const speak = useCallback(() => void speakJapanese(explanation.sentence), [explanation.sentence]);

  // Horizontal chunkSwipe touch gesture (respects 24px viewport edges & interactive exclusions).
  const swipeStartRef = useRef<ChunkSwipeStart | null>(null);
  const handleTouchStart = useCallback((e: TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) {
      swipeStartRef.current = null;
      return;
    }
    const touch = e.touches[0]!;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 0;
    if (touch.clientX <= 24 || (vw > 48 && touch.clientX >= vw - 24)) {
      swipeStartRef.current = null;
      return;
    }
    if (e.target instanceof Element && e.target.closest(CHUNK_SWIPE_IGNORE_SELECTOR)) {
      swipeStartRef.current = null;
      return;
    }
    swipeStartRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      lastX: touch.clientX,
      lastY: touch.clientY,
      cancelled: false,
    };
  }, []);

  const handleTouchMove = useCallback((e: TouchEvent<HTMLDivElement>) => {
    const start = swipeStartRef.current;
    if (!start) return;
    if (e.touches.length !== 1) {
      swipeStartRef.current = null;
      return;
    }
    const touch = e.touches[0]!;
    start.lastX = touch.clientX;
    start.lastY = touch.clientY;
    if (Math.abs(touch.clientY - start.y) >= 36) {
      start.cancelled = true;
    }
  }, []);

  const handleTouchCancel = useCallback(() => {
    swipeStartRef.current = null;
  }, []);

  const handleTouchEnd = useCallback(
    (e: TouchEvent<HTMLDivElement>) => {
      const start = swipeStartRef.current;
      swipeStartRef.current = null;
      if (!start || start.cancelled || explanation.chunks.length === 0) return;
      const changed = e.changedTouches?.[0];
      const endX = changed ? changed.clientX : start.lastX;
      const endY = changed ? changed.clientY : start.lastY;
      const dx = endX - start.x;
      const dy = endY - start.y;
      if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.5 && Math.abs(dy) < 36) {
        const targetIdx =
          dx < 0
            ? sel.activeChunkIndex < 0
              ? 0
              : Math.min(explanation.chunks.length - 1, sel.activeChunkIndex + 1)
            : sel.activeChunkIndex < 0
              ? explanation.chunks.length - 1
              : Math.max(0, sel.activeChunkIndex - 1);
        const target = explanation.chunks[targetIdx];
        if (target) sel.selectChunk(target.id);
      }
    },
    [explanation.chunks, sel],
  );

  // Open at the top (sticky sentence + translation + chunk 1) unless a later
  // chunk is focused — that card then scrolls itself into view.
  const rootRef = useRef<HTMLDivElement>(null);
  const activeChunkIndexRef = useRef(sel.activeChunkIndex);
  activeChunkIndexRef.current = sel.activeChunkIndex;
  useLayoutEffect(() => {
    if (activeChunkIndexRef.current > 0) return;
    const scroller = scrollParentOf(rootRef.current);
    if (!scroller) return;
    scroller.scrollTop = 0;
    // Late layout (fonts, ruby, restored follow-up thread) must not move it either.
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => (scroller.scrollTop = 0)) : undefined;
    return () => {
      if (raf !== undefined) cancelAnimationFrame(raf);
    };
  }, [explanationKey]);
  // Re-selecting chunk 1 (card tap, char tap, swipe back) returns to the top so
  // the sticky sentence, audio pills, translation and chunk 1 are all visible.
  const didMountRef = useRef(false);
  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    if (sel.activeChunkIndex !== 0) return;
    const scroller = scrollParentOf(rootRef.current);
    if (scroller && scroller.scrollTop > 0) scroller.scrollTop = 0;
  }, [sel.activeChunkIndex]);

  // 🗣 Shadowing: play slice → pause (slice × 1.2, countdown) → play slice again.
  const [shadowPhase, setShadowPhase] = useState<ShadowPhase>('idle');
  const [shadowLeft, setShadowLeft] = useState(0);
  const shadowTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const clearShadow = useCallback(() => {
    for (const id of shadowTimers.current) clearTimeout(id);
    shadowTimers.current = [];
  }, []);
  useEffect(() => clearShadow, [clearShadow]);
  useEffect(() => {
    clearShadow();
    setShadowPhase('idle');
  }, [explanationKey, clearShadow]);
  const canShadow = Boolean(onReplayAudio) && audioDurationMs !== undefined && audioDurationMs > 0;
  const toggleShadow = useCallback(() => {
    if (!onReplayAudio || !audioDurationMs || audioDurationMs <= 0) return;
    clearShadow();
    if (shadowPhase !== 'idle') {
      setShadowPhase('idle');
      return;
    }
    const later = (ms: number, fn: () => void): void => {
      shadowTimers.current.push(setTimeout(fn, ms));
    };
    const slice = audioDurationMs + SLICE_PADDING_MS;
    const pause = Math.round(audioDurationMs * SHADOW_PAUSE_FACTOR);
    const seconds = Math.max(1, Math.ceil(pause / 1000));
    onReplayAudio(1);
    setShadowPhase('listen');
    later(slice, () => {
      setShadowPhase('speak');
      setShadowLeft(seconds);
    });
    for (let k = 1; k < seconds; k++) later(slice + k * 1000, () => setShadowLeft(seconds - k));
    later(slice + pause, () => {
      onReplayAudio(1);
      setShadowPhase('compare');
    });
    later(slice + pause + slice, () => setShadowPhase('idle'));
  }, [onReplayAudio, audioDurationMs, shadowPhase, clearShadow]);
  const shadowIcon: IconName =
    shadowPhase === 'listen'
      ? 'headphones'
      : shadowPhase === 'speak'
        ? 'mic'
        : shadowPhase === 'compare'
          ? 'repeat'
          : 'recordVoice';
  const shadowLabel =
    shadowPhase === 'listen'
      ? t('breakdown.shadow.listen')
      : shadowPhase === 'speak'
        ? t('breakdown.shadow.speak', { seconds: shadowLeft })
        : shadowPhase === 'compare'
          ? t('breakdown.shadow.compare')
          : t('breakdown.shadow.idle');
  const omitted = (explanation.omitted ?? []).filter((o) => o.text.trim() !== '');
  const dialogueRelation = explanation.dialogueRelation?.trim();

  return (
    <div
      ref={rootRef}
      className={cx('k-breakdown', className)}
      data-testid="ai-breakdown-panel"
      data-no-tab-swipe=""
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchCancel}
    >
      {bubblePreview && (
        <BubbleCropHeader
          key={`${explanationKey}:${bubblePreview.imageUrl}:${bubblePreview.rect.left},${bubblePreview.rect.top},${bubblePreview.rect.right},${bubblePreview.rect.bottom}`}
          preview={bubblePreview}
          t={t}
        />
      )}
      {/* Direct child of the scroll content so `position: sticky` keeps it in view. */}
      <div className="k-breakdown__sentence" data-testid="breakdown-sentence">
        <RubyText
          text={explanation.sentence}
          segments={explanation.ruby}
          highlight={sel.highlightSpan}
          focusIndex={focusCharIndex}
          focusSpan={effectiveFocusSpan}
          onCharClick={sel.selectChar}
        />
      </div>
      <section className="k-breakdown__sentence-block">
        <div className="k-breakdown__meta">
          {explanation.register && <span className="k-tag">{t(`breakdown.register.${explanation.register}`)}</span>}
          {explanation.tone && <span className="k-tag k-tag--tone">{explanation.tone}</span>}
          <span className="k-breakdown__meta-spacer" />
          {onReplayAudio && (
            <button
              type="button"
              className="k-breakdown__action-pill"
              onClick={() => onReplayAudio()}
              title={t('breakdown.audio.replayTitle')}
              data-testid="breakdown-replay-audio"
            >
              <Icon name="volumeUp" size={14} />
              <span>{t('breakdown.audio.replay')}</span>
            </button>
          )}
          {onReplayAudio && (
            <button
              type="button"
              className="k-breakdown__action-pill"
              onClick={() => onReplayAudio(SLOW_REPLAY_RATE)}
              title={t('breakdown.audio.slowTitle')}
              data-testid="breakdown-slow-audio"
            >
              <Icon name="slowMotion" size={14} />
              <span>{t('breakdown.audio.slow')}</span>
            </button>
          )}
          {canShadow && (
            <button
              type="button"
              className={cx('k-breakdown__action-pill', shadowPhase !== 'idle' && 'is-active', shadowPhase === 'speak' && 'is-speak')}
              onClick={toggleShadow}
              title={t('breakdown.shadow.title')}
              aria-pressed={shadowPhase !== 'idle'}
              aria-live="polite"
              data-testid="breakdown-shadow-audio"
              data-phase={shadowPhase}
            >
              <Icon name={shadowIcon} size={14} />
              <span>{shadowLabel}</span>
            </button>
          )}
          {!onReplayAudio && (
            <button
              type="button"
              className="k-breakdown__action-pill"
              onClick={speak}
              title={t('breakdown.tts.title')}
              data-testid="breakdown-tts-sentence"
            >
              <Icon name="volumeUp" size={14} />
              <span>{t('breakdown.tts.label')}</span>
            </button>
          )}
          <IconButton
            icon={copyState === 'copied' ? 'check' : copyState === 'failed' ? 'error' : 'copy'}
            size="small"
            label={
              copyState === 'copied'
                ? t('breakdown.copied')
                : copyState === 'failed'
                  ? t('breakdown.copyFailed')
                  : t('breakdown.copy')
            }
            className={cx(
              'k-breakdown__copy-btn',
              copyState === 'copied' && 'is-copied',
              copyState === 'failed' && 'is-copy-failed',
            )}
            data-testid="breakdown-copy-sentence"
            data-copy-state={copyState}
            onClick={copy}
          />
          {onRegenerate && <IconButton icon="refresh" size="small" label={t('breakdown.regenerate')} onClick={onRegenerate} />}
        </div>
        <div className="k-breakdown__translation-row" data-testid="breakdown-translation-row">
          <AssistantAvatar persona={persona} className="k-breakdown__avatar" size={32} />
          <div className="k-breakdown__translation-body">
            {personaName && <span className="k-breakdown__persona-name">{personaName}</span>}
            <p className="k-breakdown__translation">{explanation.translation}</p>
            {omitted.length > 0 && (
              <div className="k-breakdown__omitted" data-testid="breakdown-omitted">
                {omitted.map((o, i) => (
                  <span key={`${o.text}-${i}`} className="k-breakdown__ghost-chip" lang="ja" title={o.role}>
                    {o.role
                      ? t('breakdown.omittedWithRole', { text: o.text, role: o.role })
                      : t('breakdown.omitted', { text: o.text })}
                  </span>
                ))}
              </div>
            )}
            {explanation.literalTranslation && (
              <p className="k-breakdown__literal">
                <span className="k-muted">{t('breakdown.literalPrefix')}</span>
                {explanation.literalTranslation}
              </p>
            )}
          </div>
        </div>
        {dialogueRelation && (
          <div className="k-breakdown__relation" data-testid="breakdown-dialogue-relation">
            <span className="k-breakdown__cultural-icon" aria-hidden="true">
              <Icon name="link" size={16} />
            </span>
            <div className="k-breakdown__cultural-body">
              <strong className="k-breakdown__cultural-label">{t('breakdown.dialogueRelation')}</strong>
              <p className="k-breakdown__cultural-text">{dialogueRelation}</p>
            </div>
          </div>
        )}
        {explanation.degraded && (
          <div className="k-breakdown__degraded" role="status" data-testid="breakdown-degraded">
            <span>{t('breakdown.degradedNotice')}</span>
            {onRegenerate && (
              <button type="button" className="k-breakdown__action-pill" onClick={onRegenerate} data-testid="breakdown-degraded-regenerate">
                {t('breakdown.regenerate')}
              </button>
            )}
          </div>
        )}
        {explanation.culturalNote && (
          <div className="k-breakdown__cultural-note" data-testid="breakdown-cultural-note">
            <span className="k-breakdown__cultural-icon" aria-hidden="true">
              <Icon name="lightbulb" size={16} />
            </span>
            <div className="k-breakdown__cultural-body">
              <strong className="k-breakdown__cultural-label">{t('breakdown.culturalNote')}</strong>
              <p className="k-breakdown__cultural-text">{explanation.culturalNote}</p>
            </div>
          </div>
        )}
      </section>

      <div className="k-breakdown__section">
        <div className="k-chunk-list" role="list">
          {explanation.chunks.map((chunk, i) => (
            <ChunkCard
              key={`${explanationKey}:${chunk.id}`}
              chunk={chunk}
              index={i}
              active={i === sel.activeChunkIndex}
              vocab={byChunk.get(chunk.id) ?? EMPTY_VOCAB}
              grammar={grammarByChunk.get(chunk.id) ?? EMPTY_GRAMMAR}
              enrichments={i === sel.activeChunkIndex ? enrichments : undefined}
              focusedVocabId={i === sel.activeChunkIndex ? sel.vocabAtFocus?.id : undefined}
              onSelect={sel.selectChunk}
              onSelectChar={sel.selectChar}
              t={t}
            />
          ))}
        </div>
        {(orphans.length > 0 || unlinkedGrammar.length > 0) && (
          <section className="k-breakdown__orphans" data-testid="breakdown-orphan-vocab">
            <h4 className="k-breakdown__orphans-title">{t('pos.other')} · {t('breakdown.vocab')}</h4>
            {orphans.length > 0 && (
              <ul className="k-chunk-card__vocab">
                {orphans.map((v) => (
                  <VocabItem
                    key={v.id}
                    item={v}
                    compact
                    enrichment={enrichments?.get(v.id)}
                    linked={sel.vocabAtFocus?.id === v.id}
                    onSelect={sel.selectChar}
                    t={t}
                  />
                ))}
              </ul>
            )}
            {unlinkedGrammar.length > 0 && (
              <div className="k-chunk-card__grammar-list">
                {unlinkedGrammar.map((g) => (
                  <div key={g.id} className="k-chunk-card__grammar-item" data-testid={`chunk-grammar-${g.id}`}>
                    <span className="k-chunk-card__evo-tag k-chunk-card__evo-tag--grammar" lang="ja">
                      <Icon name="squareFoot" size={13} />
                      <span>
                        {g.pattern}
                        {g.jlpt ? ` · ${g.jlpt}` : ''}
                      </span>
                    </span>
                    {g.explanation && <span className="k-chunk-card__grammar-meaning">{g.explanation}</span>}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>

      {onFollowUp && (
        <>
          <h3 className="k-breakdown__subhead">{t('followup.title')}</h3>
          <FollowUpThread
            key={explanationKey}
            contextKey={explanationKey}
            thread={thread}
            streamingText={streamingText}
            pending={followUpPending}
            onAsk={onFollowUp}
            t={t}
          />
        </>
      )}
    </div>
  );
}

/** Skeleton shown while Gemini works (sentence is already known → render it). */
export function BreakdownSkeleton({
  sentence,
  focusCharIndex,
  onCharClick,
  t,
}: {
  readonly sentence: string;
  readonly focusCharIndex?: number | undefined;
  readonly onCharClick?: ((charIndex: number) => void) | undefined;
  readonly t: Translate;
}) {
  const focusSpan = useMemo<CharSpan | undefined>(
    () => (focusCharIndex !== undefined ? inferWordSpanAt(sentence, focusCharIndex) : undefined),
    [sentence, focusCharIndex],
  );
  return (
    <div className="k-breakdown is-loading" data-testid="breakdown-loading" aria-busy="true">
      <div className="k-breakdown__sentence">
        <RubyText text={sentence} focusIndex={focusCharIndex} focusSpan={focusSpan} onCharClick={onCharClick} />
      </div>
      <LinearProgress label={t('breakdown.loading')} />
      <p className="k-muted">{t('breakdown.loading')}</p>
      <div className="k-skeleton k-skeleton--line" />
      <div className="k-skeleton k-skeleton--card" />
      <div className="k-skeleton k-skeleton--card" />
    </div>
  );
}

/** Store-connected panel (player / reader). */
export function BreakdownPanel({ className }: { readonly className?: string | undefined }) {
  const host = useHost();
  const t = useT();
  const status = useBreakdownStore((s) => s.status);
  const explanation = useBreakdownStore((s) => s.explanation);
  const request = useBreakdownStore((s) => s.request);
  const focusCharIndex = useBreakdownStore((s) => s.focusCharIndex);
  const error = useBreakdownStore((s) => s.error);
  const thread = useBreakdownStore((s) => s.thread);
  const streamingText = useBreakdownStore((s) => s.streamingText);
  const followUpPending = useBreakdownStore((s) => s.followUpPending);
  const setFocus = useBreakdownStore((s) => s.setFocus);
  const askFollowUp = useBreakdownStore((s) => s.askFollowUp);
  const retry = useBreakdownStore((s) => s.retry);
  const bubblePreview = useBreakdownStore((s) => s.bubblePreview);
  const sessionSeq = useBreakdownStore((s) => s.sessionSeq);
  const audioReplayHandler = useBreakdownStore((s) => s.audioReplayHandler);

  const onFollowUp = useCallback((q: string) => void askFollowUp(host, q), [askFollowUp, host]);
  const onRegenerate = useCallback(() => void retry(host), [retry, host]);
  const subtitleSource = request?.source.kind === 'subtitle' ? request.source : undefined;
  const onReplayAudio =
    subtitleSource && audioReplayHandler
      ? (rate?: number) => {
          const replay = audioReplayHandler as AudioSliceReplay;
          if (rate === undefined) replay(subtitleSource.startMs, subtitleSource.endMs);
          else replay(subtitleSource.startMs, subtitleSource.endMs, rate);
        }
      : undefined;
  const audioDurationMs = subtitleSource ? Math.max(0, subtitleSource.endMs - subtitleSource.startMs) : undefined;

  if (status === 'loading' && request)
    return <BreakdownSkeleton sentence={request.sentence} focusCharIndex={focusCharIndex} onCharClick={setFocus} t={t} />;
  if (status === 'error' && error) {
    const known = ['ai-auth', 'ai-quota', 'ai-timeout'] as const;
    const msg = (known as readonly string[]).includes(error.code)
      ? t(`breakdown.error.${error.code as (typeof known)[number]}`)
      : t('breakdown.error.generic', { message: error.message });
    return (
      <div className={cx('k-breakdown k-breakdown--error', className)} role="alert">
        {request && (
          <div className="k-breakdown__sentence">
            <RubyText text={request.sentence} />
          </div>
        )}
        <p>{msg}</p>
        <Button variant="tonal" icon="refresh" onClick={onRegenerate}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }
  if (status === 'ready' && explanation) {
    return (
      <AiBreakdownPanel
        className={className}
        explanation={explanation}
        focusCharIndex={focusCharIndex}
        onFocusChange={setFocus}
        onFollowUp={onFollowUp}
        thread={thread}
        streamingText={streamingText}
        followUpPending={followUpPending}
        onRegenerate={onRegenerate}
        onReplayAudio={onReplayAudio}
        audioDurationMs={audioDurationMs}
        bubblePreview={request?.source.kind === 'manga' ? bubblePreview : undefined}
        sessionKey={sessionSeq}
        t={t}
      />
    );
  }
  return (
    <div className={cx('k-breakdown k-breakdown--empty', className)}>
      <p className="k-muted">{t('breakdown.empty')}</p>
    </div>
  );
}
