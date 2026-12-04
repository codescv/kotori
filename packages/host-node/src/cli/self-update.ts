/**
 * Standalone updater (`kotori self-update`) for macOS / Linux desktop installs.
 *
 * Security invariants:
 *  - Strict semver tag validation (`^v?(\d+\.\d+\.\d+)$`)
 *  - HTTPS-only + GitHub host allowlist on initial AND every redirected/final URL
 *    (insecure loopback HTTP is accepted ONLY via explicit injected test options,
 *    never via environment variables)
 *  - Hard 50 MiB download cap
 *  - Mandatory SHA-256 verification using `crypto.timingSafeEqual` (fail-closed)
 *  - Pre-extraction `tar -tzf` allowlist & path-traversal audit (no shell)
 *  - Post-extraction `lstatSync` + `realpathSync` verification (zero symlinks,
 *    zero hardlinks, zero special files)
 *  - Atomic staging + symlink swap (`current.tmp.<pid>.<rand>` -> `current`)
 *    leaving `~/.kotori/` user data completely untouched
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KOTORI_VERSION } from '../server/context';

export const DEFAULT_REPO = 'codescv/kotori';
export const DEFAULT_API_BASE_URL = 'https://api.github.com';
export const DEFAULT_WEB_BASE_URL = 'https://github.com';
export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_CHECKSUM_BYTES = 64 * 1024; // 64 KiB
export const MAX_METADATA_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_METADATA_TIMEOUT_MS = 30_000;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;
const STALE_TEMP_AGE_MS = 60 * 60 * 1000; // 1 hour
const MAX_REDIRECTS = 5;

export const ALLOWED_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const SEMVER_TAG_RE = /^v?(\d+\.\d+\.\d+)$/;
const RELEASE_DIR_RE = /^v(\d+\.\d+\.\d+)$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

export interface SelfUpdateArgs {
  readonly check: boolean;
  readonly force: boolean;
  readonly help: boolean;
  readonly version?: string;
}

export interface UrlValidationOptions {
  /** Test-only escape hatch for loopback HTTP fixtures. Never read from env vars. */
  readonly allowInsecureLoopback?: boolean;
}

export interface ResolveInstallRootOptions {
  readonly installDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly moduleUrl?: string;
  readonly timeoutMs?: number;
}

export interface SelfUpdateOptions {
  readonly installDir?: string;
  readonly currentVersion?: string;
  readonly repo?: string;
  readonly apiBaseUrl?: string;
  readonly webBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  /** Test-only escape hatch for loopback HTTP fixtures. Never read from env vars. */
  readonly allowInsecureLoopback?: boolean;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly moduleUrl?: string;
  readonly timeoutMs?: number;
}

export interface ReleaseInfo {
  readonly version: string;
  readonly tag: string;
  readonly tarballName: string;
  readonly tarballUrl: string;
  readonly checksumName: string;
  readonly checksumUrl: string;
}

export interface SelfUpdateResult {
  readonly status: 'help' | 'up-to-date' | 'update-available' | 'updated';
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly installRoot?: string;
}

export function formatSelfUpdateHelp(): string {
  return [
    'Usage: kotori self-update [options]',
    '',
    'Update a standalone Kotori desktop installation to the latest (or specified) release.',
    '',
    'Options:',
    '  --check               Check for updates without modifying disk',
    '  --force               Reinstall even if already on the same or newer version',
    '  --version <vX.Y.Z>    Install a specific release version (e.g. v0.1.47)',
    '  -h, --help            Show this help message',
  ].join('\n');
}

export function validateVersionTag(raw: string): string {
  const trimmed = raw.trim();
  const match = SEMVER_TAG_RE.exec(trimmed);
  if (!match || !match[1]) {
    throw new Error(`Invalid version tag "${raw}": expected strict semver X.Y.Z or vX.Y.Z`);
  }
  return match[1];
}

export function compareSemver(a: string, b: string): number {
  const pa = validateVersionTag(a).split('.').map(Number);
  const pb = validateVersionTag(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function parseSelfUpdateArgs(argv: readonly string[]): SelfUpdateArgs {
  let check = false;
  let force = false;
  let help = false;
  let version: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--check') {
      check = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--version') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --version (expected e.g. --version v0.1.47)');
      }
      version = validateVersionTag(next);
      i += 1;
    } else if (arg.startsWith('--version=')) {
      const val = arg.slice('--version='.length);
      if (!val) {
        throw new Error('Missing value for --version (expected e.g. --version=v0.1.47)');
      }
      version = validateVersionTag(val);
    } else {
      throw new Error(`Unknown self-update option: ${arg}`);
    }
  }

  return {
    check,
    force,
    help,
    ...(version !== undefined ? { version } : {}),
  };
}

export function validateDownloadUrl(rawUrl: string, options?: UrlValidationOptions): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid download URL: ${rawUrl}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(`Download URL must not contain credentials: ${parsed.origin}`);
  }

  const host = parsed.hostname.toLowerCase();
  const allowLoopback = options?.allowInsecureLoopback === true;

  if (parsed.protocol === 'https:') {
    if (ALLOWED_DOWNLOAD_HOSTS.has(host)) return parsed;
    if (allowLoopback && LOOPBACK_HOSTS.has(host)) return parsed;
    throw new Error(`Disallowed download host "${parsed.hostname}" (not in GitHub release allowlist)`);
  }

  if (allowLoopback && parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(host)) {
    return parsed;
  }

  throw new Error(`Insecure download URL rejected (HTTPS required): ${parsed.protocol}//${parsed.host}`);
}

export function parseSha256File(content: string, expectedFilename: string): string {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    throw new Error(`Checksum file for ${expectedFilename} is empty`);
  }

  for (const line of lines) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S+)$/.exec(line);
    if (!match || !match[1] || !match[2]) continue;
    const digest = match[1].toLowerCase();
    const filename = basename(match[2]);
    if (filename === expectedFilename) {
      return digest;
    }
  }

  throw new Error(`Checksum file does not contain a valid SHA-256 entry for ${expectedFilename}`);
}

export function verifySha256(data: Uint8Array, expectedHex: string): void {
  const normalized = expectedHex.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalized)) {
    throw new Error(`Malformed expected SHA-256 digest: ${JSON.stringify(expectedHex)}`);
  }
  const actualBuf = createHash('sha256').update(data).digest();
  const expectedBuf = Buffer.from(normalized, 'hex');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new Error(`SHA-256 checksum mismatch (expected ${normalized}, got ${actualBuf.toString('hex')})`);
  }
}

export function auditTarEntries(entries: readonly string[]): void {
  const cleaned = entries.filter((entry) => entry.length > 0);
  if (cleaned.length === 0) {
    throw new Error('Archive audit failed: tarball is empty');
  }

  for (const rawEntry of cleaned) {
    if (rawEntry.includes('\0')) {
      throw new Error(`Archive audit failed: entry contains NUL byte`);
    }
    if (rawEntry.includes('\\')) {
      throw new Error(`Archive audit failed: backslash not allowed in "${rawEntry}"`);
    }
    if (rawEntry.startsWith('/') || rawEntry.startsWith('~')) {
      throw new Error(`Archive audit failed: absolute path not allowed in "${rawEntry}"`);
    }

    const trimmed = rawEntry.endsWith('/') ? rawEntry.slice(0, -1) : rawEntry;
    if (trimmed.length === 0) {
      throw new Error(`Archive audit failed: invalid empty entry "${rawEntry}"`);
    }

    const segments = trimmed.split('/');
    for (const seg of segments) {
      if (seg === '' || seg === '.' || seg === '..') {
        throw new Error(`Archive audit failed: unsafe path segment "${seg}" in "${rawEntry}"`);
      }
    }

    const isAllowed =
      trimmed === 'VERSION' ||
      trimmed === 'bin' ||
      trimmed.startsWith('bin/') ||
      trimmed === 'dist' ||
      trimmed.startsWith('dist/');

    if (!isAllowed) {
      throw new Error(`Archive audit failed: path outside allowlist "${rawEntry}"`);
    }
  }
}

export function auditExtractedDir(stagingDir: string): void {
  const root = resolve(stagingDir);
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  const realRoot = realpathSync(root);
  const realRootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;

  function walk(dir: string): void {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (!full.startsWith(rootPrefix)) {
        throw new Error(`Post-extract audit failed: path escapes staging directory (${full})`);
      }
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Post-extract audit failed: symlink not allowed (${full})`);
      }
      if (!st.isFile() && !st.isDirectory()) {
        throw new Error(`Post-extract audit failed: special file not allowed (${full})`);
      }
      if (st.isFile() && st.nlink > 1) {
        throw new Error(`Post-extract audit failed: hardlink not allowed (${full})`);
      }
      const realFull = realpathSync(full);
      if (!realFull.startsWith(realRootPrefix)) {
        throw new Error(`Post-extract audit failed: resolved path escapes staging directory (${realFull})`);
      }
      if (st.isDirectory()) {
        walk(full);
      }
    }
  }

  walk(root);

  const requiredFiles = [
    join(root, 'bin', 'kotori.mjs'),
    join(root, 'dist', 'server.mjs'),
    join(root, 'dist', 'web', 'index.html'),
  ];
  for (const file of requiredFiles) {
    if (!existsSync(file) || !lstatSync(file).isFile()) {
      throw new Error(`Post-extract audit failed: missing required file ${file.slice(rootPrefix.length)}`);
    }
  }

  const migrationsDir = join(root, 'dist', 'migrations');
  if (!existsSync(migrationsDir) || !lstatSync(migrationsDir).isDirectory()) {
    throw new Error('Post-extract audit failed: missing required directory dist/migrations');
  }
}

function isSourceCheckoutDir(candidatePkgDir: string): boolean {
  return (
    existsSync(join(candidatePkgDir, 'package.json')) &&
    existsSync(join(candidatePkgDir, 'src', 'server', 'main.ts'))
  );
}

export function resolveInstallRoot(options?: ResolveInstallRootOptions): string {
  const explicit = options?.installDir?.trim();
  if (explicit) return resolve(explicit);

  const env = options?.env ?? process.env;
  const fromEnv = env['KOTORI_INSTALL_DIR']?.trim();
  if (fromEnv) return resolve(fromEnv);

  const modUrl = options?.moduleUrl ?? import.meta.url;
  let modPath: string | undefined;
  try {
    modPath = fileURLToPath(modUrl);
  } catch {
    modPath = undefined;
  }

  if (modPath) {
    // Standalone layout: <installRoot>/releases/vX.Y.Z/dist/server.mjs
    const file = basename(modPath);
    const distDir = dirname(modPath);
    const releaseDir = dirname(distDir);
    const releasesParent = dirname(releaseDir);
    if (
      file === 'server.mjs' &&
      basename(distDir) === 'dist' &&
      RELEASE_DIR_RE.test(basename(releaseDir)) &&
      basename(releasesParent) === 'releases'
    ) {
      return dirname(releasesParent);
    }

    // Source checkout detection:
    //   - bundled: packages/host-node/dist/server.mjs -> ../..
    //   - tsx/vitest: packages/host-node/src/cli/self-update.ts -> ../../..
    const candidates = [dirname(dirname(modPath)), dirname(dirname(dirname(modPath)))];
    for (const candidate of candidates) {
      if (isSourceCheckoutDir(candidate)) {
        throw new Error(
          [
            'Cannot run `kotori self-update` inside a source repository checkout.',
            'Update from source with `git pull && pnpm build`, or install the standalone desktop build via:',
            '  curl -LsSf https://raw.githubusercontent.com/codescv/kotori/main/install.sh | sh',
          ].join('\n'),
        );
      }
    }
  }

  throw new Error(
    [
      'Cannot determine Kotori standalone install root.',
      'Set KOTORI_INSTALL_DIR or install standalone via:',
      '  curl -LsSf https://raw.githubusercontent.com/codescv/kotori/main/install.sh | sh',
    ].join('\n'),
  );
}

interface SecureFetchOptions {
  readonly fetchImpl: typeof fetch;
  readonly allowInsecureLoopback: boolean;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly method?: 'GET' | 'HEAD';
}

interface SecureFetchResponse {
  readonly status: number;
  readonly finalUrl: string;
  readonly headers: Headers;
  readonly bytes: Uint8Array;
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const clHeader = response.headers.get('content-length');
  if (clHeader !== null) {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Download size (${declared} bytes) exceeds limit of ${maxBytes} bytes`);
    }
  }

  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`Download size exceeded limit of ${maxBytes} bytes`);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  const buf = new Uint8Array(await response.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new Error(`Download size (${buf.byteLength} bytes) exceeds limit of ${maxBytes} bytes`);
  }
  return buf;
}

async function secureFetch(rawUrl: string, options: SecureFetchOptions): Promise<SecureFetchResponse> {
  const urlValidation: UrlValidationOptions = { allowInsecureLoopback: options.allowInsecureLoopback };
  let currentUrl = validateDownloadUrl(rawUrl, urlValidation).toString();
  const method = options.method ?? 'GET';

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const reqInit: RequestInit = {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs),
      ...(options.headers ? { headers: options.headers } : {}),
    };
    const response = await options.fetchImpl(currentUrl, reqInit);

    // Also validate final response.url in case a custom/wrapped fetch resolved redirects internally.
    const observedFinal = response.url ? validateDownloadUrl(response.url, urlValidation).toString() : currentUrl;

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new Error(`Redirect (${response.status}) missing Location header from ${observedFinal}`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error(`Too many redirects (>${MAX_REDIRECTS}) while fetching ${rawUrl}`);
      }
      const nextUrl = new URL(location, observedFinal).toString();
      currentUrl = validateDownloadUrl(nextUrl, urlValidation).toString();
      continue;
    }

    const bytes = method === 'HEAD' ? new Uint8Array(0) : await readBoundedBytes(response, options.maxBytes);
    return {
      status: response.status,
      finalUrl: observedFinal,
      headers: response.headers,
      bytes,
    };
  }

  throw new Error(`Too many redirects while fetching ${rawUrl}`);
}

interface GitHubReleaseAsset {
  readonly name?: unknown;
  readonly browser_download_url?: unknown;
}

interface GitHubReleasePayload {
  readonly tag_name?: unknown;
  readonly assets?: unknown;
}

function buildDirectReleaseInfo(version: string, webBaseUrl: string, repo: string): ReleaseInfo {
  const tag = `v${version}`;
  const base = webBaseUrl.replace(/\/+$/, '');
  const tarballName = `kotori-desktop-${tag}.tar.gz`;
  const checksumName = `${tarballName}.sha256`;
  return {
    version,
    tag,
    tarballName,
    tarballUrl: `${base}/${repo}/releases/download/${tag}/${tarballName}`,
    checksumName,
    checksumUrl: `${base}/${repo}/releases/download/${tag}/${checksumName}`,
  };
}

function extractTagFromReleaseUrl(url: string): string | undefined {
  const match = /\/releases\/tag\/(v?\d+\.\d+\.\d+)(?:[/?#]|$)/.exec(url);
  return match?.[1] ? validateVersionTag(match[1]) : undefined;
}

function extractTagFromAtom(xml: string): string | undefined {
  const linkMatch = /<link[^>]+href="[^"]*\/releases\/tag\/(v?\d+\.\d+\.\d+)"/.exec(xml);
  if (linkMatch?.[1]) return validateVersionTag(linkMatch[1]);
  const idMatch = /<id>[^<]*\/(v?\d+\.\d+\.\d+)<\/id>/.exec(xml);
  if (idMatch?.[1]) return validateVersionTag(idMatch[1]);
  return undefined;
}

export async function discoverRelease(
  requestedVersion: string | undefined,
  options: {
    readonly repo: string;
    readonly apiBaseUrl: string;
    readonly webBaseUrl: string;
    readonly currentVersion: string;
    readonly fetchImpl: typeof fetch;
    readonly allowInsecureLoopback: boolean;
    readonly timeoutMs?: number;
  },
): Promise<ReleaseInfo> {
  const apiBase = options.apiBaseUrl.replace(/\/+$/, '');
  const webBase = options.webBaseUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `kotori-self-update/${options.currentVersion}`,
  };

  const apiUrl = requestedVersion
    ? `${apiBase}/repos/${options.repo}/releases/tags/v${requestedVersion}`
    : `${apiBase}/repos/${options.repo}/releases/latest`;

  const apiRes = await secureFetch(apiUrl, {
    fetchImpl: options.fetchImpl,
    allowInsecureLoopback: options.allowInsecureLoopback,
    maxBytes: MAX_METADATA_BYTES,
    timeoutMs,
    headers,
  });

  if (apiRes.status === 200) {
    let payload: GitHubReleasePayload;
    try {
      payload = JSON.parse(new TextDecoder().decode(apiRes.bytes)) as GitHubReleasePayload;
    } catch {
      throw new Error(`Invalid JSON from release API (${apiUrl})`);
    }

    if (typeof payload.tag_name !== 'string') {
      throw new Error(`Release API response missing tag_name (${apiUrl})`);
    }
    const version = validateVersionTag(payload.tag_name);
    if (requestedVersion && version !== requestedVersion) {
      throw new Error(`Release API returned v${version}, expected v${requestedVersion}`);
    }

    const tag = `v${version}`;
    const tarballName = `kotori-desktop-${tag}.tar.gz`;
    const checksumName = `${tarballName}.sha256`;
    const assets = Array.isArray(payload.assets) ? (payload.assets as GitHubReleaseAsset[]) : [];

    const tarballAsset = assets.find((a) => a.name === tarballName);
    const checksumAsset = assets.find((a) => a.name === checksumName);

    if (!tarballAsset || typeof tarballAsset.browser_download_url !== 'string') {
      throw new Error(`Release ${tag} is missing required asset ${tarballName}`);
    }
    if (!checksumAsset || typeof checksumAsset.browser_download_url !== 'string') {
      throw new Error(`Release ${tag} is missing required checksum asset ${checksumName} (fail-closed)`);
    }

    const urlValidation: UrlValidationOptions = { allowInsecureLoopback: options.allowInsecureLoopback };
    const tarballUrl = validateDownloadUrl(tarballAsset.browser_download_url, urlValidation).toString();
    const checksumUrl = validateDownloadUrl(checksumAsset.browser_download_url, urlValidation).toString();

    return { version, tag, tarballName, tarballUrl, checksumName, checksumUrl };
  }

  if (apiRes.status === 403 || apiRes.status === 429) {
    if (requestedVersion) {
      return buildDirectReleaseInfo(requestedVersion, webBase, options.repo);
    }

    // Fallback 1: follow `${webBase}/${repo}/releases/latest` redirect to extract tag from final URL.
    const latestWebUrl = `${webBase}/${options.repo}/releases/latest`;
    const redirectRes = await secureFetch(latestWebUrl, {
      fetchImpl: options.fetchImpl,
      allowInsecureLoopback: options.allowInsecureLoopback,
      maxBytes: MAX_METADATA_BYTES,
      timeoutMs,
      method: 'HEAD',
      headers: { 'User-Agent': `kotori-self-update/${options.currentVersion}` },
    });
    const fromRedirect = extractTagFromReleaseUrl(redirectRes.finalUrl);
    if (fromRedirect) {
      return buildDirectReleaseInfo(fromRedirect, webBase, options.repo);
    }

    // Fallback 2: parse `${webBase}/${repo}/releases.atom`.
    const atomUrl = `${webBase}/${options.repo}/releases.atom`;
    const atomRes = await secureFetch(atomUrl, {
      fetchImpl: options.fetchImpl,
      allowInsecureLoopback: options.allowInsecureLoopback,
      maxBytes: MAX_METADATA_BYTES,
      timeoutMs,
      headers: { 'User-Agent': `kotori-self-update/${options.currentVersion}` },
    });
    if (atomRes.status === 200) {
      const fromAtom = extractTagFromAtom(new TextDecoder().decode(atomRes.bytes));
      if (fromAtom) {
        return buildDirectReleaseInfo(fromAtom, webBase, options.repo);
      }
    }

    throw new Error(`GitHub API rate-limited (HTTP ${apiRes.status}) and fallback release discovery failed`);
  }

  if (apiRes.status === 404) {
    throw new Error(
      requestedVersion
        ? `Release v${requestedVersion} not found for ${options.repo}`
        : `No releases found for ${options.repo}`,
    );
  }

  throw new Error(`Release lookup failed with HTTP ${apiRes.status} (${apiUrl})`);
}

function readInstalledVersion(installRoot: string, fallbackVersion: string): string {
  const versionFile = join(installRoot, 'current', 'VERSION');
  if (existsSync(versionFile)) {
    try {
      return validateVersionTag(readFileSync(versionFile, 'utf8'));
    } catch {
      // fall through to fallbackVersion
    }
  }
  return validateVersionTag(fallbackVersion);
}

function readCurrentReleaseName(installRoot: string): string | undefined {
  const currentLink = join(installRoot, 'current');
  try {
    const target = readlinkSync(currentLink);
    const name = basename(target);
    return RELEASE_DIR_RE.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

function pruneOldReleases(releasesDir: string, activeTag: string, previousTag: string | undefined, activeStagingName?: string): void {
  const entries = readdirSync(releasesDir);
  const versionDirs = entries
    .filter((entry) => RELEASE_DIR_RE.test(entry))
    .filter((entry) => {
      try {
        return lstatSync(join(releasesDir, entry)).isDirectory();
      } catch {
        return false;
      }
    });

  const keep = new Set<string>([activeTag]);
  if (previousTag && previousTag !== activeTag && versionDirs.includes(previousTag)) {
    keep.add(previousTag);
  } else {
    // Keep the highest other semver release as the 1 rollback copy.
    const others = versionDirs
      .filter((entry) => entry !== activeTag)
      .sort((a, b) => compareSemver(b, a));
    const fallbackPrev = others[0];
    if (fallbackPrev) keep.add(fallbackPrev);
  }

  for (const entry of versionDirs) {
    if (!keep.has(entry)) {
      rmSync(join(releasesDir, entry), { recursive: true, force: true });
    }
  }

  // Sweep stale .staging-* / .backup-* directories left behind by interrupted runs.
  const staleCutoff = Date.now() - STALE_TEMP_AGE_MS;
  for (const entry of entries) {
    if (entry === activeStagingName) continue;
    if (!entry.startsWith('.staging-') && !entry.startsWith('.backup-')) continue;
    const full = join(releasesDir, entry);
    try {
      const st = lstatSync(full);
      if (st.isDirectory() && st.mtimeMs < staleCutoff) {
        rmSync(full, { recursive: true, force: true });
      }
    } catch {
      // Ignore concurrent cleanup
    }
  }
}

export async function runSelfUpdate(
  argv: readonly string[],
  options: SelfUpdateOptions = {},
): Promise<SelfUpdateResult> {
  const out = options.stdout ?? ((line: string) => console.log(line));
  const args = parseSelfUpdateArgs(argv);

  if (args.help) {
    out(formatSelfUpdateHelp());
    const ver = validateVersionTag(options.currentVersion ?? KOTORI_VERSION);
    return { status: 'help', currentVersion: ver, targetVersion: ver };
  }

  const installRoot = resolveInstallRoot({
    ...(options.installDir !== undefined ? { installDir: options.installDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.moduleUrl !== undefined ? { moduleUrl: options.moduleUrl } : {}),
  });

  const currentVersion = readInstalledVersion(installRoot, options.currentVersion ?? KOTORI_VERSION);
  const repo = options.repo ?? DEFAULT_REPO;
  const apiBaseUrl = options.apiBaseUrl ?? DEFAULT_API_BASE_URL;
  const webBaseUrl = options.webBaseUrl ?? DEFAULT_WEB_BASE_URL;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const allowInsecureLoopback = options.allowInsecureLoopback === true;

  const metadataTimeoutMs = options.timeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;
  const downloadTimeoutMs = options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;

  const release = await discoverRelease(args.version, {
    repo,
    apiBaseUrl,
    webBaseUrl,
    currentVersion,
    fetchImpl,
    allowInsecureLoopback,
    timeoutMs: metadataTimeoutMs,
  });

  const cmp = compareSemver(release.version, currentVersion);

  if (args.check) {
    if (cmp > 0) {
      out(`[kotori] Update available: v${currentVersion} -> v${release.version}`);
      return { status: 'update-available', currentVersion, targetVersion: release.version, installRoot };
    }
    if (cmp === 0) {
      out(`[kotori] Kotori is up to date (v${currentVersion}).`);
    } else {
      out(`[kotori] Installed version v${currentVersion} is newer than target v${release.version}.`);
    }
    return { status: 'up-to-date', currentVersion, targetVersion: release.version, installRoot };
  }

  if (cmp <= 0 && !args.force) {
    if (cmp === 0) {
      out(`[kotori] Kotori is already up to date (v${currentVersion}). Use --force to reinstall.`);
    } else {
      out(`[kotori] Installed version v${currentVersion} is newer than v${release.version}. Use --force to install anyway.`);
    }
    return { status: 'up-to-date', currentVersion, targetVersion: release.version, installRoot };
  }

  const reqHeaders = { 'User-Agent': `kotori-self-update/${currentVersion}` };

  // 1. Download mandatory SHA-256 checksum first (fail-closed).
  const checksumRes = await secureFetch(release.checksumUrl, {
    fetchImpl,
    allowInsecureLoopback,
    maxBytes: MAX_CHECKSUM_BYTES,
    timeoutMs: metadataTimeoutMs,
    headers: reqHeaders,
  });
  if (checksumRes.status !== 200) {
    throw new Error(`Failed to download checksum asset ${release.checksumName} (HTTP ${checksumRes.status})`);
  }
  const expectedSha256 = parseSha256File(new TextDecoder().decode(checksumRes.bytes), release.tarballName);

  // 2. Download release tarball (capped at 50 MiB).
  const tarballRes = await secureFetch(release.tarballUrl, {
    fetchImpl,
    allowInsecureLoopback,
    maxBytes: MAX_DOWNLOAD_BYTES,
    timeoutMs: downloadTimeoutMs,
    headers: reqHeaders,
  });
  if (tarballRes.status !== 200) {
    throw new Error(`Failed to download release archive ${release.tarballName} (HTTP ${tarballRes.status})`);
  }

  // 3. Verify SHA-256 before writing/extracting.
  verifySha256(tarballRes.bytes, expectedSha256);

  // 4. Stage, audit tar listing, extract, audit extracted files, atomically activate.
  const releasesDir = join(installRoot, 'releases');
  mkdirSync(releasesDir, { recursive: true });
  const stagingDir = mkdtempSync(join(releasesDir, '.staging-'));
  const previousReleaseName = readCurrentReleaseName(installRoot);
  const targetReleaseDir = join(releasesDir, release.tag);
  let backupDir: string | undefined;
  let movedIntoTarget = false;

  try {
    const tarballPath = join(stagingDir, release.tarballName);
    const extractDir = join(stagingDir, 'extract');
    mkdirSync(extractDir, { recursive: true });
    writeFileSync(tarballPath, tarballRes.bytes);

    const listing = execFileSync('tar', ['-tzf', tarballPath], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    auditTarEntries(listing.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.length > 0));

    execFileSync('tar', ['--no-same-owner', '-xzf', tarballPath, '-C', extractDir]);
    auditExtractedDir(extractDir);
    chmodSync(extractDir, 0o755);
    chmodSync(join(extractDir, 'bin', 'kotori.mjs'), 0o755);

    if (existsSync(targetReleaseDir)) {
      backupDir = join(releasesDir, `.backup-${release.tag}-${process.pid}-${randomBytes(4).toString('hex')}`);
      renameSync(targetReleaseDir, backupDir);
    }

    renameSync(extractDir, targetReleaseDir);
    movedIntoTarget = true;

    const tmpLink = join(installRoot, `current.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
    const currentLink = join(installRoot, 'current');
    try {
      symlinkSync(`releases/${release.tag}`, tmpLink);
      renameSync(tmpLink, currentLink);
    } catch (linkError) {
      rmSync(tmpLink, { force: true });
      throw linkError;
    }

    if (backupDir) {
      rmSync(backupDir, { recursive: true, force: true });
      backupDir = undefined;
    }

    pruneOldReleases(releasesDir, release.tag, previousReleaseName, basename(stagingDir));
  } catch (error) {
    if (backupDir) {
      if (movedIntoTarget) {
        rmSync(targetReleaseDir, { recursive: true, force: true });
      }
      if (!existsSync(targetReleaseDir) && existsSync(backupDir)) {
        try {
          renameSync(backupDir, targetReleaseDir);
        } catch {
          // Best-effort rollback
        }
      }
    }
    throw error;
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }

  out(`[kotori] Updated Kotori: v${currentVersion} -> v${release.version}`);
  return {
    status: 'updated',
    currentVersion,
    targetVersion: release.version,
    installRoot,
  };
}
