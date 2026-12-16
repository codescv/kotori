/**
 * One semantic chunk (意群): annotated surface with furigana, 📘 textbook form,
 * 🔥 spoken-language evolution, 📐 inline grammar, grammatical role, meaning,
 * nuance, and active-expand vocabulary (full `<VocabItem compact />` on the
 * active card, clickable 1-line lemma chips on inactive cards).
 *
 * When `active` it is highlighted and aligned cleanly below the sticky
 * `.k-breakdown__sentence` header (`computeAlignedChunkScrollTop`) so no
 * preceding card or sentence block is left half-sliced across the sticky edge —
 * except the first card, which never scrolls down (its `scroll-margin` would
 * push the sentence meta / translation under the sticky sentence header);
 * re-activating card #0 instead resets its scroll container to `scrollTop = 0`.
 *
 * Redundant lines are dropped: the reading when it equals the surface (pure
 * kana chunks), and 📘 textbook form when it equals the surface with no 🔥
 * evolution. Romaji is shown only with `settings.anime.showRomaji`.
 */
import { memo, useEffect, useMemo, useRef } from 'react';
import type { GrammarPoint, Id, SemanticChunk, VocabEnrichment, VocabEntry } from '@kotori/core';
import type { Translate } from '../../i18n';
import { useSettingsStore } from '../../stores/settings';
import { cx } from '../m3/cx';
import { Icon } from '../m3/Icon';
import { kanaToRomaji } from './romaji';
import { RubyText } from './RubyText';
import { VocabItem } from './VocabList';

export interface ChunkCardProps {
  readonly chunk: SemanticChunk;
  readonly index: number;
  readonly active: boolean;
  readonly vocab: readonly VocabEntry[];
  readonly grammar?: readonly GrammarPoint[] | undefined;
  readonly enrichments?: ReadonlyMap<string, VocabEnrichment> | undefined;
  readonly focusedVocabId?: Id | undefined;
  readonly onSelect: (chunkId: string) => void;
  readonly onSelectChar?: ((charIndex: number) => void) | undefined;
  readonly t: Translate;
}

const normPattern = (s: string): string => s.trim().replace(/^[~〜～]+/u, '');

/** Nearest scrollable ancestor (the sheet body), if any. */
function scrollContainerOf(el: HTMLElement | null): HTMLElement | undefined {
  let cur = el?.parentElement ?? null;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const oy = getComputedStyle(cur).overflowY;
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return cur;
    cur = cur.parentElement;
  }
  return undefined;
}

export interface ChunkScrollBounds {
  readonly top: number;
  readonly bottom: number;
}

export interface ChunkScrollAlignInput {
  /** Content-space `{ top, bottom }` (relative to scroller `scrollTop = 0`) for each chunk card in order. */
  readonly cards: readonly ChunkScrollBounds[];
  /** Content-space bounds of the block immediately above card #0 (e.g. `.k-breakdown__sentence-block`). */
  readonly beforeFirstCard?: ChunkScrollBounds | undefined;
  /** Index of the active chunk card (must be `> 0`). */
  readonly targetIndex: number;
  /** Current `scroller.scrollTop`. */
  readonly currentScrollTop: number;
  /** Visible viewport height of `scroller` (`scroller.clientHeight`). */
  readonly viewportHeight: number;
  /** Maximum valid `scrollTop` (`Math.max(0, scroller.scrollHeight - scroller.clientHeight)`). */
  readonly maxScrollTop: number;
  /** Height of the sticky sentence header anchored at `top: 0` of `scroller` (`0` if not sticky). */
  readonly stickyHeight: number;
  /** Desired breathing gap (px) below the sticky header. Defaults to `12`. */
  readonly topGap?: number | undefined;
  /** Desired breathing gap (px) above the bottom edge of the viewport. Defaults to `8`. */
  readonly bottomGap?: number | undefined;
}

/**
 * Computes a whole-card-aligned `scrollTop` for activating chunk `targetIndex > 0`
 * below the sticky `.k-breakdown__sentence` header so neither the active card
 * nor any preceding card / sentence block is left half-sliced across the sticky
 * divider. Returns `null` when the current scroll position is already clean.
 */
export function computeAlignedChunkScrollTop(input: ChunkScrollAlignInput): number | null {
  const {
    cards,
    beforeFirstCard,
    targetIndex,
    currentScrollTop,
    viewportHeight,
    maxScrollTop,
    stickyHeight,
    topGap = 12,
    bottomGap = 8,
  } = input;
  if (viewportHeight <= 0 || maxScrollTop <= 0 || targetIndex <= 0 || targetIndex >= cards.length) {
    return null;
  }
  const target = cards[targetIndex]!;
  const clamp = (v: number): number => Math.max(0, Math.min(maxScrollTop, Math.round(v)));

  const hasClippedTop = (s: number): boolean => {
    if (
      beforeFirstCard !== undefined &&
      beforeFirstCard.top - s < stickyHeight - 1 &&
      beforeFirstCard.bottom - s > stickyHeight + 1
    ) {
      return true;
    }
    for (const c of cards) {
      if (c.top - s < stickyHeight - 1 && c.bottom - s > stickyHeight + 1) return true;
    }
    return false;
  };

  const fitsTarget = (s: number): boolean =>
    target.top - s >= stickyHeight + 4 && target.bottom - s <= viewportHeight - bottomGap;

  if (fitsTarget(currentScrollTop) && !hasClippedTop(currentScrollTop)) {
    return null;
  }

  const alignedTopForCard = (idx: number): number => {
    const card = cards[idx]!;
    const ideal = Math.floor(card.top - (stickyHeight + topGap));
    const prevBottom = idx === 0 ? beforeFirstCard?.bottom : cards[idx - 1]?.bottom;
    if (prevBottom === undefined) return clamp(ideal);
    const minHidePrev = Math.ceil(prevBottom - stickyHeight) + 1;
    const maxSafe = Math.floor(card.top - (stickyHeight + 2));
    return clamp(Math.min(maxSafe, Math.max(ideal, minHidePrev)));
  };

  const candidates: number[] = [];
  if (fitsTarget(0)) candidates.push(0);
  for (let i = 0; i <= targetIndex; i++) {
    const s = alignedTopForCard(i);
    if (fitsTarget(s) && !hasClippedTop(s)) {
      candidates.push(s);
    }
  }

  if (candidates.length > 0) {
    let best = candidates[0]!;
    let bestDist = Math.abs(best - currentScrollTop);
    for (let i = 1; i < candidates.length; i++) {
      const c = candidates[i]!;
      const d = Math.abs(c - currentScrollTop);
      if (d < bestDist) {
        best = c;
        bestDist = d;
      }
    }
    return best;
  }

  return alignedTopForCard(targetIndex);
}

/** Scrolls an active non-first chunk card cleanly below the sticky sentence header. */
function alignChunkIntoView(el: HTMLElement, index: number): void {
  const scroller = scrollContainerOf(el);
  if (!scroller || scroller.clientHeight <= 0) {
    el.scrollIntoView?.({ block: 'nearest', behavior: 'auto' });
    return;
  }
  const elRect = el.getBoundingClientRect();
  if (elRect.height <= 0) {
    el.scrollIntoView?.({ block: 'nearest', behavior: 'auto' });
    return;
  }
  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  if (maxScrollTop <= 0) return;

  const panel = el.closest<HTMLElement>('.k-breakdown');
  const list = el.closest<HTMLElement>('.k-chunk-list');
  const cardEls = list ? Array.from(list.querySelectorAll<HTMLElement>(':scope > .k-chunk-card')) : [el];
  const scrollerRect = scroller.getBoundingClientRect();
  const originTop = scrollerRect.top + scroller.clientTop;
  const currentScrollTop = scroller.scrollTop;
  const toBounds = (node: HTMLElement): ChunkScrollBounds => {
    const r = node.getBoundingClientRect();
    return { top: r.top - originTop + currentScrollTop, bottom: r.bottom - originTop + currentScrollTop };
  };

  const cards = cardEls.map(toBounds);
  const resolvedIndex = cardEls.indexOf(el);
  const targetIndex = resolvedIndex >= 0 ? resolvedIndex : index;
  const sentenceEl = panel?.querySelector<HTMLElement>(':scope > .k-breakdown__sentence') ?? null;
  const stickyHeight =
    sentenceEl && getComputedStyle(sentenceEl).position === 'sticky' ? sentenceEl.getBoundingClientRect().height : 0;
  const blockEl = panel?.querySelector<HTMLElement>(':scope > .k-breakdown__sentence-block') ?? null;
  const beforeFirstCard = blockEl && blockEl.getBoundingClientRect().height > 0 ? toBounds(blockEl) : undefined;

  const nextTop = computeAlignedChunkScrollTop({
    cards,
    beforeFirstCard,
    targetIndex,
    currentScrollTop,
    viewportHeight: scroller.clientHeight,
    maxScrollTop,
    stickyHeight,
  });
  if (nextTop !== null && Math.abs(scroller.scrollTop - nextTop) >= 1) {
    scroller.scrollTop = nextTop;
  }
}

function ChunkCardImpl({
  chunk,
  index,
  active,
  vocab,
  grammar,
  enrichments,
  focusedVocabId,
  onSelect,
  onSelectChar,
  t,
}: ChunkCardProps) {
  const ref = useRef<HTMLElement>(null);
  const mountedRef = useRef(false);
  const showRomaji = useSettingsStore((s) => s.settings.anime.showRomaji ?? false);
  const orderedVocab = useMemo(() => [...vocab].sort((a, b) => a.charSpan[0] - b.charSpan[0]), [vocab]);
  useEffect(() => {
    const firstRun = !mountedRef.current;
    mountedRef.current = true;
    if (!active) return;
    if (index === 0) {
      // The first card sits right under the sentence block: "scrolling it into
      // view" would push the sticky sentence's meta / translation off-screen.
      // On open the panel already starts at the top; later, go back to the top.
      if (firstRun) return;
      const scroller = scrollContainerOf(ref.current);
      if (scroller && scroller.scrollTop > 0) scroller.scrollTop = 0;
      return;
    }
    if (ref.current) alignChunkIntoView(ref.current, index);
  }, [active, index]);

  const evolved = chunk.spokenEvolution;
  const surface = chunk.surface.trim();
  const reading = chunk.reading.trim();
  const hasKanji = /[\u4e00-\u9faf\u3400-\u4dbf々]/.test(surface);
  const showReading = hasKanji && reading !== '' && reading !== surface;
  const romaji = showRomaji ? kanaToRomaji(reading || surface) : '';
  const textbook = chunk.textbookForm.trim();
  const showTextbook = textbook !== '' && (textbook !== surface || evolved !== undefined);
  const formality = evolved?.formality;
  const formalityPct =
    formality !== undefined && Number.isFinite(formality)
      ? Math.min(100, Math.max(0, Math.round(formality * 100)))
      : undefined;

  const grammarList = grammar ?? [];
  const patternTrimmed = chunk.grammarPattern?.trim() ?? '';
  const showGrammarPattern =
    patternTrimmed !== '' && !grammarList.some((g) => normPattern(g.pattern) === normPattern(patternTrimmed));
  const hasGrammar = grammarList.length > 0 || showGrammarPattern;

  return (
    <article
      ref={ref}
      className={cx('k-chunk-card', active && 'is-active', chunk.alignment === 'unaligned' && 'is-unaligned', evolved && 'has-evolution')}
      aria-current={active || undefined}
      data-chunk-id={chunk.id}
      data-testid={`chunk-${chunk.id}`}
      tabIndex={0}
      onClick={() => onSelect(chunk.id)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(chunk.id);
        }
      }}
    >
      <header className="k-chunk-card__head">
        <span className="k-chunk-card__index">{index + 1}</span>
        <span className="k-chunk-card__surface">
          <RubyText text={chunk.surface} segments={chunk.ruby} offset={chunk.charSpan[0]} />
        </span>
        <span className="k-chunk-card__role">{chunk.role}</span>
      </header>
      {(showReading || romaji) && (
        <div className="k-chunk-card__reading" data-testid={`chunk-reading-${chunk.id}`}>
          {showReading && <span lang="ja">{chunk.reading}</span>}
          {romaji && <span className="k-chunk-card__romaji">{romaji}</span>}
        </div>
      )}
      {showTextbook && (
        <div className="k-chunk-card__row k-chunk-card__textbook">
          <span className="k-chunk-card__emoji" aria-hidden="true">
            <Icon name="menuBook" size={15} />
          </span>
          <span className="k-chunk-card__row-label">{t('breakdown.textbook')}</span>
          <span className="k-chunk-card__row-value" lang="ja">
            {chunk.textbookForm}
          </span>
        </div>
      )}
      {evolved && (
        <div className="k-chunk-card__row k-chunk-card__spoken">
          <span className="k-chunk-card__emoji" aria-hidden="true">
            <Icon name="whatshot" size={15} />
          </span>
          <div className="k-chunk-card__spoken-head">
            <span className="k-chunk-card__row-label">
              {t('breakdown.spoken')} · <b>{evolved.kind}</b>
            </span>
            {formalityPct !== undefined && (
              <span
                className="k-formality"
                role="meter"
                aria-label={t('breakdown.formality')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={formalityPct}
                aria-valuetext={`${t('breakdown.formality')} ${formalityPct}%`}
                title={`${t('breakdown.formality')} ${formalityPct}%`}
              >
                {t('breakdown.formality')} {formalityPct}%
              </span>
            )}
          </div>
          <span className="k-chunk-card__row-value">{evolved.derivation}</span>
        </div>
      )}
      {hasGrammar && (
        <div className="k-chunk-card__grammar-list">
          {grammarList.map((g) => {
            const gMeaning = (g as { readonly meaning?: string }).meaning?.trim();
            const gExpl = g.explanation?.trim();
            const grammarText = gMeaning
              ? `${gMeaning}${gExpl && gExpl !== gMeaning && gExpl !== chunk.meaning ? ` — ${gExpl}` : ''}`
              : gExpl && gExpl !== chunk.meaning
                ? gExpl
                : '';
            return (
              <div key={g.id} className="k-chunk-card__grammar-item" data-testid={`chunk-grammar-${g.id}`}>
                <span className="k-chunk-card__evo-tag k-chunk-card__evo-tag--grammar" lang="ja">
                  <Icon name="squareFoot" size={13} />
                  <span>
                    {g.pattern}
                    {g.jlpt ? ` · ${g.jlpt}` : ''}
                  </span>
                </span>
                {grammarText && <span className="k-chunk-card__grammar-meaning">{grammarText}</span>}
              </div>
            );
          })}
          {showGrammarPattern && (
            <div className="k-chunk-card__grammar-item">
              <span
                className="k-chunk-card__evo-tag k-chunk-card__evo-tag--grammar"
                data-testid={`chunk-grammar-pattern-${chunk.id}`}
                lang="ja"
              >
                <Icon name="squareFoot" size={13} />
                <span>{patternTrimmed}</span>
              </span>
            </div>
          )}
        </div>
      )}
      <p className="k-chunk-card__meaning">{chunk.meaning}</p>
      {chunk.nuance && (
        <p className="k-chunk-card__nuance">
          <Icon name="lightbulb" size={15} className="k-chunk-card__nuance-icon" />
          <span>{chunk.nuance}</span>
        </p>
      )}
      {chunk.alignment === 'unaligned' && <p className="k-chunk-card__warn">{t('breakdown.unaligned')}</p>}
      {active && orderedVocab.length > 0 && (
        <ul className="k-chunk-card__vocab">
          {orderedVocab.map((v) => (
            <VocabItem
              key={v.id}
              item={v}
              compact
              testIdPrefix="chunk-vocab"
              enrichment={enrichments?.get(v.id)}
              linked={focusedVocabId === v.id}
              onSelect={onSelectChar}
              t={t}
            />
          ))}
        </ul>
      )}
      {!active && orderedVocab.length > 0 && (
        <div className="k-chunk-card__vocab-chips" role="list">
          {orderedVocab.map((v) => (
            <button
              key={v.id}
              type="button"
              className="k-chunk-vocab-chip"
              data-testid={`chunk-vocab-chip-${v.id}`}
              onClick={(ev) => {
                ev.stopPropagation();
                const targetChar = v.charSpan[1] > v.charSpan[0] ? v.charSpan[0] : chunk.charSpan[0];
                if (onSelectChar) onSelectChar(targetChar);
                else onSelect(chunk.id);
              }}
            >
              <span className="k-chunk-vocab-chip__lemma" lang="ja">
                {v.lemma}
              </span>
              <span className="k-chunk-vocab-chip__meaning">{v.meaning}</span>
            </button>
          ))}
        </div>
      )}
    </article>
  );
}

export const ChunkCard = memo(ChunkCardImpl);
