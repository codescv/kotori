import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RECOMMENDED_DICT_PRESETS,
  findDictPreset,
  type DictionaryHost,
  type DictionaryImportSource,
  type DictionaryInfo,
  type HostEvent,
} from '@kotori/core';
import { createMockPlatformHost, type MockPlatformHost } from '../host/mock-host';
import { useDictStore } from './dict';

function opaqueDictFor(presetId: string, id: string, titleOverride?: string): DictionaryInfo {
  const p = findDictPreset(presetId)!;
  return {
    id,
    title: titleOverride ?? p.title,
    revision: '2026-12-09',
    kind: p.kind,
    status: 'ready',
    priority: 0,
    enabled: true,
    termCount: 100,
    metaCount: 0,
    attribution: p.attribution,
    sourceUrl: p.downloadUrl,
    ...(p.indexUrl !== undefined ? { indexUrl: p.indexUrl } : {}),
    importedAt: Date.UTC(2026, 11, 9),
  };
}

function withCustomDict(base: MockPlatformHost, dict: DictionaryHost): MockPlatformHost {
  return { ...base, dict };
}

describe('useDictStore — opaque dict_* preset matching & progress reconciliation', () => {
  beforeEach(() => {
    useDictStore.getState().reset();
  });

  it('importAllPresets skips presets already installed under opaque dict_* IDs and downloads only missing ones', async () => {
    const installed: DictionaryInfo[] = [
      opaqueDictFor('wty-ja-zh', 'dict_sample0000000001'),
      opaqueDictFor('kanjium-pitch', 'dict_sample0000000002'),
      opaqueDictFor('jmdict-en', 'dict_sample0000000003', 'JMdict [2026-12-09]'),
    ];
    const requestedPresets: string[] = [];
    const base = createMockPlatformHost({ latencyMs: 0, dictionaries: 'empty' });
    let seq = 1;
    const dict: DictionaryHost = {
      list: async () => [...installed],
      importZip: async (src: DictionaryImportSource) => {
        const pid = src.presetId ?? 'unknown';
        requestedPresets.push(pid);
        const created = opaqueDictFor(pid, `dict_imported_${seq++}`);
        installed.push(created);
        return created;
      },
      update: async () => {
        throw new Error('unused');
      },
      remove: async () => {},
      enrichVocab: async () => ({}),
      lookupPrefix: async () => [],
    };
    const host = withCustomDict(base, dict);

    const imported = await useDictStore.getState().importAllPresets(host);
    expect(requestedPresets).toEqual(['jitendex', 'jpdb-freq']);
    expect(imported.map((d) => d.id)).toEqual(['dict_imported_1', 'dict_imported_2']);

    // When all 5 presets are already installed under opaque dict_* IDs, importAllPresets re-downloads all 5 (update all).
    requestedPresets.length = 0;
    const updated = await useDictStore.getState().importAllPresets(host);
    expect(requestedPresets).toEqual(RECOMMENDED_DICT_PRESETS.map((p) => p.id));
    expect(updated).toHaveLength(RECOMMENDED_DICT_PRESETS.length);
  });

  it('replaces provisional presetId progress row with the host dict_* row during import (single live row)', async () => {
    const base = createMockPlatformHost({ latencyMs: 0, dictionaries: 'empty' });
    let resolveImport!: (info: DictionaryInfo) => void;
    const importPromise = new Promise<DictionaryInfo>((resolve) => {
      resolveImport = resolve;
    });
    const created = opaqueDictFor('jmdict-en', 'dict_live_jmdict', 'JMdict [2026-12-23]');
    const installed: DictionaryInfo[] = [];
    const dict: DictionaryHost = {
      list: async () => [...installed],
      importZip: () => importPromise,
      update: async () => created,
      remove: async () => {},
      enrichVocab: async () => ({}),
      lookupPrefix: async () => [],
    };
    const host = withCustomDict(base, dict);
    const unsub = host.subscribe((e: HostEvent) => useDictStore.getState().handleEvent(host, e));

    try {
      const pending = useDictStore.getState().importPreset(host, 'jmdict-en');
      // Immediately seeded with provisional key before host responds
      expect(Object.keys(useDictStore.getState().importProgress)).toEqual(['jmdict-en']);
      expect(useDictStore.getState().importProgress['jmdict-en']).toMatchObject({
        presetId: 'jmdict-en',
        phase: 'importing',
        processedRows: 0,
      });

      // Host emits downloading & importing events under opaque dict_* id carrying presetId
      host.emit({
        type: 'dict-import-progress',
        dictId: created.id,
        presetId: 'jmdict-en',
        title: 'JMdict (English)',
        phase: 'downloading',
        processedRows: 0,
      });
      expect(Object.keys(useDictStore.getState().importProgress)).toEqual([created.id]);
      expect(useDictStore.getState().importProgress[created.id]).toMatchObject({
        presetId: 'jmdict-en',
        phase: 'downloading',
        processedRows: 0,
      });

      // Even after index.json switches title to date-stamped `JMdict [2026-12-23]`, still exactly 1 row!
      host.emit({
        type: 'dict-import-progress',
        dictId: created.id,
        presetId: 'jmdict-en',
        title: 'JMdict [2026-12-23]',
        phase: 'importing',
        processedRows: 5_000,
      });
      expect(Object.keys(useDictStore.getState().importProgress)).toEqual([created.id]);
      expect(useDictStore.getState().importProgress[created.id]).toMatchObject({
        presetId: 'jmdict-en',
        title: 'JMdict [2026-12-23]',
        phase: 'importing',
        processedRows: 5_000,
      });

      installed.push(created);
      host.emit({
        type: 'dict-import-progress',
        dictId: created.id,
        presetId: 'jmdict-en',
        title: created.title,
        phase: 'ready',
        processedRows: 100,
      });
      resolveImport(created);
      await pending;

      expect(Object.keys(useDictStore.getState().importProgress)).toEqual([created.id]);
      expect(useDictStore.getState().importProgress[created.id]).toMatchObject({
        presetId: 'jmdict-en',
        title: 'JMdict [2026-12-23]',
        phase: 'ready',
      });
    } finally {
      unsub();
    }
  });

  it('produces a single failed progress row when host emits dict_* failure before importZip rejects', async () => {
    const base = createMockPlatformHost({ latencyMs: 0, dictionaries: 'empty' });
    const dict: DictionaryHost = {
      list: async () => [],
      importZip: async () => {
        base.emit({
          type: 'dict-import-progress',
          dictId: 'dict_fail_1',
          presetId: 'jitendex',
          title: 'Jitendex',
          phase: 'downloading',
          processedRows: 0,
        });
        base.emit({
          type: 'dict-import-progress',
          dictId: 'dict_fail_1',
          presetId: 'jitendex',
          title: 'Jitendex',
          phase: 'failed',
          processedRows: 0,
          error: 'HTTP 503',
        });
        throw new Error('HTTP 503');
      },
      update: async () => {
        throw new Error('unused');
      },
      remove: async () => {},
      enrichVocab: async () => ({}),
      lookupPrefix: async () => [],
    };
    const host = withCustomDict(base, dict);
    const unsub = host.subscribe((e: HostEvent) => useDictStore.getState().handleEvent(host, e));

    try {
      const result = await useDictStore.getState().importPreset(host, 'jitendex');
      expect(result).toBeUndefined();
      expect(Object.keys(useDictStore.getState().importProgress)).toEqual(['dict_fail_1']);
      expect(useDictStore.getState().importProgress['dict_fail_1']).toMatchObject({
        presetId: 'jitendex',
        phase: 'failed',
        error: 'HTTP 503',
      });
    } finally {
      unsub();
    }
  });

  it('keeps concurrent two-preset imports completely isolated in importProgress', async () => {
    const base = createMockPlatformHost({ latencyMs: 0, dictionaries: 'empty' });
    const resolvers = new Map<string, (info: DictionaryInfo) => void>();
    const installed: DictionaryInfo[] = [];
    const dict: DictionaryHost = {
      list: vi.fn(async () => [...installed]),
      importZip: (src) =>
        new Promise<DictionaryInfo>((resolve) => {
          resolvers.set(src.presetId!, resolve);
        }),
      update: async () => {
        throw new Error('unused');
      },
      remove: async () => {},
      enrichVocab: async () => ({}),
      lookupPrefix: async () => [],
    };
    const host = withCustomDict(base, dict);
    const unsub = host.subscribe((e: HostEvent) => useDictStore.getState().handleEvent(host, e));

    try {
      const p1 = useDictStore.getState().importPreset(host, 'jmdict-en');
      const p2 = useDictStore.getState().importPreset(host, 'jitendex');

      expect(Object.keys(useDictStore.getState().importProgress).sort()).toEqual(['jitendex', 'jmdict-en']);

      host.emit({
        type: 'dict-import-progress',
        dictId: 'dict_a',
        presetId: 'jmdict-en',
        title: 'JMdict [2026-12-23]',
        phase: 'importing',
        processedRows: 2_500,
      });
      // Only jmdict-en provisional key is replaced; jitendex provisional key remains untouched.
      expect(Object.keys(useDictStore.getState().importProgress).sort()).toEqual(['dict_a', 'jitendex']);

      host.emit({
        type: 'dict-import-progress',
        dictId: 'dict_b',
        presetId: 'jitendex',
        title: 'Jitendex.org [2026-12-23]',
        phase: 'downloading',
        processedRows: 0,
      });
      expect(Object.keys(useDictStore.getState().importProgress).sort()).toEqual(['dict_a', 'dict_b']);
      expect(useDictStore.getState().importProgress['dict_a']).toMatchObject({ presetId: 'jmdict-en', processedRows: 2_500 });
      expect(useDictStore.getState().importProgress['dict_b']).toMatchObject({ presetId: 'jitendex', phase: 'downloading' });

      const infoA = opaqueDictFor('jmdict-en', 'dict_a', 'JMdict [2026-12-23]');
      const infoB = opaqueDictFor('jitendex', 'dict_b', 'Jitendex.org [2026-12-23]');
      installed.push(infoA, infoB);
      resolvers.get('jmdict-en')!(infoA);
      resolvers.get('jitendex')!(infoB);
      await Promise.all([p1, p2]);

      expect(Object.keys(useDictStore.getState().importProgress).sort()).toEqual(['dict_a', 'dict_b']);
      expect(useDictStore.getState().importProgress['dict_a']?.phase).toBe('ready');
      expect(useDictStore.getState().importProgress['dict_b']?.phase).toBe('ready');
    } finally {
      unsub();
    }
  });
});
