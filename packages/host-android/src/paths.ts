/**
 * Path helpers that work for absolute POSIX paths (`/data/…`) and URIs
 * (`file:///…`, `content://…`). Always forward slashes.
 */

/** Join path segments, collapsing duplicate slashes (but keeping `scheme://`). */
export function joinPath(base: string, ...segments: readonly string[]): string {
  let out = base.replace(/\/+$/, '');
  for (const raw of segments) {
    const seg = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (seg === '') continue;
    out = `${out}/${seg}`;
  }
  return out === '' ? '/' : out;
}

/** Parent directory (`file:///a/b.mkv` → `file:///a`). */
export function dirname(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  if (idx < 0) return '';
  const parent = trimmed.slice(0, idx);
  return /^[a-z][\w+.-]*:\/?\/?$/i.test(parent) ? `${parent}/` : parent === '' ? '/' : parent;
}

/** Last path segment, URI-decoded. */
export function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const seg = trimmed.slice(trimmed.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/** Lower-case extension without dot. */
export function extname(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

/** File name without extension. */
export function stem(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? name : name.slice(0, dot);
}

/** Make a string safe as a single file-name segment. */
export function safeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'file' : cleaned.slice(0, 200);
}

/** True when `child` is `parent` or lies beneath it. */
export function isWithin(child: string, parent: string): boolean {
  const p = parent.replace(/\/+$/, '');
  return child === p || child.startsWith(`${p}/`);
}

/**
 * Validate and normalize a ZIP entry path into a safe, forward-slash relative path.
 * Returns `undefined` for directory entries, absolute paths, Windows drive prefixes,
 * NUL bytes, or empty / `.` / `..` segments.
 */
export function safeZipRelativePath(raw: string): string | undefined {
  if (raw === '' || raw.includes('\0')) return undefined;
  if (raw.startsWith('/') || raw.startsWith('\\')) return undefined;
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.endsWith('/')) return undefined;
  if (/^[a-zA-Z]:/.test(normalized)) return undefined;
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') return undefined;
  }
  return segments.join('/');
}

/**
 * Validate a ZIP entry path and enforce that it is not macOS metadata (`__MACOSX`),
 * has no hidden dot-prefixed segments, and ends with an allowed lowercase extension.
 */
export function safeArchiveEntryPath(
  raw: string,
  allowedExtensions: readonly string[] | ReadonlySet<string>,
): string | undefined {
  const safe = safeZipRelativePath(raw);
  if (safe === undefined) return undefined;
  const segments = safe.split('/');
  if (segments.some((seg) => seg.toLowerCase() === '__macosx' || seg.startsWith('.'))) return undefined;
  const file = segments[segments.length - 1] ?? '';
  const dot = file.lastIndexOf('.');
  if (dot <= 0) return undefined;
  const ext = file.slice(dot + 1).toLowerCase();
  const allowed = 'has' in allowedExtensions ? allowedExtensions.has(ext) : allowedExtensions.includes(ext);
  return allowed ? safe : undefined;
}

/**
 * Join a validated relative path beneath `root` and verify that the canonicalized
 * destination stays strictly inside `root`.
 */
export function joinContainedPath(root: string, relativePath: string): string | undefined {
  const safeRel = safeZipRelativePath(relativePath);
  if (safeRel === undefined) return undefined;
  const cleanRoot = root.replace(/\/+$/, '');
  if (cleanRoot === '' || /^[a-z][\w+.-]*:\/?\/?$/i.test(cleanRoot)) return undefined;
  const joined = joinPath(cleanRoot, safeRel);
  if (!joined.startsWith(`${cleanRoot}/`)) return undefined;
  const tail = joined.slice(cleanRoot.length + 1);
  if (safeZipRelativePath(tail) === undefined) return undefined;
  return joined;
}
