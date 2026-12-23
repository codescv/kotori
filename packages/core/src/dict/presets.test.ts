import { describe, expect, it } from 'vitest';
import type { DictionaryInfo } from '../types';
import {
  RECOMMENDED_DICT_PRESETS,
  findDictPreset,
  findPresetDictionary,
  isPresetInstalled,
  matchesPresetDictionary,
  matchesReplacementDictionary,
} from './presets';

function makeDict(overrides: Partial<DictionaryInfo> = {}): DictionaryInfo {
  return {
    id: 'dict_sample0000000001',
    title: 'Sample Dictionary',
    revision: '2026-12-09',
    kind: 'term',
    status: 'ready',
    priority: 0,
    enabled: true,
    termCount: 100,
    metaCount: 0,
    importedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('dictionary preset & blue-green replacement helpers', () => {
  it('matches opaque host dict_* rows to presets by sourceUrl or indexUrl and falls back to id', () => {
    const jmdict = findDictPreset('jmdict-en')!;
    const jitendex = findDictPreset('jitendex')!;
    const wty = findDictPreset('wty-ja-zh')!;

    // Real-host opaque dict_* id with date-stamped title + exact downloadUrl
    const hostJmdict = makeDict({
      id: 'dict_sample0000000002',
      title: 'JMdict [2026-12-09]',
      sourceUrl: jmdict.downloadUrl,
      ...(jmdict.indexUrl !== undefined ? { indexUrl: jmdict.indexUrl } : {}),
    });
    expect(matchesPresetDictionary(hostJmdict, jmdict)).toBe(true);
    expect(matchesPresetDictionary(hostJmdict, jitendex)).toBe(false);

    // Matches on indexUrl even if sourceUrl is absent or mirrored
    const byIndexUrl = makeDict({
      id: 'dict_custom123',
      title: 'wty-ja-zh',
      sourceUrl: 'https://mirror.example.invalid/wty.zip',
      indexUrl: `  ${wty.indexUrl!}  `,
    });
    expect(matchesPresetDictionary(byIndexUrl, wty)).toBe(true);

    // Legacy / mock fallback when id equals preset.id
    const mockRow = makeDict({ id: jitendex.id, title: 'Jitendex' });
    expect(matchesPresetDictionary(mockRow, jitendex)).toBe(true);

    // Blank / whitespace strings never accidentally match
    expect(
      matchesPresetDictionary(
        { id: 'dict_blank', sourceUrl: '   ', indexUrl: '' },
        { id: 'other', downloadUrl: '   ', indexUrl: '' },
      ),
    ).toBe(false);
  });

  it('findPresetDictionary / isPresetInstalled only consider status === "ready" rows', () => {
    const jmdict = findDictPreset('jmdict-en')!;
    const importing = makeDict({
      id: 'dict_importing1',
      title: 'JMdict [2026-12-23]',
      status: 'importing',
      sourceUrl: jmdict.downloadUrl,
    });
    expect(isPresetInstalled([importing], jmdict)).toBe(false);
    expect(findPresetDictionary([importing], jmdict)).toBeUndefined();

    const ready = makeDict({
      id: 'dict_ready1',
      title: 'JMdict [2026-12-09]',
      status: 'ready',
      sourceUrl: jmdict.downloadUrl,
    });
    expect(isPresetInstalled([importing, ready], jmdict)).toBe(true);
    expect(findPresetDictionary([importing, ready], jmdict)?.id).toBe('dict_ready1');

    // All 5 recommended presets installed under opaque dict_* IDs with downloadUrl match 5/5.
    const allOpaque = RECOMMENDED_DICT_PRESETS.map((p, idx) =>
      makeDict({
        id: `dict_opaque_${idx}`,
        title: `${p.title} [2026-12-09]`,
        sourceUrl: p.downloadUrl,
        ...(p.indexUrl !== undefined ? { indexUrl: p.indexUrl } : {}),
      }),
    );
    expect(RECOMMENDED_DICT_PRESETS.every((p) => isPresetInstalled(allOpaque, p))).toBe(true);
  });

  it('matchesReplacementDictionary replaces same-sourceUrl / same-indexUrl date-stamped updates without colliding on missing/blank URLs', () => {
    const jmdict = findDictPreset('jmdict-en')!;
    const oldJmdict = makeDict({
      id: 'dict_old_jm',
      title: 'JMdict [2026-12-09]',
      sourceUrl: jmdict.downloadUrl,
      ...(jmdict.indexUrl !== undefined ? { indexUrl: jmdict.indexUrl } : {}),
    });
    const importingCopy = makeDict({
      id: 'dict_wip_jm',
      title: 'JMdict [2026-12-23]',
      status: 'importing',
      sourceUrl: jmdict.downloadUrl,
    });

    // Different date in title, same explicit download URL -> matches old ready row, skips self and importing rows.
    expect(
      matchesReplacementDictionary(oldJmdict, {
        id: 'dict_new_jm',
        title: 'JMdict [2026-12-23]',
        sourceUrl: jmdict.downloadUrl,
      }),
    ).toBe(true);
    expect(
      matchesReplacementDictionary(oldJmdict, {
        id: 'dict_old_jm',
        title: 'JMdict [2026-12-09]',
        sourceUrl: jmdict.downloadUrl,
      }),
    ).toBe(false);
    expect(
      matchesReplacementDictionary(importingCopy, {
        id: 'dict_new_jm',
        title: 'JMdict [2026-12-23]',
        sourceUrl: jmdict.downloadUrl,
      }),
    ).toBe(false);

    // Same indexUrl even when sourceUrl differs -> matches.
    expect(
      matchesReplacementDictionary(oldJmdict, {
        id: 'dict_new_jm',
        title: 'JMdict [2026-12-23]',
        ...(jmdict.indexUrl !== undefined ? { indexUrl: jmdict.indexUrl } : {}),
      }),
    ).toBe(true);

    // Exact title match still works for local zip imports with no URLs.
    const localOld = makeDict({ id: 'dict_local_1', title: 'My Custom Dict' });
    expect(matchesReplacementDictionary(localOld, { id: 'dict_local_2', title: 'My Custom Dict' })).toBe(true);

    // Two distinct local zips with different titles and no explicit download URL never collide (even if an existing row stored a generic homepage URL).
    const repoZipA = makeDict({
      id: 'dict_zip_a',
      title: 'Kanji Dict A',
      sourceUrl: 'https://github.com/example-org/shared-repo',
    });
    expect(
      matchesReplacementDictionary(repoZipA, {
        id: 'dict_zip_b',
        title: 'Freq Dict B',
        // Callers omit generic homepage `index.url` from `incoming.sourceUrl`
      }),
    ).toBe(false);
  });
});
