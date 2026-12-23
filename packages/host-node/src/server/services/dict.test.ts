import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import type { HostEvent } from '@kotori/core';
import { openDatabase, type Database } from '../../db/sqlite';
import { DictionaryRepository } from '../../db/repositories/dictionaries';
import { createDictService } from './dict';

const dbs: Database[] = [];
const tmpDirs: string[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) if (db.isOpen) db.close();
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function yomitanZip(title: string): Uint8Array {
  return zipSync({
    'index.json': strToU8(JSON.stringify({ title, revision: '1', format: 3 })),
    'term_bank_1.json': strToU8(JSON.stringify([['食べる', 'たべる', 'v1', 'v1', 0, ['to eat'], 1, '']])),
  });
}

function setup() {
  const db = openDatabase(':memory:');
  dbs.push(db);
  const dataDir = mkdtempSync(join(tmpdir(), 'kotori-dict-svc-'));
  tmpDirs.push(dataDir);
  const repo = new DictionaryRepository(db);
  const events: HostEvent[] = [];
  let fetches = 0;
  const fakeFetch = (async () => {
    fetches += 1;
    await new Promise((r) => setTimeout(r, 20));
    return new Response(Buffer.from(yomitanZip('Dedup Dict')), { status: 200 });
  }) as unknown as typeof fetch;
  const service = createDictService({ repo, emit: (e) => events.push(e), fetch: fakeFetch, dataDir });
  return { service, repo, events, fetches: () => fetches };
}

describe('NodeDictService in-flight import dedup', () => {
  it('concurrent preset imports share one download + import and create exactly one dictionary', async () => {
    const { service, repo, fetches } = setup();
    const [a, b] = await Promise.all([service.importZip({ presetId: 'wty-ja-zh' }), service.importZip({ presetId: 'wty-ja-zh' })]);
    expect(b.id).toBe(a.id);
    expect(fetches()).toBe(1);
    expect(repo.list().filter((d) => d.status === 'ready')).toHaveLength(1);
  });

  it('concurrent URL imports are deduped, while sequential re-imports still run again', async () => {
    const { service, repo, fetches } = setup();
    const url = 'https://example.com/dedup.zip';
    const [a, b] = await Promise.all([service.importZip({ url }), service.importZip({ url })]);
    expect(b).toBe(a);
    expect(fetches()).toBe(1);
    const again = await service.importZip({ url });
    expect(fetches()).toBe(2);
    expect(again.id).not.toBe(a.id);
    // Blue-green replacement keeps a single ready copy of the same title.
    expect(repo.list().filter((d) => d.status === 'ready')).toHaveLength(1);
  });

  it('threads presetId onto dict-import-progress events and replaces date-stamped preset updates cleanly', async () => {
    const db = openDatabase(':memory:');
    dbs.push(db);
    const dataDir = mkdtempSync(join(tmpdir(), 'kotori-dict-svc-'));
    tmpDirs.push(dataDir);
    const repo = new DictionaryRepository(db);
    const events: HostEvent[] = [];
    let nextTitle = 'JMdict [2026-12-09]';
    const fakeFetch = (async () => new Response(Buffer.from(yomitanZip(nextTitle)), { status: 200 })) as unknown as typeof fetch;
    const service = createDictService({ repo, emit: (e) => events.push(e), fetch: fakeFetch, dataDir });

    const v1 = await service.importZip({ presetId: 'jmdict-en' });
    expect(v1.id).toMatch(/^dict_/);
    const v1Events = events.filter((e): e is Extract<HostEvent, { type: 'dict-import-progress' }> => e.type === 'dict-import-progress' && e.dictId === v1.id);
    expect(v1Events.length).toBeGreaterThanOrEqual(2);
    expect(v1Events.every((e) => e.presetId === 'jmdict-en')).toBe(true);
    expect(v1Events[0]?.phase).toBe('downloading');
    expect(v1Events.at(-1)?.phase).toBe('ready');

    await service.update(v1.id, { priority: 6, enabled: false });
    nextTitle = 'JMdict [2026-12-23]';
    const v2 = await service.importZip({ presetId: 'jmdict-en' });
    expect(v2.id).not.toBe(v1.id);
    expect(v2).toMatchObject({ title: 'JMdict [2026-12-23]', priority: 6, enabled: false });
    expect(repo.list().map((d) => d.id)).toEqual([v2.id]);
  });

  it('threads presetId onto failed download progress events', async () => {
    const db = openDatabase(':memory:');
    dbs.push(db);
    const dataDir = mkdtempSync(join(tmpdir(), 'kotori-dict-svc-'));
    tmpDirs.push(dataDir);
    const repo = new DictionaryRepository(db);
    const events: HostEvent[] = [];
    const fakeFetch = (async () => new Response('boom', { status: 503 })) as unknown as typeof fetch;
    const service = createDictService({ repo, emit: (e) => events.push(e), fetch: fakeFetch, dataDir });

    await expect(service.importZip({ presetId: 'jitendex' })).rejects.toMatchObject({ code: 'network' });
    const failed = events.find((e): e is Extract<HostEvent, { type: 'dict-import-progress' }> => e.type === 'dict-import-progress' && e.phase === 'failed');
    expect(failed).toMatchObject({ presetId: 'jitendex', phase: 'failed' });
    expect(failed?.dictId).toMatch(/^dict_/);
  });

  it('byte / file uploads are never deduped (each is a distinct user action)', async () => {
    const { service, repo } = setup();
    const bytes = yomitanZip('Upload Dict');
    const [a, b] = await Promise.all([service.importZip({ bytes, fileName: 'u.zip' }), service.importZip({ bytes, fileName: 'u.zip' })]);
    expect(a.id).not.toBe(b.id);
    expect(repo.list().filter((d) => d.status === 'ready')).toHaveLength(1);
  });
});
