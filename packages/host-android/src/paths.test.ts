import { describe, expect, it } from 'vitest';
import { ARCHIVE_IMAGE_EXTENSIONS } from './adapters/core';
import { joinContainedPath, safeArchiveEntryPath, safeZipRelativePath } from './paths';

describe('zip-slip path guards', () => {
  it('safeZipRelativePath accepts normal nested and Windows-backslash paths', () => {
    expect(safeZipRelativePath('001.png')).toBe('001.png');
    expect(safeZipRelativePath('Vol 1/001.png')).toBe('Vol 1/001.png');
    expect(safeZipRelativePath('Vol 1\\sub\\001.png')).toBe('Vol 1/sub/001.png');
    expect(safeZipRelativePath('Series: Vol 01/01_#カバー.png')).toBe('Series: Vol 01/01_#カバー.png');
  });

  it('safeZipRelativePath rejects traversal, absolute paths, drive letters, NUL, empty/dot segments, and dirs', () => {
    const bad = [
      '',
      '/',
      '\\',
      'dir/',
      'dir\\',
      '/etc/passwd',
      '\\Windows\\System32\\evil.png',
      '../escape.png',
      'a/../../escape.png',
      'a\\..\\..\\..\\..\\VibeOTA\\state.json',
      'a\\..\\..\\..\\..\\VibeOTA\\evil.png',
      'a/./b.png',
      './b.png',
      'a//b.png',
      'a\\\\b.png',
      'C:\\evil.png',
      'c:evil.png',
      'D:/folder/001.png',
      'vol/001\0.png',
      'vol\0/001.png',
    ];
    for (const raw of bad) {
      expect(safeZipRelativePath(raw), `expected rejection for ${JSON.stringify(raw)}`).toBeUndefined();
    }
  });

  it('safeArchiveEntryPath enforces extension allowlist and filters __MACOSX and dotfiles across slash styles', () => {
    expect(safeArchiveEntryPath('Vol 1\\001.PNG', ARCHIVE_IMAGE_EXTENSIONS)).toBe('Vol 1/001.PNG');
    expect(safeArchiveEntryPath('Vol 1/nested/002.webp', ARCHIVE_IMAGE_EXTENSIONS)).toBe('Vol 1/nested/002.webp');
    expect(safeArchiveEntryPath('__MACOSX/Vol 1/._001.png', ARCHIVE_IMAGE_EXTENSIONS)).toBeUndefined();
    expect(safeArchiveEntryPath('__MACOSX\\Vol 1\\001.png', ARCHIVE_IMAGE_EXTENSIONS)).toBeUndefined();
    expect(safeArchiveEntryPath('Vol 1/.hidden/001.png', ARCHIVE_IMAGE_EXTENSIONS)).toBeUndefined();
    expect(safeArchiveEntryPath('Vol 1/.001.png', ARCHIVE_IMAGE_EXTENSIONS)).toBeUndefined();
    expect(safeArchiveEntryPath('Vol 1/index.html', ARCHIVE_IMAGE_EXTENSIONS)).toBeUndefined();
    expect(safeArchiveEntryPath('Vol 1/bundle.js', ARCHIVE_IMAGE_EXTENSIONS)).toBeUndefined();
    expect(safeArchiveEntryPath('Vol 1/state.json', ARCHIVE_IMAGE_EXTENSIONS)).toBeUndefined();
    expect(safeArchiveEntryPath('Vol 1/png', ARCHIVE_IMAGE_EXTENSIONS)).toBeUndefined();
    expect(safeArchiveEntryPath('a\\..\\..\\VibeOTA\\001.png', ARCHIVE_IMAGE_EXTENSIONS)).toBeUndefined();
  });

  it('joinContainedPath keeps normalized destinations strictly inside root', () => {
    const root = 'file:///data/user/0/dev.kotori.app/files/manga/moe/Vol 1';
    expect(joinContainedPath(root, '001.png')).toBe(`${root}/001.png`);
    expect(joinContainedPath(`${root}/`, 'ch1\\001.png')).toBe(`${root}/ch1/001.png`);
    expect(joinContainedPath(root, 'a\\..\\..\\..\\..\\VibeOTA\\state.json')).toBeUndefined();
    expect(joinContainedPath(root, '../sibling/001.png')).toBeUndefined();
    expect(joinContainedPath(root, '/etc/passwd')).toBeUndefined();
    expect(joinContainedPath(root, 'C:\\temp\\001.png')).toBeUndefined();
    expect(joinContainedPath(root, '')).toBeUndefined();
    expect(joinContainedPath('', '001.png')).toBeUndefined();
    expect(joinContainedPath('file:///', '001.png')).toBeUndefined();
  });
});
