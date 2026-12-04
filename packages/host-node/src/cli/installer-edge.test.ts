/**
 * Adversarial edge-case coverage for `install.sh` and `kotori self-update`:
 *  - install.sh idempotency (same version twice) with spaces / quotes / `$(...)` in paths
 *  - install.sh fail-closed on symlink / hardlink tarballs and checksum mismatches
 *  - self-update streaming size cap when Content-Length is absent (chunked)
 *  - self-update following the real GitHub redirect chain (github.com -> release-assets)
 *    and rejecting an HTTPS -> HTTP downgrade hop
 *  - self-update upgrade when the target release dir already exists (post-rollback)
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_CHECKSUM_BYTES, MAX_DOWNLOAD_BYTES, resolveInstallRoot, runSelfUpdate } from './self-update';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const INSTALL_SCRIPT = join(REPO_ROOT, 'install.sh');

const tempDirs: string[] = [];
function makeTempDir(prefix = 'kotori-edge-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeRelease {
  readonly archiveName: string;
  readonly archiveBytes: Buffer;
  readonly checksumText: string;
}

/** Minimal release whose bin/kotori.mjs answers `--version` like the real one. */
function createFakeRelease(version: string, customize?: (stageDir: string) => void): FakeRelease {
  const workDir = makeTempDir('kotori-edge-tar-');
  const stage = join(workDir, 'stage');
  mkdirSync(join(stage, 'bin'), { recursive: true });
  mkdirSync(join(stage, 'dist', 'migrations'), { recursive: true });
  mkdirSync(join(stage, 'dist', 'web'), { recursive: true });
  writeFileSync(join(stage, 'VERSION'), `${version}\n`);
  writeFileSync(join(stage, 'bin', 'kotori.mjs'), `#!/usr/bin/env node\nconsole.log('kotori ${version}');\n`);
  chmodSync(join(stage, 'bin', 'kotori.mjs'), 0o755);
  writeFileSync(join(stage, 'dist', 'server.mjs'), `export const v = '${version}';\n`);
  writeFileSync(join(stage, 'dist', 'migrations', '001_init.sql'), 'SELECT 1;\n');
  writeFileSync(join(stage, 'dist', 'web', 'index.html'), '<!doctype html>\n');
  if (customize) customize(stage);
  const archiveName = `kotori-desktop-v${version}.tar.gz`;
  const archivePath = join(workDir, archiveName);
  execFileSync('tar', ['-czf', archivePath, '-C', stage, 'VERSION', 'bin', 'dist'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const archiveBytes = readFileSync(archivePath);
  const sha = createHash('sha256').update(archiveBytes).digest('hex');
  return { archiveName, archiveBytes, checksumText: `${sha}  ${archiveName}\n` };
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** Serves `/releases/download/v<ver>/<asset>` for the given releases. */
function releaseHandler(releases: Map<string, FakeRelease & { readonly checksumOverride?: string }>) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const m = /^\/releases\/download\/v([^/]+)\/([^/]+)$/.exec(req.url ?? '');
    const rel = m?.[1] ? releases.get(m[1]) : undefined;
    if (rel && m?.[2] === rel.archiveName) {
      res.writeHead(200);
      res.end(rel.archiveBytes);
      return;
    }
    if (rel && m?.[2] === `${rel.archiveName}.sha256`) {
      res.writeHead(200);
      res.end(rel.checksumOverride ?? rel.checksumText);
      return;
    }
    res.writeHead(404);
    res.end();
  };
}

function nodeOnlyPath(): string {
  const binDir = makeTempDir('kotori-edge-node-');
  symlinkSync(process.execPath, join(binDir, 'node'));
  return [binDir, '/usr/bin', '/bin'].filter((d) => existsSync(d)).join(':');
}

async function runInstall(env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('sh', [INSTALL_SCRIPT], { env, encoding: 'utf8' });
    return { code: 0, stdout, stderr };
  } catch (error: unknown) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

describe('install.sh edge cases', () => {
  it('is idempotent for the same version with spaces, quotes and $(...) in every path', async () => {
    const rel = createFakeRelease('1.2.3');
    const server = await startServer(releaseHandler(new Map([['1.2.3', rel]])));
    try {
      const root = makeTempDir('kotori edge \'q-');
      const home = join(root, "ho me'q");
      const installDir = join(root, "inst dir'x");
      const binDir = join(root, "b in'$(touch PWNED)`touch PWNED2`");
      mkdirSync(home, { recursive: true });
      const env = {
        HOME: home,
        PATH: nodeOnlyPath(),
        TMPDIR: tmpdir(),
        KOTORI_BASE_URL: server.url,
        KOTORI_VERSION: 'v1.2.3',
        KOTORI_INSTALL_DIR: installDir,
        KOTORI_BIN_DIR: binDir,
      };

      for (let i = 0; i < 2; i += 1) {
        const r = await runInstall(env);
        expect(r.stderr).toBe('');
        expect(r.code).toBe(0);
        expect(r.stdout).toContain('Installed kotori 1.2.3');
      }

      // No nesting of the staging dir inside the existing release, no leftovers.
      expect(readlinkSync(join(installDir, 'current'))).toBe('releases/v1.2.3');
      expect(readdirSync(join(installDir, 'releases'))).toEqual(['v1.2.3']);
      expect(readdirSync(join(installDir, 'releases', 'v1.2.3')).sort()).toEqual(['VERSION', 'bin', 'dist']);
      expect(readdirSync(installDir).sort()).toEqual(['current', 'releases']);
      expect(readdirSync(binDir)).toEqual(['kotori']);

      // Wrapper works from a clean env without KOTORI_INSTALL_DIR, and nothing was injected.
      const { stdout } = await execFileAsync(join(binDir, 'kotori'), ['--version'], {
        env: { HOME: home, PATH: env.PATH },
        encoding: 'utf8',
      });
      expect(stdout.trim()).toBe('kotori 1.2.3');
      const allNames = [root, home, installDir, binDir, process.cwd()].flatMap((d) => readdirSync(d));
      expect(allNames).not.toContain('PWNED');
      expect(allNames).not.toContain('PWNED2');
    } finally {
      await server.close();
    }
  }, 60_000);

  it('fails closed on symlink / hardlink tarballs and checksum mismatch, leaving current intact', async () => {
    const outside = makeTempDir('kotori-edge-outside-');
    writeFileSync(join(outside, 'victim'), 'victim');
    const good = createFakeRelease('1.0.0');
    const symlinkRel = createFakeRelease('1.0.1', (stage) => symlinkSync(outside, join(stage, 'dist', 'web', 'esc')));
    const hardlinkRel = createFakeRelease('1.0.2', (stage) =>
      linkSync(join(stage, 'dist', 'server.mjs'), join(stage, 'dist', 'web', 'hl.mjs')),
    );
    const badSha = createFakeRelease('1.0.3');
    const wrongName = createFakeRelease('1.0.4');
    const releases = new Map<string, FakeRelease & { readonly checksumOverride?: string }>([
      ['1.0.0', good],
      ['1.0.1', symlinkRel],
      ['1.0.2', hardlinkRel],
      ['1.0.3', { ...badSha, checksumOverride: `${'0'.repeat(64)}  ${badSha.archiveName}\n` }],
      ['1.0.4', { ...wrongName, checksumOverride: wrongName.checksumText.replace(wrongName.archiveName, 'other.tar.gz') }],
    ]);
    const server = await startServer(releaseHandler(releases));
    try {
      const home = makeTempDir('kotori-edge-home-');
      const base = { HOME: home, PATH: nodeOnlyPath(), TMPDIR: tmpdir(), KOTORI_BASE_URL: server.url };
      const installDir = join(home, '.local', 'share', 'kotori');

      expect((await runInstall({ ...base, KOTORI_VERSION: 'v1.0.0' })).code).toBe(0);

      const cases: Array<[string, RegExp]> = [
        ['v1.0.1', /Symlink not allowed/],
        ['v1.0.2', /Hardlink not allowed/],
        ['v1.0.3', /SHA-256 mismatch/],
        ['v1.0.4', /does not contain a valid SHA-256 entry/],
      ];
      for (const [ver, pattern] of cases) {
        const r = await runInstall({ ...base, KOTORI_VERSION: ver });
        expect(r.code, ver).not.toBe(0);
        expect(r.stderr, ver).toMatch(pattern);
        expect(readlinkSync(join(installDir, 'current'))).toBe('releases/v1.0.0');
        expect(readdirSync(join(installDir, 'releases'))).toEqual(['v1.0.0']);
      }
      expect(readdirSync(outside)).toEqual(['victim']);
      expect(readFileSync(join(outside, 'victim'), 'utf8')).toBe('victim');
    } finally {
      await server.close();
    }
  }, 60_000);
});

describe('self-update edge cases', () => {
  function seed(installRoot: string, version: string, activate: boolean): void {
    const dir = join(installRoot, 'releases', `v${version}`);
    mkdirSync(join(dir, 'bin'), { recursive: true });
    mkdirSync(join(dir, 'dist', 'migrations'), { recursive: true });
    mkdirSync(join(dir, 'dist', 'web'), { recursive: true });
    writeFileSync(join(dir, 'VERSION'), `${version}\n`);
    writeFileSync(join(dir, 'bin', 'kotori.mjs'), '');
    writeFileSync(join(dir, 'dist', 'server.mjs'), '');
    writeFileSync(join(dir, 'dist', 'web', 'index.html'), '');
    if (activate) {
      rmSync(join(installRoot, 'current'), { force: true });
      symlinkSync(`releases/v${version}`, join(installRoot, 'current'));
    }
  }

  function apiPayload(baseUrl: string, rel: FakeRelease, version: string): string {
    return JSON.stringify({
      tag_name: `v${version}`,
      assets: [
        { name: rel.archiveName, browser_download_url: `${baseUrl}/tar` },
        { name: `${rel.archiveName}.sha256`, browser_download_url: `${baseUrl}/sha` },
      ],
    });
  }

  it('enforces the size cap on chunked responses without Content-Length (tarball and checksum)', async () => {
    const installRoot = makeTempDir();
    seed(installRoot, '0.1.46', true);
    const rel = createFakeRelease('0.1.47');
    let mode: 'big-tar' | 'big-sha' = 'big-tar';
    let baseUrl = '';
    const server = await startServer((req, res) => {
      if (req.url === '/repos/codescv/kotori/releases/latest') {
        res.writeHead(200);
        res.end(apiPayload(baseUrl, rel, '0.1.47'));
        return;
      }
      const streamOversized = (limit: number): void => {
        // Chunked transfer encoding: no Content-Length header at all.
        res.writeHead(200, { 'transfer-encoding': 'chunked' });
        const chunk = Buffer.alloc(1024 * 1024, 0x61);
        let sent = 0;
        const pump = (): void => {
          while (sent <= limit + chunk.length) {
            sent += chunk.length;
            if (!res.write(chunk)) {
              res.once('drain', pump);
              return;
            }
          }
          res.end();
        };
        res.on('error', () => undefined);
        pump();
      };
      if (req.url === '/sha') {
        if (mode === 'big-sha') {
          res.writeHead(200, { 'transfer-encoding': 'chunked' });
          res.end(`${rel.checksumText}${'#'.repeat(MAX_CHECKSUM_BYTES + 1)}`);
          return;
        }
        res.writeHead(200);
        res.end(rel.checksumText);
        return;
      }
      if (req.url === '/tar') {
        streamOversized(MAX_DOWNLOAD_BYTES);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    baseUrl = server.url;
    const opts = {
      installDir: installRoot,
      apiBaseUrl: server.url,
      webBaseUrl: server.url,
      allowInsecureLoopback: true,
      stdout: () => undefined,
    };
    try {
      mode = 'big-tar';
      await expect(runSelfUpdate([], opts)).rejects.toThrow(/exceeded limit/);
      mode = 'big-sha';
      await expect(runSelfUpdate([], opts)).rejects.toThrow(/exceeded limit/);
      expect(readlinkSync(join(installRoot, 'current'))).toBe('releases/v0.1.46');
      expect(readdirSync(join(installRoot, 'releases'))).toEqual(['v0.1.46']);
    } finally {
      await server.close();
    }
  }, 60_000);

  it('follows the real GitHub redirect chain over HTTPS and rejects an HTTP downgrade hop', async () => {
    const installRoot = makeTempDir();
    seed(installRoot, '0.1.46', true);
    const rel = createFakeRelease('0.1.47');
    const dl = `https://github.com/codescv/kotori/releases/download/v0.1.47/${rel.archiveName}`;
    let downgrade = false;
    const seen: string[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seen.push(url);
      expect(init?.redirect).toBe('manual');
      if (url === 'https://api.github.com/repos/codescv/kotori/releases/latest') {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.1.47',
            assets: [
              { name: rel.archiveName, browser_download_url: dl },
              { name: `${rel.archiveName}.sha256`, browser_download_url: `${dl}.sha256` },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === dl || url === `${dl}.sha256`) {
        const scheme = downgrade ? 'http' : 'https';
        const suffix = url.endsWith('.sha256') ? 'sha' : 'tar';
        return new Response(null, {
          status: 302,
          headers: { location: `${scheme}://release-assets.githubusercontent.com/github-production-release-asset/${suffix}?sig=x` },
        });
      }
      if (url.startsWith('https://release-assets.githubusercontent.com/')) {
        return new Response(url.includes('/sha?') ? rel.checksumText : new Uint8Array(rel.archiveBytes), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    };

    downgrade = true;
    await expect(runSelfUpdate([], { installDir: installRoot, fetchImpl: fakeFetch, stdout: () => undefined })).rejects.toThrow(
      /HTTPS required/,
    );
    expect(readlinkSync(join(installRoot, 'current'))).toBe('releases/v0.1.46');
    expect(seen.some((u) => u.startsWith('http://'))).toBe(false);

    downgrade = false;
    const res = await runSelfUpdate([], { installDir: installRoot, fetchImpl: fakeFetch, stdout: () => undefined });
    expect(res.status).toBe('updated');
    expect(readlinkSync(join(installRoot, 'current'))).toBe('releases/v0.1.47');
    expect(seen).toContain('https://release-assets.githubusercontent.com/github-production-release-asset/tar?sig=x');
  });

  it('upgrades even when the target release dir already exists (e.g. after a rollback)', async () => {
    const installRoot = makeTempDir();
    // State after `KOTORI_VERSION=v0.1.46 install.sh` while v0.1.47 was installed:
    // current -> v0.1.46, and v0.1.47 is kept as the rollback copy.
    seed(installRoot, '0.1.47', false);
    seed(installRoot, '0.1.46', true);
    const rel = createFakeRelease('0.1.47');
    let baseUrl = '';
    const server = await startServer((req, res) => {
      if (req.url === '/repos/codescv/kotori/releases/latest') {
        res.writeHead(200);
        res.end(apiPayload(baseUrl, rel, '0.1.47'));
      } else if (req.url === '/tar') {
        res.writeHead(200);
        res.end(rel.archiveBytes);
      } else if (req.url === '/sha') {
        res.writeHead(200);
        res.end(rel.checksumText);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    baseUrl = server.url;
    try {
      const res = await runSelfUpdate([], {
        installDir: installRoot,
        apiBaseUrl: server.url,
        webBaseUrl: server.url,
        allowInsecureLoopback: true,
        stdout: () => undefined,
      });
      expect(res.status).toBe('updated');
      expect(readlinkSync(join(installRoot, 'current'))).toBe('releases/v0.1.47');
      expect(readFileSync(join(installRoot, 'current', 'bin', 'kotori.mjs'), 'utf8')).toContain('kotori 0.1.47');
      expect(readdirSync(join(installRoot, 'releases')).sort()).toEqual(['v0.1.46', 'v0.1.47']);
    } finally {
      await server.close();
    }
  });

  it('infers the install root from a module URL whose path has spaces and quotes', () => {
    const root = join(makeTempDir("kotori edge 'root-"), "inst dir'x");
    const moduleUrl = pathToFileURL(join(root, 'releases', 'v0.1.46', 'dist', 'server.mjs')).href;
    expect(resolveInstallRoot({ env: {}, moduleUrl })).toBe(root);
  });

  it('keeps install.sh strictly ASCII and POSIX-valid for macOS bash 3.2 /bin/sh', () => {
    const script = readFileSync(INSTALL_SCRIPT, 'utf8');
    // macOS /bin/sh (bash 3.2) treats UTF-8 lead bytes (e.g. `…` U+2026) directly
    // following `$VAR` as identifier-continuation bytes, causing `VAR?: unbound variable`.
    expect(/[^\x00-\x7f]/.test(script)).toBe(false);
    execFileSync('sh', ['-n', INSTALL_SCRIPT]);
    execFileSync('bash', ['--posix', '-n', INSTALL_SCRIPT]);
  });
});
