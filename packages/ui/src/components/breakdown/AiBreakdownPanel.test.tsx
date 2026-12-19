import { act, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FollowUpMessage, SentenceExplanation } from '@kotori/core';
import { DEFAULT_SETTINGS } from '../../app/default-settings';
import { HostProvider } from '../../host/HostContext';
import { createMockPlatformHost } from '../../host/mock-host';
import { CANNED_SPECS, explanationFor } from '../../host/mock/explanations';
import { createTranslator } from '../../i18n';
import { partitionVocabByChunk } from '../../lib/explanation';
import { useBreakdownStore } from '../../stores/breakdown';
import { useSettingsStore } from '../../stores/settings';
import { useSnackbarStore } from '../../stores/snackbar';
import { glyphAt, resetStores } from '../../test/utils';
import { AiBreakdownPanel, BreakdownPanel } from './AiBreakdownPanel';
import { computeAlignedChunkScrollTop } from './ChunkCard';
import { FollowUpThread, renderLight } from './FollowUpThread';
import { kanaToRomaji } from './romaji';
import { deriveSelection } from './useBreakdownSelection';

const breakdownDir = dirname(fileURLToPath(import.meta.url));
const breakdownCss = readFileSync(resolve(breakdownDir, 'breakdown.css'), 'utf8');
const typographyCss = readFileSync(resolve(breakdownDir, '../../theme/typography.css'), 'utf8');
const playerCss = readFileSync(resolve(breakdownDir, '../../features/anime/player/player.css'), 'utf8');

const t = createTranslator('zh-CN');
const EXPL = explanationFor('食べてんじゃねぇよ！', 'zh-CN');

function Harness({
  explanation,
  initial,
  onFollowUp,
}: {
  readonly explanation: SentenceExplanation;
  readonly initial?: number;
  readonly onFollowUp?: (q: string) => void;
}) {
  const [focus, setFocus] = useState<number | undefined>(initial);
  return (
    <>
      <output data-testid="focus">{focus ?? ''}</output>
      <AiBreakdownPanel
        explanation={explanation}
        focusCharIndex={focus}
        onFocusChange={setFocus}
        {...(onFollowUp ? { onFollowUp } : {})}
        t={t}
      />
    </>
  );
}

const sentence = (): HTMLElement => screen.getByTestId('breakdown-sentence');

describe('AiBreakdownPanel – bidirectional chunk highlight', () => {
  beforeEach(resetStores);

  it('fixture sanity: chunk spans index the verbatim sentence', () => {
    expect(EXPL.chunks.map((c) => EXPL.sentence.slice(c.charSpan[0], c.charSpan[1]))).toEqual(['食べ', 'てんじゃねぇ', 'よ']);
    expect(EXPL.chunks[1]?.spokenEvolution?.derivation).toContain('ているのではない');
  });

  it('sentence char click → highlights the owning chunk card (and its span)', () => {
    render(<Harness explanation={EXPL} />);
    fireEvent.click(glyphAt(sentence(), 4)); // じ inside てんじゃねぇ [2,8)
    expect(screen.getByTestId('focus').textContent).toBe('4');
    expect(screen.getByTestId('chunk-c1')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('chunk-c0')).not.toHaveAttribute('aria-current');
    expect(glyphAt(sentence(), 2)).toHaveClass('is-hl');
    expect(glyphAt(sentence(), 7)).toHaveClass('is-hl');
    expect(glyphAt(sentence(), 1)).not.toHaveClass('is-hl');
    // Textbook form + spoken evolution shown on the card with monochrome SVG icons (no color emojis)
    const c1 = screen.getByTestId('chunk-c1');
    expect(c1.textContent).toContain('ているのではない');
    expect(c1.querySelector('.k-chunk-card__textbook svg.k-icon')).not.toBeNull();
    expect(c1.querySelector('.k-chunk-card__spoken svg.k-icon')).not.toBeNull();
    expect(c1.textContent).not.toMatch(/[\p{Extended_Pictographic}]/u);
    const spoken = c1.querySelector('.k-chunk-card__spoken');
    expect(spoken).not.toBeNull();
    const formalityMeter = spoken?.querySelector('.k-chunk-card__spoken-head [role="meter"].k-formality');
    expect(formalityMeter).not.toBeNull();
    expect(formalityMeter).toHaveTextContent('正式度 10%');
    expect(formalityMeter).toHaveAttribute('aria-valuenow', '10');
    expect(formalityMeter).toHaveAttribute('aria-valuemin', '0');
    expect(formalityMeter).toHaveAttribute('aria-valuemax', '100');
    // Legacy unlabeled bottom progress track (which looked like a stray horizontal scrollbar) is gone.
    expect(spoken?.querySelector('.k-formality__bar')).toBeNull();
  });

  it('spoken evolution formality pill clamps out-of-range values and omits when absent', () => {
    const custom: SentenceExplanation = {
      ...EXPL,
      chunks: EXPL.chunks.map((c, idx) =>
        idx === 1 && c.spokenEvolution
          ? { ...c, spokenEvolution: { ...c.spokenEvolution, formality: 1.4 } }
          : idx === 2
            ? {
                ...c,
                textbookForm: 'ですよ',
                spokenEvolution: { kind: '省略', derivation: 'ですよ → よ' },
              }
            : c,
      ),
    };
    render(<Harness explanation={custom} />);
    const c1Meter = screen.getByTestId('chunk-c1').querySelector('[role="meter"].k-formality');
    expect(c1Meter).toHaveTextContent('正式度 100%');
    expect(c1Meter).toHaveAttribute('aria-valuenow', '100');
    expect(screen.getByTestId('chunk-c2').querySelector('.k-formality')).toBeNull();
  });

  it('chunk card click → reverse-highlights the span in the sentence', () => {
    render(<Harness explanation={EXPL} />);
    fireEvent.click(screen.getByTestId('chunk-c2'));
    expect(screen.getByTestId('focus').textContent).toBe('8');
    expect(glyphAt(sentence(), 8)).toHaveClass('is-hl', 'is-hl-start', 'is-hl-end');
    expect(glyphAt(sentence(), 4)).not.toHaveClass('is-hl');
    expect(screen.getByTestId('chunk-c2')).toHaveAttribute('aria-current', 'true');
  });

  it('switching characters within the same sentence is synchronous (0 ms)', () => {
    render(<Harness explanation={EXPL} initial={0} />);
    expect(screen.getByTestId('chunk-c0')).toHaveAttribute('aria-current', 'true');
    // No awaiting: the very next assertion after the click must already see the change.
    act(() => {
      fireEvent.click(glyphAt(sentence(), 6));
    });
    expect(screen.getByTestId('chunk-c1')).toHaveAttribute('aria-current', 'true');
  });

  it('punctuation between/after chunks resolves to the nearest chunk (right, else left)', () => {
    render(<Harness explanation={EXPL} />);
    fireEvent.click(glyphAt(sentence(), 9)); // ！ after the last chunk
    expect(screen.getByTestId('chunk-c2')).toHaveAttribute('aria-current', 'true');
  });

  it('unified 0-tab flow: renders inline vocab & grammar on active chunk, clickable lemma chips on inactive chunks, and 1-tap chip expansion', () => {
    render(<Harness explanation={EXPL} initial={3} />);
    // Zero tabs in unified flow.
    expect(screen.queryAllByRole('tab')).toHaveLength(0);

    // Active chunk (c1) expands compact VocabItem and displays inline grammar.
    const activeVocab = screen.getByTestId('chunk-vocab-v1');
    expect(activeVocab).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('chunk-grammar-g0')).toHaveTextContent('〜ているのではない · N3');
    expect(screen.getByTestId('chunk-grammar-g0').querySelector('svg.k-icon')).not.toBeNull();
    expect(screen.queryByTestId('chunk-vocab-chip-v1')).toBeNull();

    // Inactive chunks (c0, c2) collapse vocab to clickable lemma chips.
    expect(screen.queryByTestId('chunk-vocab-v0')).toBeNull();
    const chip0 = screen.getByTestId('chunk-vocab-chip-v0');
    expect(chip0).toHaveTextContent('食べる');
    expect(screen.getByTestId('chunk-vocab-chip-v2')).toHaveTextContent('よ');

    // Clicking an inactive chunk's lemma chip focuses that word and expands its VocabItem in 1 tap.
    fireEvent.click(chip0);
    expect(screen.getByTestId('focus').textContent).toBe('0');
    expect(screen.getByTestId('chunk-c0')).toHaveAttribute('aria-current', 'true');
    const expandedV0 = screen.getByTestId('chunk-vocab-v0');
    expect(expandedV0).toHaveAttribute('aria-current', 'true');
    // Unreliable model pitch accent is intentionally not rendered without local dictionary enrichment.
    expect(expandedV0.textContent).not.toContain('②');
    expect(expandedV0.querySelector('.k-vocab__pitch')).toBeNull();
    // Previously active c1 collapses back to a lemma chip.
    expect(screen.getByTestId('chunk-vocab-chip-v1')).toBeInTheDocument();
  });

  it('renders chunk.grammarPattern chip and deduplicates against legacy grammar[]', () => {
    const withPattern: SentenceExplanation = {
      ...EXPL,
      grammar: [{ id: 'g0', pattern: '〜ているのではない', chunkIds: ['c1'], explanation: '否定说明语气', jlpt: 'N3' }],
      chunks: EXPL.chunks.map((c, idx) =>
        idx === 0
          ? { ...c, grammarPattern: '〜てみる' }
          : idx === 1
            ? { ...c, grammarPattern: '~ているのではない' }
            : c,
      ),
    };
    render(<Harness explanation={withPattern} />);
    expect(screen.getByTestId('chunk-grammar-pattern-c0')).toHaveTextContent('〜てみる');
    expect(screen.getByTestId('chunk-grammar-pattern-c0').querySelector('svg.k-icon')).not.toBeNull();
    // c1's grammarPattern matches legacy g0.pattern (modulo tilde variant) -> deduplicated.
    expect(screen.getByTestId('chunk-grammar-g0')).toHaveTextContent('〜ているのではない · N3');
    expect(screen.queryByTestId('chunk-grammar-pattern-c1')).toBeNull();
  });

  it('partitionVocabByChunk guarantees 0 dropped vocab across all 4 tiers and renders orphans in breakdown-orphan-vocab', () => {
    for (const spec of CANNED_SPECS) {
      const expl = explanationFor(spec.sentence, 'zh-CN');
      const { byChunk, orphans } = partitionVocabByChunk(expl);
      const seen = [...Array.from(byChunk.values()).flat(), ...orphans].map((v) => v.id);
      expect(new Set(seen).size).toBe(expl.vocab.length);
      expect(orphans).toHaveLength(0);
    }

    // Synthetic explanation exercising Step 2 (containment), Step 2b (partial overlap), and Step 3 (orphan vocab + unlinked grammar).
    const baseVocab = EXPL.vocab[0]!;
    const synthetic: SentenceExplanation = {
      ...EXPL,
      chunks: EXPL.chunks.map((c) => ({ ...c, vocabIds: [] })), // clear explicit vocabIds to exercise fallbacks
      vocab: [
        { ...baseVocab, id: 'v_contain', surface: '食べ', lemma: '食べる', charSpan: [0, 2] }, // contained in c0 [0,2)
        { ...baseVocab, id: 'v_straddle', surface: '食べてん', lemma: '食べてん', charSpan: [1, 4] }, // straddles c0 [0,2) & c1 [2,8) -> c0
        { ...baseVocab, id: 'v_orphan', surface: '慣用句', lemma: '慣用句', meaning: '未对齐惯用语', charSpan: [0, 0], alignment: 'unaligned' },
      ],
      grammar: [{ id: 'g_orphan', pattern: '〜っけ', chunkIds: [], explanation: '回想确认终助词' }],
    };
    const { byChunk, orphans } = partitionVocabByChunk(synthetic);
    expect(byChunk.get('c0')?.map((v) => v.id)).toEqual(['v_contain', 'v_straddle']);
    expect(orphans.map((v) => v.id)).toEqual(['v_orphan']);

    render(<Harness explanation={synthetic} initial={0} />);
    expect(screen.getByTestId('chunk-vocab-v_contain')).toBeInTheDocument();
    expect(screen.getByTestId('chunk-vocab-v_straddle')).toBeInTheDocument();
    const orphanSection = screen.getByTestId('breakdown-orphan-vocab');
    expect(orphanSection).toHaveTextContent('未对齐惯用语');
    expect(orphanSection).toHaveTextContent('〜っけ');
    expect(orphanSection.querySelector('.k-chunk-card__evo-tag--grammar svg.k-icon')).not.toBeNull();
  });

  it('horizontal chunkSwipe switches active chunks while respecting -1 initial state, viewport edges, and exclusions', () => {
    render(<Harness explanation={EXPL} onFollowUp={() => {}} />);
    const panel = screen.getByTestId('ai-breakdown-panel');
    expect(panel).toHaveAttribute('data-no-tab-swipe');

    const swipe = (target: Element, x0: number, y0: number, x1: number, y1: number) => {
      fireEvent.touchStart(target, { touches: [{ clientX: x0, clientY: y0 }] });
      fireEvent.touchEnd(target, { changedTouches: [{ clientX: x1, clientY: y1 }] });
    };

    // From unfocused (-1), swipe right -> last chunk (c2).
    swipe(panel, 180, 240, 250, 244);
    expect(screen.getByTestId('chunk-c2')).toHaveAttribute('aria-current', 'true');

    // Swipe right -> previous chunk (c1), then (c0), then clamped at c0.
    swipe(panel, 180, 240, 250, 242);
    expect(screen.getByTestId('chunk-c1')).toHaveAttribute('aria-current', 'true');
    swipe(panel, 180, 240, 250, 242);
    expect(screen.getByTestId('chunk-c0')).toHaveAttribute('aria-current', 'true');
    swipe(panel, 180, 240, 250, 242);
    expect(screen.getByTestId('chunk-c0')).toHaveAttribute('aria-current', 'true');

    // Swipe left -> next chunk (c1).
    swipe(panel, 240, 240, 160, 244);
    expect(screen.getByTestId('chunk-c1')).toHaveAttribute('aria-current', 'true');

    // Excluded zones: viewport left edge (<= 24px), button, and vertical scroll (|dy| >= 36) do not switch chunks.
    swipe(panel, 12, 240, 100, 240);
    expect(screen.getByTestId('chunk-c1')).toHaveAttribute('aria-current', 'true');
    const ttsBtn = screen.getByTestId('breakdown-tts-sentence');
    swipe(ttsBtn, 200, 240, 120, 240);
    expect(screen.getByTestId('chunk-c1')).toHaveAttribute('aria-current', 'true');
    swipe(panel, 220, 240, 140, 290);
    expect(screen.getByTestId('chunk-c1')).toHaveAttribute('aria-current', 'true');
  });

  it('deriveSelection: no focus → nothing highlighted', () => {
    expect(deriveSelection(EXPL, undefined).activeChunk).toBeUndefined();
    expect(deriveSelection(EXPL, undefined).focusWordSpan).toBeUndefined();
    expect(deriveSelection(EXPL, undefined).vocabAtFocus).toBeUndefined();
    expect(deriveSelection(EXPL, 0).activeChunk?.id).toBe('c0');
    expect(deriveSelection(EXPL, 1).focusWordSpan).toEqual([0, 2]);
    expect(deriveSelection(EXPL, 1).vocabAtFocus?.id).toBe('v0');
    expect([...deriveSelection(EXPL, 2).linkedVocabIds]).toEqual(['v1']);
  });

  it('clicking a middle character of a word highlights all glyphs of that word in the sticky header', () => {
    const bandExpl = explanationFor('バンドの女子、ひとりで全部食べたって言ってた。', 'zh-CN');
    const { unmount } = render(<Harness explanation={bandExpl} />);
    // Click 'ン' (index 1) inside 'バンド' [0, 3) → highlights 'バ', 'ン', 'ド', not 'の' (index 3).
    fireEvent.click(glyphAt(sentence(), 1));
    expect(glyphAt(sentence(), 0)).toHaveClass('is-focus', 'is-focus-start');
    expect(glyphAt(sentence(), 1)).toHaveClass('is-focus');
    expect(glyphAt(sentence(), 2)).toHaveClass('is-focus', 'is-focus-end');
    expect(glyphAt(sentence(), 3)).not.toHaveClass('is-focus');

    // Click '子' (index 5) inside '女子' [4, 6) → highlights both '女' and '子'.
    fireEvent.click(glyphAt(sentence(), 5));
    expect(glyphAt(sentence(), 3)).not.toHaveClass('is-focus');
    expect(glyphAt(sentence(), 4)).toHaveClass('is-focus', 'is-focus-start');
    expect(glyphAt(sentence(), 5)).toHaveClass('is-focus', 'is-focus-end');
    expect(glyphAt(sentence(), 6)).not.toHaveClass('is-focus');

    // Click 'べ' (index 14) inside '食べた' [13, 16) → highlights '食', 'べ', 'た'.
    fireEvent.click(glyphAt(sentence(), 14));
    expect(glyphAt(sentence(), 13)).toHaveClass('is-focus', 'is-focus-start');
    expect(glyphAt(sentence(), 14)).toHaveClass('is-focus');
    expect(glyphAt(sentence(), 15)).toHaveClass('is-focus', 'is-focus-end');
    expect(glyphAt(sentence(), 16)).not.toHaveClass('is-focus');
    unmount();

    // Katakana compound ("ライブハウス") stays highlighted as one full 6-kana word even if AI vocab split it.
    const livehouseExpl = explanationFor('下北沢のライブハウスで演奏した。', 'zh-CN');
    render(<Harness explanation={livehouseExpl} />);
    fireEvent.click(glyphAt(sentence(), 7)); // 'ハ' inside 'ライブハウス' [4, 10)
    expect(glyphAt(sentence(), 3)).not.toHaveClass('is-focus'); // 'の'
    for (let i = 4; i < 10; i++) {
      expect(glyphAt(sentence(), i)).toHaveClass('is-focus');
    }
    expect(glyphAt(sentence(), 4)).toHaveClass('is-focus-start');
    expect(glyphAt(sentence(), 9)).toHaveClass('is-focus-end');
    expect(glyphAt(sentence(), 10)).not.toHaveClass('is-focus'); // 'で'
  });

  it('renders manga bubble crop preview, cultural note card, audio slice replay, and conditional TTS / cache meta cleanup', () => {
    let replayed = false;
    const withCultural: SentenceExplanation = {
      ...EXPL,
      fromCache: true,
      culturalNote: '下北沢（しもきたざわ）是东京著名的独立摇滚与 Livehouse 圣地。',
    };
    const { container, rerender } = render(
      <AiBreakdownPanel
        explanation={withCultural}
        focusCharIndex={0}
        onFocusChange={() => {}}
        onReplayAudio={() => {
          replayed = true;
        }}
        bubblePreview={{
          imageUrl: '/page-1.jpg',
          pageWidth: 800,
          pageHeight: 1200,
          rect: { left: 100, top: 200, right: 260, bottom: 420 },
        }}
        t={t}
      />,
    );
    expect(screen.getByTestId('breakdown-bubble-crop')).toBeInTheDocument();
    expect(screen.getByTestId('breakdown-cultural-note')).toHaveTextContent('下北沢');
    // Cached tag is dropped from the meta row even when explanation.fromCache is true.
    expect(container.querySelector('.k-tag--muted')).toBeNull();
    expect(screen.queryByText(t('breakdown.fromCache'))).toBeNull();
    // Subtitle audio available: slow audio uses monochrome SVG + "慢放" and TTS button is hidden.
    const slowBtn = screen.getByTestId('breakdown-slow-audio');
    expect(slowBtn).toHaveTextContent('慢放');
    expect(slowBtn.querySelector('svg.k-icon')).not.toBeNull();
    expect(screen.queryByTestId('breakdown-tts-sentence')).toBeNull();
    fireEvent.click(screen.getByTestId('breakdown-replay-audio'));
    expect(replayed).toBe(true);

    // Manga / manual sentence without source audio: monochrome SVG + "朗读" TTS pill is rendered.
    rerender(<AiBreakdownPanel explanation={withCultural} focusCharIndex={0} onFocusChange={() => {}} t={t} />);
    const ttsBtn = screen.getByTestId('breakdown-tts-sentence');
    expect(ttsBtn).toHaveTextContent('朗读');
    expect(ttsBtn.querySelector('svg.k-icon')).not.toBeNull();
  });

  it('copy sentence shows copied icon state + snackbar, falls back to execCommand when restricted, and surfaces error on total failure', async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    try {
      // 1. Primary clipboard API succeeds
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      render(<Harness explanation={EXPL} />);

      const copyBtn = screen.getByTestId('breakdown-copy-sentence');
      expect(copyBtn).toHaveAttribute('data-copy-state', 'idle');
      await act(async () => {
        fireEvent.click(copyBtn);
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith(EXPL.sentence);
      expect(copyBtn).toHaveAttribute('data-copy-state', 'copied');
      expect(copyBtn).toHaveAttribute('aria-label', '已复制原句');
      expect(useSnackbarStore.getState().queue.at(-1)).toMatchObject({ text: '已复制原句', tone: 'info' });

      // 2. Clipboard API rejects -> falls back to execCommand('copy') and succeeds
      useSnackbarStore.getState().reset();
      writeText.mockRejectedValueOnce(new DOMException('Restricted', 'NotAllowedError'));
      const execCommand = vi.fn(() => true);
      Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });

      await act(async () => {
        fireEvent.click(copyBtn);
        await Promise.resolve();
      });
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(copyBtn).toHaveAttribute('data-copy-state', 'copied');
      expect(useSnackbarStore.getState().queue.at(-1)).toMatchObject({ text: '已复制原句', tone: 'info' });

      // 3. Both Clipboard API and execCommand fail -> shows failed icon state + error snackbar
      useSnackbarStore.getState().reset();
      writeText.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
      execCommand.mockReturnValueOnce(false);

      await act(async () => {
        fireEvent.click(copyBtn);
        await Promise.resolve();
      });
      expect(copyBtn).toHaveAttribute('data-copy-state', 'failed');
      expect(copyBtn).toHaveAttribute('aria-label', '复制失败，请手动复制');
      expect(useSnackbarStore.getState().queue.at(-1)).toMatchObject({ text: '复制失败，请手动复制', tone: 'error' });
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
      if (originalExecCommand) Object.defineProperty(document, 'execCommand', originalExecCommand);
      else Reflect.deleteProperty(document, 'execCommand');
    }
  });
});

describe('AiBreakdownPanel – compaction, notices, shadowing', () => {
  beforeEach(resetStores);
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('drops reading lines equal to the surface and textbook rows equal to the surface', () => {
    render(<AiBreakdownPanel explanation={EXPL} focusCharIndex={undefined} onFocusChange={() => {}} t={t} />);
    // 食べ → たべ differs: shown. てんじゃねぇ / よ are pure kana: hidden.
    expect(screen.getByTestId('chunk-reading-c0')).toHaveTextContent('たべ');
    expect(screen.queryByTestId('chunk-reading-c1')).toBeNull();
    expect(screen.queryByTestId('chunk-reading-c2')).toBeNull();
    // c1 keeps its textbook row (ているのではない ≠ てんじゃねぇ); c2 (よ = よ, no evolution) loses it.
    expect(screen.getByTestId('chunk-c1').querySelector('.k-chunk-card__textbook svg.k-icon')).not.toBeNull();
    expect(screen.getByTestId('chunk-c2').querySelector('.k-chunk-card__textbook')).toBeNull();
  });

  it('shows romaji only with settings.anime.showRomaji', () => {
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, anime: { ...DEFAULT_SETTINGS.anime, showRomaji: true } } });
    render(<AiBreakdownPanel explanation={EXPL} focusCharIndex={undefined} onFocusChange={() => {}} t={t} />);
    expect(screen.getByTestId('chunk-reading-c0')).toHaveTextContent('tabe');
    expect(screen.getByTestId('chunk-reading-c1')).toHaveTextContent('tenjanee');
    expect(kanaToRomaji('ちょっと')).toBe('chotto');
    expect(kanaToRomaji('きょう')).toBe('kyou');
    expect(kanaToRomaji('ラーメン')).toBe('raamen');
    expect(kanaToRomaji('食')).toBe('');
  });

  it('renders omitted ghost chips, the dialogue-relation banner and a neutral degraded notice', () => {
    const onRegenerate = vi.fn();
    const rich: SentenceExplanation = {
      ...EXPL,
      omitted: [{ text: '私は', role: '省略主语' }, { text: ' ' }],
      dialogueRelation: '湊在责备ことり，语气由随意转为强硬。',
      degraded: true,
    };
    render(<AiBreakdownPanel explanation={rich} focusCharIndex={0} onFocusChange={() => {}} onRegenerate={onRegenerate} t={t} />);
    const omitted = screen.getByTestId('breakdown-omitted');
    expect(omitted.querySelectorAll('.k-breakdown__ghost-chip')).toHaveLength(1);
    expect(omitted).toHaveTextContent('（省略：私は · 省略主语）');
    expect(screen.getByTestId('breakdown-dialogue-relation')).toHaveTextContent('句间关系与语体');
    expect(screen.getByTestId('breakdown-degraded')).toHaveTextContent('部分词块未通过原文对齐校验，已自动过滤');
    fireEvent.click(screen.getByTestId('breakdown-degraded-regenerate'));
    expect(onRegenerate).toHaveBeenCalledTimes(1);
  });

  it('no omitted / relation / degraded blocks when absent', () => {
    render(<AiBreakdownPanel explanation={EXPL} focusCharIndex={0} onFocusChange={() => {}} t={t} />);
    expect(screen.queryByTestId('breakdown-omitted')).toBeNull();
    expect(screen.queryByTestId('breakdown-dialogue-relation')).toBeNull();
    expect(screen.queryByTestId('breakdown-degraded')).toBeNull();
  });

  it('🐢 replays at 0.75×; 🗣 跟读 plays, pauses 1.2× the slice with a countdown, then replays', () => {
    vi.useFakeTimers();
    const onReplayAudio = vi.fn();
    render(<AiBreakdownPanel explanation={EXPL} focusCharIndex={0} onFocusChange={() => {}} onReplayAudio={onReplayAudio} audioDurationMs={2000} t={t} />);
    fireEvent.click(screen.getByTestId('breakdown-replay-audio'));
    expect(onReplayAudio).toHaveBeenLastCalledWith();
    fireEvent.click(screen.getByTestId('breakdown-slow-audio'));
    expect(onReplayAudio).toHaveBeenLastCalledWith(0.75);
    onReplayAudio.mockClear();

    const shadow = screen.getByTestId('breakdown-shadow-audio');
    expect(shadow).toHaveTextContent('跟读');
    expect(shadow.querySelector('svg.k-icon')).not.toBeNull();
    fireEvent.click(shadow);
    expect(onReplayAudio).toHaveBeenCalledTimes(1);
    expect(onReplayAudio).toHaveBeenLastCalledWith(1);
    expect(shadow).toHaveAttribute('data-phase', 'listen');
    act(() => void vi.advanceTimersByTime(2300)); // slice (2000) + padding
    expect(shadow).toHaveAttribute('data-phase', 'speak');
    expect(shadow).toHaveTextContent('请跟读… 3s'); // ceil(2.4 s)
    act(() => void vi.advanceTimersByTime(1000));
    expect(shadow).toHaveTextContent('请跟读… 2s');
    expect(onReplayAudio).toHaveBeenCalledTimes(1);
    act(() => void vi.advanceTimersByTime(1400)); // pause = 2400 ms total
    expect(onReplayAudio).toHaveBeenCalledTimes(2);
    expect(shadow).toHaveAttribute('data-phase', 'compare');
    act(() => void vi.advanceTimersByTime(2300));
    expect(shadow).toHaveAttribute('data-phase', 'idle');
    expect(shadow).toHaveTextContent('跟读');
  });

  it('opens at scrollTop 0 when the first chunk is focused', () => {
    const scroller = document.createElement('div');
    scroller.style.overflowY = 'auto';
    document.body.appendChild(scroller);
    const set = vi.fn();
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => 0, set });
    render(<AiBreakdownPanel explanation={EXPL} focusCharIndex={0} onFocusChange={() => {}} onFollowUp={() => {}} t={t} />, { container: scroller });
    expect(set).toHaveBeenCalledWith(0);
    scroller.remove();
  });

  describe('chunk #0 never scrollIntoView (v0.1.44 sticky-header clipping)', () => {
    let scrolled: Element[] = [];
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    beforeEach(() => {
      scrolled = [];
      Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
        scrolled.push(this);
      });
    });
    afterEach(() => {
      Element.prototype.scrollIntoView = originalScrollIntoView;
      document.querySelectorAll('[data-test-scroller]').forEach((el) => el.remove());
    });
    const makeScroller = (): HTMLDivElement => {
      const scroller = document.createElement('div');
      scroller.style.overflowY = 'auto';
      scroller.setAttribute('data-test-scroller', '');
      document.body.appendChild(scroller);
      return scroller;
    };
    const scrolledChunkIds = (): (string | null)[] => scrolled.map((el) => el.getAttribute('data-chunk-id'));

    it('re-activating chunk #0 after mount resets scrollTop to 0 instead of scrollIntoView', () => {
      const scroller = makeScroller();
      render(<Harness explanation={EXPL} initial={3} />, { container: scroller });
      expect(screen.getByTestId('chunk-c1')).toHaveAttribute('aria-current', 'true');
      scroller.scrollTop = 140;
      scrolled = [];
      fireEvent.click(screen.getByTestId('chunk-c0'));
      expect(screen.getByTestId('chunk-c0')).toHaveAttribute('aria-current', 'true');
      expect(scrolledChunkIds()).not.toContain('c0');
      expect(scroller.scrollTop).toBe(0);
      // Later chunks still scroll themselves into view.
      fireEvent.click(screen.getByTestId('chunk-c2'));
      expect(scrolledChunkIds()).toContain('c2');
    });

    it('switching between two explanations that both use chunk id "c0" never scrollIntoView chunk #0', () => {
      const other = explanationFor('行かなきゃ', 'zh-CN');
      expect(other.id).not.toBe(EXPL.id);
      expect(other.chunks[0]?.id).toBe('c0');
      const scroller = makeScroller();
      const { rerender } = render(
        <AiBreakdownPanel explanation={EXPL} focusCharIndex={undefined} onFocusChange={() => {}} t={t} />,
        { container: scroller },
      );
      const firstCard = screen.getByTestId('chunk-c0');
      expect(firstCard).not.toHaveAttribute('aria-current');
      scroller.scrollTop = 150;
      rerender(<AiBreakdownPanel explanation={other} focusCharIndex={0} onFocusChange={() => {}} t={t} />);
      const nextCard = screen.getByTestId('chunk-c0');
      expect(nextCard).toHaveAttribute('aria-current', 'true');
      // Keyed by explanation id → a fresh card, not the previous sentence's.
      expect(nextCard).not.toBe(firstCard);
      expect(scrolledChunkIds()).not.toContain('c0');
      expect(scroller.scrollTop).toBe(0);
    });

    it('sticky sentence CSS reserves vertical furigana breathing room, bottom divider, and chunk-list top inset', () => {
      expect(breakdownCss).toMatch(
        /\.k-breakdown\s*>\s*\.k-breakdown__sentence\s*\{[^}]*padding:\s*12px\s+0\s+10px;[^}]*border-bottom:\s*1px\s+solid\s+var\(--md-sys-color-outline-variant\);/s,
      );
      expect(breakdownCss).toMatch(/\.k-breakdown\s+\.k-chunk-list\s*\{[^}]*padding-top:\s*2px;/s);
    });

    it('keeps chunk highlight as one unified capsule with horizontal spacing and subtle sub-word underline only', () => {
      expect(typographyCss).toMatch(/\.k-glyph\.is-hl-start\s*\{[^}]*padding-inline-start:[^;]+;[^}]*margin-inline-start:/s);
      expect(typographyCss).toMatch(/\.k-glyph\.is-hl-end\s*\{[^}]*padding-inline-end:[^;]+;[^}]*margin-inline-end:/s);
      expect(typographyCss).toMatch(/\.k-glyph\.is-hl\.is-focus\s*\{[^}]*text-decoration-line:\s*underline;/s);
      expect(typographyCss).not.toMatch(/\.k-glyph\.is-hl\.is-focus\s*\{[^}]*background:/s);
      expect(typographyCss).toMatch(/\.k-glyph\.is-focus:not\(\.is-hl\)\s*\{/);
      expect(typographyCss).toMatch(/\.k-glyph\.is-focus-start:not\(\.is-hl\)\s*\{/);
      expect(typographyCss).toMatch(/\.k-glyph\.is-focus-end:not\(\.is-hl\)\s*\{/);
      expect(playerCss).toMatch(/\.k-sub-line\s+\.k-glyph\.is-hl\.is-focus\s*\{[^}]*box-shadow:\s*none;/s);
      expect(playerCss).toMatch(/\.k-sub-line\s+\.k-glyph\.is-focus:not\(\.is-hl\)\s*\{/);
    });

    it('computeAlignedChunkScrollTop prevents half-sliced preceding cards and adapts to sticky header height', () => {
      // Mirrors 1280x800 desktop SideSheet when c0 collapses and c1 expands (stickyHeight = 73.4).
      const cards = [
        { top: 221.4, bottom: 395.6 },
        { top: 405.6, bottom: 866.4 },
        { top: 876.4, bottom: 1009.6 },
      ];
      const beforeFirstCard = { top: 85.4, bottom: 207.4 };

      // When scrolled at 309 (c0 partially sliced across stickyHeight 73.4), snaps cleanly to c1 (324)
      // so c0.bottom (395.6 - 324 = 71.6) sits fully above the sticky divider and c1.top (81.6) has breathing room.
      const snappedFromClip = computeAlignedChunkScrollTop({
        cards,
        beforeFirstCard,
        targetIndex: 1,
        currentScrollTop: 309,
        viewportHeight: 731,
        maxScrollTop: 566,
        stickyHeight: 73.4,
      });
      expect(snappedFromClip).toBe(324);
      expect(cards[0]!.bottom - snappedFromClip!).toBeLessThanOrEqual(73.4);
      expect(cards[1]!.top - snappedFromClip!).toBeGreaterThanOrEqual(8);

      // When c0 + c1 both fit cleanly below the sticky divider, keeps c0 fully visible without clipping beforeFirstCard.
      const compactCards = [
        { top: 221.4, bottom: 340 },
        { top: 350, bottom: 620 },
        { top: 630, bottom: 760 },
      ];
      const keepPrev = computeAlignedChunkScrollTop({
        cards: compactCards,
        beforeFirstCard,
        targetIndex: 1,
        currentScrollTop: 0,
        viewportHeight: 600,
        maxScrollTop: 400,
        stickyHeight: 73.4,
      });
      expect(keepPrev).toBe(136);
      expect(beforeFirstCard.bottom - keepPrev!).toBeLessThanOrEqual(73.4);
      expect(compactCards[0]!.top - keepPrev!).toBeGreaterThanOrEqual(73.4 + 10);

      // When target fits at scrollTop = 0, preserves scrollTop = 0 (returns null if already at 0).
      expect(
        computeAlignedChunkScrollTop({
          cards: compactCards,
          beforeFirstCard,
          targetIndex: 1,
          currentScrollTop: 0,
          viewportHeight: 731,
          maxScrollTop: 400,
          stickyHeight: 73.4,
        }),
      ).toBeNull();

      // Multi-line sticky sentence (stickyHeight = 124) with a card taller than the remaining viewport
      // aligns the active card's top cleanly below the 124px sticky header.
      const tallSnapped = computeAlignedChunkScrollTop({
        cards: [
          { top: 260, bottom: 420 },
          { top: 430, bottom: 980 },
        ],
        beforeFirstCard: { top: 136, bottom: 246 },
        targetIndex: 1,
        currentScrollTop: 0,
        viewportHeight: 500,
        maxScrollTop: 600,
        stickyHeight: 124,
      });
      expect(tallSnapped).toBe(297);
      expect(430 - tallSnapped!).toBeGreaterThanOrEqual(124 + 8);
      expect(420 - tallSnapped!).toBeLessThanOrEqual(124);
    });

    it('aligns scroller.scrollTop directly in DOM when real layout metrics are present', () => {
      const scroller = makeScroller();
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 731 });
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1297 });
      Object.defineProperty(scroller, 'clientTop', { configurable: true, value: 0 });
      scroller.getBoundingClientRect = () => new DOMRect(0, 69, 439, 731);

      render(<Harness explanation={EXPL} initial={0} />, { container: scroller });

      const sentenceEl = screen.getByTestId('breakdown-sentence');
      sentenceEl.style.position = 'sticky';
      const blockEl = scroller.querySelector<HTMLElement>('.k-breakdown__sentence-block')!;
      const c0 = screen.getByTestId('chunk-c0');
      const c1 = screen.getByTestId('chunk-c1');
      const c2 = screen.getByTestId('chunk-c2');

      // Simulate scrollTop = 309 where c0 is stranded half-sliced under the 73.4px sticky sentence.
      scroller.scrollTop = 309;
      sentenceEl.getBoundingClientRect = () => new DOMRect(0, 69, 391, 73.4);
      blockEl.getBoundingClientRect = () => new DOMRect(0, 69 + 85.4 - scroller.scrollTop, 391, 122);
      c0.getBoundingClientRect = () => new DOMRect(0, 69 + 221.4 - scroller.scrollTop, 391, 174.2);
      c1.getBoundingClientRect = () => new DOMRect(0, 69 + 405.6 - scroller.scrollTop, 391, 460.8);
      c2.getBoundingClientRect = () => new DOMRect(0, 69 + 876.4 - scroller.scrollTop, 391, 133.2);

      fireEvent.click(c1);
      expect(c1).toHaveAttribute('aria-current', 'true');
      expect(scroller.scrollTop).toBe(324);
      expect(scrolledChunkIds()).not.toContain('c1');
    });
  });
});

describe('FollowUpThread', () => {
  beforeEach(resetStores);
  afterEach(() => vi.restoreAllMocks());
  const msg = (id: string, role: 'user' | 'model', text: string): FollowUpMessage => ({ id, role, text, createdAt: 0 }) as FollowUpMessage;

  it('never scrolls on mount or when a persisted thread is restored; follows only after the user asks', () => {
    const scroll = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    const onAsk = vi.fn();
    const { rerender } = render(<FollowUpThread thread={[]} pending={false} onAsk={onAsk} t={t} />);
    expect(scroll).not.toHaveBeenCalled();
    // Thread restored asynchronously after open → still no scroll.
    rerender(<FollowUpThread thread={[msg('a', 'user', 'q'), msg('b', 'model', 'a')]} pending={false} onAsk={onAsk} t={t} />);
    expect(scroll).not.toHaveBeenCalled();
    // User asks → follow the answer.
    fireEvent.click(screen.getAllByRole('button').find((b) => b.classList.contains('k-chip')) ?? screen.getAllByRole('button')[0]!);
    expect(onAsk).toHaveBeenCalledTimes(1);
    rerender(<FollowUpThread thread={[msg('a', 'user', 'q'), msg('b', 'model', 'a'), msg('c', 'user', 'q2')]} pending streamingText="…" onAsk={onAsk} t={t} />);
    expect(scroll).toHaveBeenCalled();
    Element.prototype.scrollIntoView = original;
  });

  it('renderLight: bullets become a list and code inside bold has no raw markers', () => {
    const { container } = render(<div>{renderLight('要点：\n* **`てる`** 是 `ている` 的缩约\n- 第二点\n普通行')}</div>);
    const items = container.querySelectorAll('ul.k-md-list > li');
    expect(items).toHaveLength(2);
    expect(items[0]?.querySelector('strong > code')?.textContent).toBe('てる');
    expect(container.textContent).not.toMatch(/[`*]/);
    expect(items[1]?.textContent).toBe('第二点');
    expect(container.textContent).toContain('普通行');
  });

  it('resets unsent draft and scroll-follow state when contextKey changes without remounting', () => {
    const scroll = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      const onAsk = vi.fn();
      const { rerender } = render(<FollowUpThread contextKey="bubble-1" thread={[]} pending={false} onAsk={onAsk} t={t} />);

      // User asks a question on bubble-1 (arming scroll-follow), then types an unsent draft.
      const input = screen.getByLabelText(t('followup.placeholder'));
      fireEvent.change(input, { target: { value: '气泡1的追问' } });
      fireEvent.submit(input.closest('form')!);
      expect(onAsk).toHaveBeenCalledWith('气泡1的追问');

      fireEvent.change(input, { target: { value: '气泡1未发送的草稿' } });
      expect(input).toHaveValue('气泡1未发送的草稿');
      scroll.mockClear();

      // Switching contextKey to bubble-2 clears draft & disarms scroll-follow even if bubble-2 restores a persisted thread.
      rerender(
        <FollowUpThread
          contextKey="bubble-2"
          thread={[msg('a', 'user', 'q'), msg('b', 'model', 'a')]}
          pending={false}
          onAsk={onAsk}
          t={t}
        />,
      );
      expect(screen.getByLabelText(t('followup.placeholder'))).toHaveValue('');
      expect(scroll).not.toHaveBeenCalled();

      // Async thread restoration for bubble-2 still must not auto-scroll before user asks on bubble-2.
      rerender(
        <FollowUpThread
          contextKey="bubble-2"
          thread={[msg('a', 'user', 'q'), msg('b', 'model', 'a'), msg('c', 'model', 'a2')]}
          pending={false}
          onAsk={onAsk}
          t={t}
        />,
      );
      expect(scroll).not.toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('AiBreakdownPanel resets follow-up draft & scroll-follow on sentence switch while preserving draft on same-sentence clicks', () => {
    const scroll = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      const bubble1 = explanationFor('こんばんは、星屑ラジオの時間です。', 'zh-CN');
      const bubble2 = explanationFor('今夜も眠れないあなたに。', 'zh-CN');
      const onFollowUp = vi.fn();
      const { rerender } = render(
        <AiBreakdownPanel explanation={bubble1} focusCharIndex={0} onFocusChange={() => {}} onFollowUp={onFollowUp} thread={[]} t={t} />,
      );

      // Ask once on bubble1 (arming scroll-follow), then leave an unsent draft.
      const input1 = screen.getByLabelText(t('followup.placeholder'));
      fireEvent.change(input1, { target: { value: '第一次追问' } });
      fireEvent.submit(input1.closest('form')!);
      fireEvent.change(input1, { target: { value: '气泡1未发送的草稿' } });
      expect(input1).toHaveValue('气泡1未发送的草稿');

      // Moving focus within the SAME sentence keeps the user's draft intact.
      rerender(
        <AiBreakdownPanel explanation={bubble1} focusCharIndex={4} onFocusChange={() => {}} onFollowUp={onFollowUp} thread={[]} t={t} />,
      );
      expect(screen.getByLabelText(t('followup.placeholder'))).toHaveValue('气泡1未发送的草稿');
      scroll.mockClear();

      // Switching directly to bubble2 (as raw manga BubbleSelectTool does via store.show) clears draft and disarms scroll-follow.
      rerender(
        <AiBreakdownPanel
          explanation={bubble2}
          focusCharIndex={0}
          onFocusChange={() => {}}
          onFollowUp={onFollowUp}
          thread={[msg('m1', 'user', 'old'), msg('m2', 'model', 'ans')]}
          t={t}
        />,
      );
      expect(screen.getByLabelText(t('followup.placeholder'))).toHaveValue('');
      expect(scroll).not.toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('BreakdownPanel resets follow-up draft across consecutive store.show() calls even for identical text', () => {
    const host = createMockPlatformHost({ latencyMs: 0 });
    const bubble1 = explanationFor('こんばんは、星屑ラジオの時間です。', 'zh-CN');
    const bubble2 = explanationFor('今夜も眠れないあなたに。', 'zh-CN');
    const source = { kind: 'manga' as const, volumeId: 'vol-hoshikuzu-raw-1', pageIndex: 1 };

    act(() => {
      useBreakdownStore.getState().show(bubble1, source, 0);
    });
    render(
      <HostProvider host={host}>
        <BreakdownPanel />
      </HostProvider>,
    );

    const placeholder = t('followup.placeholder');
    fireEvent.change(screen.getByLabelText(placeholder), { target: { value: '气泡1未发送的草稿' } });
    expect(screen.getByLabelText(placeholder)).toHaveValue('气泡1未发送的草稿');

    // Consecutive raw bubble crop switches to bubble2 -> draft clears.
    act(() => {
      useBreakdownStore.getState().show(bubble2, source, 0);
    });
    expect(screen.getByTestId('breakdown-sentence')).toHaveTextContent(/今夜.*も眠.*れないあなたに。/);
    expect(screen.getByLabelText(placeholder)).toHaveValue('');

    // Even a new crop that OCRs the exact same text (same explanation.id) starts a fresh session with empty draft.
    fireEvent.change(screen.getByLabelText(placeholder), { target: { value: '气泡2草稿' } });
    expect(screen.getByLabelText(placeholder)).toHaveValue('气泡2草稿');
    act(() => {
      useBreakdownStore.getState().show(bubble2, source, 0);
    });
    expect(screen.getByLabelText(placeholder)).toHaveValue('');
  });
});
