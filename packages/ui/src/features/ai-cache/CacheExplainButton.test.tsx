import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithHost, resetStores } from '../../test/utils';
import { useSettingsStore } from '../../stores/settings';
import { CacheExplainButton } from './CacheExplainButton';
import { aiCacheKey, useAiCacheStore, type AiCacheJob, type AiCachePhase, type AiCacheTarget } from './useAiCacheStore';

const aiCacheCss = readFileSync(resolve(import.meta.dirname, './ai-cache.css'), 'utf8');
const mangaCss = readFileSync(resolve(import.meta.dirname, '../manga/manga.css'), 'utf8');
const playerCss = readFileSync(resolve(import.meta.dirname, '../anime/player/player.css'), 'utf8');
const themeStylesCss = readFileSync(resolve(import.meta.dirname, '../../theme/styles.css'), 'utf8');

const title = 'ぼっち・ざ・ろっく！ #1';
const target: AiCacheTarget = { kind: 'anime', episodeId: 'series-kotori-ep1', title };
const key = aiCacheKey(target);

function putJob(phase: AiCachePhase, patch: Partial<AiCacheJob> = {}): void {
  const job: AiCacheJob = {
    key,
    target,
    title,
    phase,
    totalItems: 180,
    cachedInitially: 0,
    completedItems: 42,
    failedItems: 0,
    ocrTotal: 0,
    ocrDone: 0,
    startedAt: 0,
    ...patch,
  };
  act(() => useAiCacheStore.setState({ jobs: { [key]: job } }));
}

beforeEach(resetStores);
afterEach(cleanup);

describe('CacheExplainButton variant="icon"', () => {
  it('size="small" matches <IconButton size="small">: 32px k-icon-btn--small box with a 20px glyph and no text', () => {
    renderWithHost(<CacheExplainButton target={target} variant="icon" size="small" data-testid="btn" />);
    const btn = screen.getByTestId('btn');
    expect(btn).toHaveClass('k-icon-btn', 'k-icon-btn--standard', 'k-icon-btn--small', 'k-ai-cache-icon', 'k-ai-cache-icon--small');
    expect(btn).not.toHaveClass('k-ai-cache-btn');
    expect(btn).toHaveAttribute('data-phase', 'idle');
    expect(btn).toHaveAttribute('aria-label', '缓存AI解读');
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    expect(btn.getAttribute('title')).toMatch(/^缓存AI解读 — 批量缓存/);
    expect(btn).toHaveTextContent('');
    const icon = btn.querySelector('svg.k-icon')!;
    expect(icon).toHaveAttribute('width', '20');
    expect(icon).toHaveAttribute('height', '20');
  });

  it('defaults to the medium (40px / 24px glyph) icon used by toolbars and the HUD', () => {
    renderWithHost(<CacheExplainButton target={target} variant="icon" data-testid="btn" />);
    const btn = screen.getByTestId('btn');
    expect(btn).not.toHaveClass('k-icon-btn--small');
    const icon = btn.querySelector('svg.k-icon');
    expect(icon).toHaveAttribute('width', '24');
    // Uses outlined (hollow-ring) download_for_offline glyph rather than a solid filled disc.
    const d = icon?.querySelector('path')?.getAttribute('d') ?? '';
    expect(d).toContain('m0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8z');
    // Tonal highlight fill applies only while active (and HUD white-on-scrim skips .is-active).
    expect(aiCacheCss).toMatch(/\.k-ai-cache-icon\.is-active\s*\{[^}]*background:\s*var\(--md-sys-color-secondary-container\);/s);
    expect(aiCacheCss).not.toMatch(/\.k-ai-cache-icon\.is-complete\s*\{[^}]*background:/s);
    expect(playerCss).toMatch(/\.k-hud\s+:is\(\.k-hud__top,\s*\.k-hud__bottom\)\s+\.k-icon-btn[^\n]*:not\(\.is-active\)/);
  });

  it('active (explaining): 22px progress ring + percentage badge, aria-pressed, cancel label; click cancels without bubbling', () => {
    let parentClicks = 0;
    renderWithHost(
      <div onClick={() => parentClicks++}>
        <CacheExplainButton target={target} variant="icon" size="small" data-testid="btn" />
      </div>,
    );
    putJob('explaining');
    const cancel = vi.fn();
    act(() => useAiCacheStore.setState({ cancel }));
    const btn = screen.getByTestId('btn');
    expect(btn).toHaveClass('is-active');
    expect(btn).not.toHaveClass('is-complete', 'is-error');
    expect(btn).toHaveAttribute('data-phase', 'explaining');
    expect(btn).toHaveAttribute('aria-pressed', 'true');
    expect(btn).toHaveAttribute('aria-label', '取消缓存 · 缓存中 42/180 (取消)');
    expect(btn).toHaveAttribute('title', '取消缓存 · 缓存中 42/180 (取消)');
    const ring = btn.querySelector('svg.k-circular-progress')!;
    expect(ring).toHaveAttribute('width', '22');
    expect(ring).toHaveAttribute('aria-valuenow', '23');
    expect(btn.querySelector('.k-ai-cache-icon__pct')).toHaveTextContent('23');
    fireEvent.click(btn);
    expect(parentClicks).toBe(0);
    expect(cancel).toHaveBeenCalledWith(key);
  });

  it('complete: check glyph, is-complete, `已缓存 N/N` label', () => {
    renderWithHost(<CacheExplainButton target={target} variant="icon" size="small" data-testid="btn" />);
    putJob('done', { completedItems: 180 });
    const btn = screen.getByTestId('btn');
    expect(btn).toHaveClass('is-complete');
    expect(btn).not.toHaveClass('is-active', 'is-error');
    expect(btn).toHaveAttribute('data-phase', 'done');
    expect(btn).toHaveAttribute('aria-label', '已缓存 180/180');
    expect(btn.getAttribute('title')).toMatch(/^已缓存 180\/180 — /);
    expect(btn.querySelector('svg.k-circular-progress')).toBeNull();
    expect(btn.querySelector('svg.k-icon')).toHaveAttribute('width', '20');
  });

  it('complete from the caller-provided `known` probe without a job', () => {
    renderWithHost(<CacheExplainButton target={target} variant="icon" size="small" known={{ done: 12, total: 12 }} data-testid="btn" />);
    const btn = screen.getByTestId('btn');
    expect(btn).toHaveClass('is-complete');
    expect(btn).toHaveAttribute('data-phase', 'idle');
    expect(btn).toHaveAttribute('aria-label', '已缓存 12/12');
  });

  it('error: is-error (error colour), retry label, not pressed', () => {
    renderWithHost(<CacheExplainButton target={target} variant="icon" size="small" data-testid="btn" />);
    putJob('error', { errorMessage: 'quota' });
    const btn = screen.getByTestId('btn');
    expect(btn).toHaveClass('is-error');
    expect(btn).not.toHaveClass('is-active', 'is-complete');
    expect(btn).toHaveAttribute('data-phase', 'error');
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    expect(btn).toHaveAttribute('aria-label', '缓存失败 · 点击重试');
    expect(aiCacheCss).toMatch(/\.k-ai-cache-icon\.is-error\s*\{[^}]*color:\s*var\(--md-sys-color-error\);/s);
  });

  it('compact / full variants keep their text pill (desktop & card surfaces are unchanged)', () => {
    renderWithHost(<CacheExplainButton target={target} variant="compact" size="small" data-testid="btn" />);
    const btn = screen.getByTestId('btn');
    expect(btn).toHaveClass('k-ai-cache-btn', 'k-ai-cache-btn--compact');
    expect(btn).not.toHaveClass('k-icon-btn--small');
    expect(btn).toHaveTextContent('缓存AI解读');
  });

  it('keeps MangaLibrary card cache labels untruncated and widens expanded library cards', () => {
    expect(themeStylesCss).toMatch(/\.k-shell--expanded\s+\.k-grid-cards\s*\{[^}]*minmax\(208px,\s*1fr\)/s);
    expect(mangaCss).toMatch(/\.k-volume-card\s+\.k-volume-card__cache\s*\{[^}]*white-space:\s*normal;/s);
    expect(mangaCss).toMatch(/\.k-volume-card\s+\.k-volume-card__cache\s+\.k-ai-cache-btn__label\s*\{[^}]*overflow:\s*visible;/s);
  });

  it('uses concise compact action copy in en while keeping full copy on full buttons', () => {
    act(() => {
      const s = useSettingsStore.getState().settings;
      useSettingsStore.setState({ settings: { ...s, ui: { ...s.ui, locale: 'en' } } });
    });
    renderWithHost(
      <>
        <CacheExplainButton target={target} variant="compact" data-testid="btn-compact" />
        <CacheExplainButton target={target} variant="full" data-testid="btn-full" />
      </>,
    );
    expect(screen.getByTestId('btn-compact')).toHaveTextContent('Cache AI');
    expect(screen.getByTestId('btn-full')).toHaveTextContent('Cache AI explanations');
  });
});
