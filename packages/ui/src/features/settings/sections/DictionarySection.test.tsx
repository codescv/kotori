import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { RECOMMENDED_DICT_PRESETS, findDictPreset, type DictionaryHost, type DictionaryInfo } from '@kotori/core';
import { dispatchBackNavigation } from '../../../app/routes';
import { HostProvider } from '../../../host/HostContext';
import { createMockPlatformHost, type MockHostOptions, type MockPlatformHost } from '../../../host/mock-host';
import { useDictStore } from '../../../stores/dict';
import { resetStores } from '../../../test/utils';
import { DictionarySection } from './DictionarySection';

async function setup(options: MockHostOptions = {}, openModal = false): Promise<MockPlatformHost> {
  const host = createMockPlatformHost({ latencyMs: 0, ...options });
  render(
    <HostProvider host={host}>
      <DictionarySection />
    </HostProvider>,
  );
  await waitFor(() => expect(useDictStore.getState().loaded).toBe(true));
  if (openModal) {
    fireEvent.click(screen.getByTestId('dict-manage-btn'));
    expect(screen.getByTestId('dict-manage-dialog')).toBeInTheDocument();
  }
  return host;
}

const rowIds = (): string[] => within(screen.getByTestId('dict-installed-list')).getAllByRole('listitem').map((li) => li.getAttribute('data-testid') ?? '');

describe('DictionarySection (Settings → 词典与查词)', () => {
  beforeEach(resetStores);

  it('renders a simplified card with summary + 管理词典 button only until opened', async () => {
    await setup();
    const card = screen.getByTestId('settings-dictionary-section');
    expect(card).toBeInTheDocument();
    expect(screen.getByTestId('dict-summary').textContent).toContain('已安装 3 本词典（已启用 3 本）');
    expect(screen.getByTestId('dict-manage-btn').textContent).toContain('管理词典');
    expect(screen.queryByTestId('dict-manage-dialog')).toBeNull();
    expect(screen.queryByTestId('dict-installed-list')).toBeNull();
    expect(screen.queryByTestId('dict-presets')).toBeNull();
    expect(screen.queryByTestId('dict-import-zip-btn')).toBeNull();
    expect(screen.queryByTestId('dict-install-all-presets-btn')).toBeNull();

    // Opening the dialog reveals management & download controls, and Android back closes it.
    fireEvent.click(screen.getByTestId('dict-manage-btn'));
    expect(screen.getByTestId('dict-manage-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('dict-install-all-presets-btn')).toBeInTheDocument();
    expect(screen.getByTestId('dict-import-zip-btn')).toBeInTheDocument();
    act(() => {
      expect(dispatchBackNavigation()).toBe(true);
    });
    expect(screen.queryByTestId('dict-manage-dialog')).toBeNull();
  });

  it('shows empty-state summary on the simplified card when zero dictionaries are installed', async () => {
    await setup({ dictionaries: 'empty' });
    expect(screen.getByTestId('dict-summary').textContent).toContain('尚未安装本地词典');
    expect(screen.queryByTestId('dict-installed-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('dict-manage-btn'));
    expect(screen.getByTestId('dict-installed-empty')).toBeInTheDocument();
    expect(screen.getByTestId('dict-install-all-presets-btn').textContent).toBe('一键下载全部推荐词典');
    fireEvent.click(screen.getByTestId('dict-manage-close-btn'));
    expect(screen.queryByTestId('dict-manage-dialog')).toBeNull();
  });

  it('lists installed dictionaries with kind badge, revision, counts and attribution inside the dialog', async () => {
    await setup({}, true);
    expect(rowIds()).toEqual(['dict-row-wty-ja-zh', 'dict-row-kanjium-pitch', 'dict-row-jpdb-freq']);
    expect(screen.getByTestId('dict-kind-wty-ja-zh').textContent).toBe('释义');
    expect(screen.getByTestId('dict-kind-kanjium-pitch').textContent).toBe('音高');
    expect(screen.getByTestId('dict-kind-jpdb-freq').textContent).toBe('词频');
    const wty = screen.getByTestId('dict-row-wty-ja-zh');
    expect(wty.textContent).toContain('版本 2026.10.22');
    expect(wty.textContent).toContain('187,449 词条');
    expect(wty.textContent).toContain('Wiktionary / Kaikki.org');
    expect(screen.getByTestId('dict-up-wty-ja-zh')).toBeDisabled();
    expect(screen.getByTestId('dict-down-jpdb-freq')).toBeDisabled();
  });

  it('shows every recommended preset with size, licence badge and verbatim attribution', async () => {
    await setup({}, true);
    for (const p of RECOMMENDED_DICT_PRESETS) {
      const row = screen.getByTestId(`dict-preset-${p.id}`);
      expect(row.textContent).toContain(p.sizeLabel);
      expect(screen.getByTestId(`dict-license-${p.id}`).textContent).toBe(p.license);
      expect(screen.getByTestId(`dict-attribution-${p.id}`).textContent).toContain(p.attribution);
    }
    expect(screen.getByTestId('dict-license-wty-ja-zh').textContent).toBe('CC BY-SA 4.0');
    expect(screen.getByTestId('dict-preset-install-jitendex').textContent).toBe('一键下载并导入');
    // externalOnly (JPDB): external guide + one-click import; already installed here ⇒ re-download.
    expect(screen.getByTestId('dict-preset-guide-jpdb-freq')).toBeInTheDocument();
    expect(screen.queryByTestId('dict-preset-guide-wty-ja-zh')).toBeNull();
  });

  it('one-click install all presets downloads only missing presets, or all when zero installed', async () => {
    // 1. Seeded state has 3 presets installed → downloads the 2 remaining presets.
    const host = await setup({}, true);
    const btn = screen.getByTestId('dict-install-all-presets-btn');
    expect(btn.textContent).toContain('一键下载全部推荐词典');
    expect(btn.textContent).toContain('2');
    await act(async () => {
      fireEvent.click(btn);
    });
    await waitFor(() => expect(rowIds()).toHaveLength(RECOMMENDED_DICT_PRESETS.length));
    expect(host.calls.get('dict.importZip')).toBe(2);
    for (const p of RECOMMENDED_DICT_PRESETS) {
      expect(screen.getByTestId(`dict-preset-install-${p.id}`).textContent).toBe('重新下载更新');
    }
    expect(screen.getByTestId('dict-install-all-presets-btn').textContent).toContain('全部推荐词典已安装');
    expect(screen.getByTestId('dict-summary').textContent).toContain(`已安装 ${RECOMMENDED_DICT_PRESETS.length} 本词典`);
  });

  it('one-click install all presets from empty state installs all 5 recommended dictionaries', async () => {
    const host = await setup({ dictionaries: 'empty' }, true);
    expect(screen.getByTestId('dict-install-all-presets-btn').textContent).toBe('一键下载全部推荐词典');
    await act(async () => {
      fireEvent.click(screen.getByTestId('dict-install-all-presets-btn'));
    });
    await waitFor(() => expect(rowIds()).toHaveLength(RECOMMENDED_DICT_PRESETS.length));
    expect(host.calls.get('dict.importZip')).toBe(RECOMMENDED_DICT_PRESETS.length);
  });

  it('enable switch, priority ↑/↓ and two-step delete update host + dictSetRevision', async () => {
    const host = await setup({}, true);
    const rev0 = useDictStore.getState().dictSetRevision;

    fireEvent.click(within(screen.getByTestId('dict-row-kanjium-pitch')).getByRole('switch'));
    await waitFor(() => expect(within(screen.getByTestId('dict-row-kanjium-pitch')).getByRole('switch')).toHaveAttribute('aria-checked', 'false'));
    expect((await host.dict!.list()).find((d) => d.id === 'kanjium-pitch')?.enabled).toBe(false);
    expect(useDictStore.getState().dictSetRevision).toBeGreaterThan(rev0);

    fireEvent.click(screen.getByTestId('dict-down-wty-ja-zh'));
    await waitFor(() => expect(rowIds()).toEqual(['dict-row-kanjium-pitch', 'dict-row-wty-ja-zh', 'dict-row-jpdb-freq']));
    expect((await host.dict!.list()).map((d) => d.id)).toEqual(['kanjium-pitch', 'wty-ja-zh', 'jpdb-freq']);
    fireEvent.click(screen.getByTestId('dict-up-jpdb-freq'));
    await waitFor(() => expect(rowIds()).toEqual(['dict-row-kanjium-pitch', 'dict-row-jpdb-freq', 'dict-row-wty-ja-zh']));

    const remove = screen.getByTestId('dict-remove-jpdb-freq');
    fireEvent.click(remove);
    expect(remove.textContent).toContain('确认删除？');
    expect(screen.getByTestId('dict-row-jpdb-freq')).toBeInTheDocument();
    fireEvent.click(remove);
    await waitFor(() => expect(screen.queryByTestId('dict-row-jpdb-freq')).toBeNull());
    expect((await host.dict!.list()).map((d) => d.id)).not.toContain('jpdb-freq');
  });

  it('one-click preset download imports with live progress (zero-dict start)', async () => {
    const host = await setup({ dictionaries: 'empty' }, true);
    expect(screen.getByTestId('dict-installed-empty')).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByTestId('dict-preset-install-wty-ja-zh'));
    });
    await waitFor(() => expect(rowIds()).toHaveLength(1));
    const [imported] = await host.dict!.list();
    expect(imported?.id).toMatch(/^dict-/);
    expect(screen.getByTestId(`dict-row-${imported!.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`dict-import-progress-${imported!.id}`)).toHaveAttribute('data-phase', 'ready');
    // Provisional `wty-ja-zh` row was superseded by the host-assigned opaque id (single progress row).
    expect(screen.queryByTestId('dict-import-progress-wty-ja-zh')).toBeNull();
    expect(host.calls.get('dict.importZip')).toBe(1);
    expect(screen.getByTestId('dict-preset-install-wty-ja-zh').textContent).toBe('重新下载更新');
  });

  it('rapid double click on a preset install button starts exactly one download + import', async () => {
    const host = await setup({ dictionaries: 'empty', latencyMs: 15 }, true);
    const btn = screen.getByTestId('dict-preset-install-wty-ja-zh');
    act(() => {
      fireEvent.click(btn);
      fireEvent.click(btn);
    });
    expect(host.calls.get('dict.importZip')).toBe(1);
    await waitFor(() => expect(rowIds()).toHaveLength(1));
    const [imported] = await host.dict!.list();
    expect(screen.getByTestId(`dict-row-${imported!.id}`)).toBeInTheDocument();
    expect(host.calls.get('dict.importZip')).toBe(1);
    expect(rowIds()).toEqual([`dict-row-${imported!.id}`]);
  });

  it('rapid double click on install-all runs a single batch (one import per missing preset)', async () => {
    const host = await setup({ dictionaries: 'empty', latencyMs: 5 }, true);
    const btn = screen.getByTestId('dict-install-all-presets-btn');
    act(() => {
      fireEvent.click(btn);
      fireEvent.click(btn);
    });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('aria-busy', 'true');
    await waitFor(() => expect(rowIds()).toHaveLength(RECOMMENDED_DICT_PRESETS.length), { timeout: 5000 });
    await waitFor(() => expect(useDictStore.getState().installingAllPresets).toBe(false));
    expect(host.calls.get('dict.importZip')).toBe(RECOMMENDED_DICT_PRESETS.length);
  });

  it('store dedups concurrent importPreset / importAllPresets calls for the same host', async () => {
    const host = createMockPlatformHost({ latencyMs: 5, dictionaries: 'empty' });
    const store = useDictStore.getState();
    const [a, b] = await Promise.all([store.importPreset(host, 'wty-ja-zh'), store.importPreset(host, 'wty-ja-zh')]);
    expect(a).toBeDefined();
    expect(b).toBe(a);
    expect(host.calls.get('dict.importZip')).toBe(1);
    const p1 = store.importAllPresets(host);
    const p2 = store.importAllPresets(host);
    expect(p2).toBe(p1);
    expect(useDictStore.getState().installingAllPresets).toBe(true);
    await p1;
    expect(host.calls.get('dict.importZip')).toBe(RECOMMENDED_DICT_PRESETS.length);
  });

  it('a stale install-all batch from a previous host binding never releases a newer batch lock', async () => {
    const hostA = createMockPlatformHost({ latencyMs: 10, dictionaries: 'empty' });
    const hostB = createMockPlatformHost({ latencyMs: 0, dictionaries: 'empty' });
    const store = useDictStore.getState();
    const p1 = store.importAllPresets(hostA);
    await store.load(hostB); // rebind A -> B mid-flight
    await store.load(hostA); // ... and back to A
    const p2 = store.importAllPresets(hostA);
    expect(p2).not.toBe(p1);
    await p1;
    // p1 settled, but p2 still owns the lock: the flag stays set and a 3rd call joins p2.
    expect(useDictStore.getState().installingAllPresets).toBe(true);
    expect(store.importAllPresets(hostA)).toBe(p2);
    await p2;
    expect(useDictStore.getState().installingAllPresets).toBe(false);
  });

  it('records downloading / importing progress events from the host (both inline card and dialog)', async () => {
    const host = await setup({}, true);
    act(() => host.emit({ type: 'dict-import-progress', dictId: 'jmdict-en', title: 'JMdict (English)', phase: 'downloading', processedRows: 0 }));
    expect(screen.getByTestId('dict-card-progress').textContent).toContain('下载中');
    expect(screen.getByTestId('dict-import-progress-jmdict-en').textContent).toContain('下载中');
    act(() => host.emit({ type: 'dict-import-progress', dictId: 'jmdict-en', title: 'JMdict (English)', phase: 'importing', processedRows: 12500 }));
    expect(screen.getByTestId('dict-import-progress-jmdict-en').textContent).toContain('12,500');
    act(() => host.emit({ type: 'dict-import-progress', dictId: 'jmdict-en', title: 'JMdict (English)', phase: 'failed', processedRows: 12500, error: 'HTTP 404' }));
    expect(screen.getByTestId('dict-import-progress-jmdict-en').textContent).toContain('HTTP 404');
  });

  it('imports a local Yomitan .zip via the hidden file input', async () => {
    const host = await setup({}, true);
    const input = screen.getByTestId('dict-import-zip-input') as HTMLInputElement;
    expect(input).toHaveAttribute('accept', '.zip,application/zip');
    let clicked = false;
    input.addEventListener('click', () => (clicked = true));
    fireEvent.click(screen.getByTestId('dict-import-zip-btn'));
    expect(clicked).toBe(true);

    const zip = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0])], 'my-dict.zip', { type: 'application/zip' });
    await act(async () => {
      fireEvent.change(input, { target: { files: [zip] } });
    });
    await waitFor(() => expect(within(screen.getByTestId('dict-installed-list')).getByText('my-dict')).toBeInTheDocument());
    expect(host.calls.get('dict.importZip')).toBe(1);
    expect((await host.dict!.list()).some((d) => d.title === 'my-dict')).toBe(true);
  });

  it('reports a failed import of a non-ZIP file', async () => {
    await setup({}, true);
    const input = screen.getByTestId('dict-import-zip-input') as HTMLInputElement;
    const bad = new File([new Uint8Array([0x7b, 0x7d])], 'notes.zip');
    await act(async () => {
      fireEvent.change(input, { target: { files: [bad] } });
    });
    await waitFor(() => expect(screen.getByTestId('dict-import-progress-file:notes.zip')).toHaveAttribute('data-phase', 'failed'));
    expect(screen.getByTestId('dict-import-progress-file:notes.zip').textContent).toContain('not a ZIP archive');
  });

  it('external download guide opens the original link', async () => {
    const host = await setup({}, true);
    fireEvent.click(screen.getByTestId('dict-preset-guide-jpdb-freq'));
    expect(host.calls.get('dict.openExternal') ?? host.calls.get('files.openExternal')).toBe(1);
  });

  it('recognizes opaque host dict_* rows by sourceUrl, updates header CTA, and marks PresetRow busy from presetId progress', async () => {
    const jmdict = findDictPreset('jmdict-en')!;
    const jitendex = findDictPreset('jitendex')!;
    const wty = findDictPreset('wty-ja-zh')!;
    const opaqueRows: DictionaryInfo[] = [
      {
        id: 'dict_sample0000000001',
        title: 'wty-ja-zh',
        revision: '2026-12-09',
        kind: 'term',
        status: 'ready',
        priority: 0,
        enabled: true,
        termCount: 187_449,
        metaCount: 0,
        attribution: wty.attribution,
        sourceUrl: wty.downloadUrl,
        ...(wty.indexUrl !== undefined ? { indexUrl: wty.indexUrl } : {}),
        importedAt: Date.UTC(2026, 11, 9),
      },
      {
        id: 'dict_sample0000000002',
        title: 'JMdict [2026-12-09]',
        revision: '2026-12-09',
        kind: 'term',
        status: 'ready',
        priority: 1,
        enabled: true,
        termCount: 200_000,
        metaCount: 0,
        attribution: jmdict.attribution,
        sourceUrl: jmdict.downloadUrl,
        ...(jmdict.indexUrl !== undefined ? { indexUrl: jmdict.indexUrl } : {}),
        importedAt: Date.UTC(2026, 11, 9),
      },
      {
        id: 'dict_sample0000000003',
        title: 'Jitendex.org [2026-11-23]',
        revision: '2026-11-23',
        kind: 'term',
        status: 'ready',
        priority: 2,
        enabled: true,
        termCount: 200_000,
        metaCount: 0,
        attribution: jitendex.attribution,
        sourceUrl: jitendex.downloadUrl,
        importedAt: Date.UTC(2026, 11, 9),
      },
    ];
    const base = createMockPlatformHost({ latencyMs: 0, dictionaries: 'empty' });
    const dictHost: DictionaryHost = {
      list: async () => opaqueRows,
      importZip: async () => opaqueRows[0]!,
      update: async () => opaqueRows[0]!,
      remove: async () => {},
      enrichVocab: async () => ({}),
      lookupPrefix: async () => [],
    };
    const host: MockPlatformHost = { ...base, dict: dictHost };

    render(
      <HostProvider host={host}>
        <DictionarySection />
      </HostProvider>,
    );
    await waitFor(() => expect(useDictStore.getState().loaded).toBe(true));
    fireEvent.click(screen.getByTestId('dict-manage-btn'));

    // 3/5 installed via opaque dict_* IDs -> header CTA shows remaining 2, matched presets show 已安装 + 重新下载更新.
    expect(screen.getByTestId('dict-install-all-presets-btn').textContent).toContain('待下载 2 本');
    for (const pid of ['wty-ja-zh', 'jmdict-en', 'jitendex'] as const) {
      expect(screen.getByTestId(`dict-preset-${pid}`).textContent).toContain('已安装');
      expect(screen.getByTestId(`dict-preset-install-${pid}`).textContent).toBe('重新下载更新');
    }
    expect(screen.getByTestId('dict-preset-install-kanjium-pitch').textContent).toBe('一键下载并导入');
    expect(screen.getByTestId('dict-preset-install-jpdb-freq').textContent).toBe('一键导入');

    // Active host progress under opaque dict_* id with presetId marks the matching PresetRow busy.
    act(() =>
      host.emit({
        type: 'dict-import-progress',
        dictId: 'dict_live_kanjium',
        presetId: 'kanjium-pitch',
        title: 'Kanjium 日语音高重音词典',
        phase: 'downloading',
        processedRows: 0,
      }),
    );
    expect(screen.getByTestId('dict-preset-install-kanjium-pitch')).toBeDisabled();
    expect(screen.getByTestId('dict-preset-install-kanjium-pitch')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('dict-preset-install-jmdict-en')).not.toBeDisabled();

    // When all 5 presets are installed under opaque dict_* IDs, header CTA shows 全部推荐词典已安装.
    const allFive = RECOMMENDED_DICT_PRESETS.map((p, idx) => ({
      id: `dict_all_${idx}`,
      title: `${p.title} [2026-12-23]`,
      revision: '2026-12-23',
      kind: p.kind,
      status: 'ready' as const,
      priority: idx,
      enabled: true,
      termCount: 100,
      metaCount: 0,
      sourceUrl: p.downloadUrl,
      ...(p.indexUrl !== undefined ? { indexUrl: p.indexUrl } : {}),
      importedAt: Date.UTC(2026, 11, 23),
    }));
    act(() => {
      useDictStore.setState({ dictionaries: allFive, importProgress: {} });
    });
    expect(screen.getByTestId('dict-install-all-presets-btn').textContent).toContain('全部推荐词典已安装');
  });

  it('hosts without dictionary support show a notice', async () => {
    const host = createMockPlatformHost({ latencyMs: 0, dictionaries: 'absent' });
    render(
      <HostProvider host={host}>
        <DictionarySection />
      </HostProvider>,
    );
    expect(screen.getByTestId('settings-dictionary-section').textContent).toContain('暂不支持');
  });
});
