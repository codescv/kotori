import { execFileSync } from 'node:child_process';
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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KOTORI_VERSION } from '../server/context';
import { formatHelp, main } from '../server/main';
import {
  auditExtractedDir,
  auditTarEntries,
  compareSemver,
  MAX_DOWNLOAD_BYTES,
  parseSelfUpdateArgs,
  parseSha256File,
  resolveInstallRoot,
  runSelfUpdate,
  validateDownloadUrl,
  validateVersionTag,
  verifySha256,
} from './self-update';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'kotori-su-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(data: Buffer | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function createReleaseTarball(
  version: string,
  customize?: (stageDir: string) => void,
): { readonly archiveName: string; readonly archiveBytes: Buffer; readonly checksumText: string } {
  const workDir = makeTempDir('kotori-tar-');
  const stageDir = join(workDir, 'stage');
  mkdirSync(join(stageDir, 'bin'), { recursive: true });
  mkdirSync(join(stageDir, 'dist', 'migrations'), { recursive: true });
  mkdirSync(join(stageDir, 'dist', 'web'), { recursive: true });

  writeFileSync(join(stageDir, 'VERSION'), `${version}\n`, 'utf8');
  writeFileSync(join(stageDir, 'bin', 'kotori.mjs'), `#!/usr/bin/env node\nconsole.log('kotori ${version}');\n`, 'utf8');
  chmodSync(join(stageDir, 'bin', 'kotori.mjs'), 0o755);
  writeFileSync(join(stageDir, 'dist', 'server.mjs'), `export const version = '${version}';\n`, 'utf8');
  writeFileSync(join(stageDir, 'dist', 'migrations', '001_init.sql'), 'CREATE TABLE IF NOT EXISTS t (id INTEGER);\n', 'utf8');
  writeFileSync(join(stageDir, 'dist', 'web', 'index.html'), `<!doctype html><title>Kotori ${version}</title>\n`, 'utf8');

  if (customize) customize(stageDir);

  const archiveName = `kotori-desktop-v${version}.tar.gz`;
  const archivePath = join(workDir, archiveName);
  execFileSync('tar', ['-czf', archivePath, '-C', stageDir, 'VERSION', 'bin', 'dist'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const archiveBytes = readFileSync(archivePath);
  const checksumText = `${sha256Hex(archiveBytes)}  ${archiveName}\n`;
  return { archiveName, archiveBytes, checksumText };
}

function seedInstalledVersion(installRoot: string, version: string, activate = true): void {
  const relDir = join(installRoot, 'releases', `v${version}`);
  mkdirSync(join(relDir, 'bin'), { recursive: true });
  mkdirSync(join(relDir, 'dist', 'migrations'), { recursive: true });
  mkdirSync(join(relDir, 'dist', 'web'), { recursive: true });
  writeFileSync(join(relDir, 'VERSION'), `${version}\n`, 'utf8');
  writeFileSync(join(relDir, 'bin', 'kotori.mjs'), `#!/usr/bin/env node\nconsole.log('kotori ${version}');\n`, 'utf8');
  writeFileSync(join(relDir, 'dist', 'server.mjs'), `export const version = '${version}';\n`, 'utf8');
  writeFileSync(join(relDir, 'dist', 'web', 'index.html'), '<!doctype html>\n', 'utf8');
  if (activate) {
    const link = join(installRoot, 'current');
    rmSync(link, { force: true });
    symlinkSync(`releases/v${version}`, link);
  }
}

async function startFixtureServer(
  handler: (req: IncomingMessage, res: ServerResponse, baseUrl: string) => void,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  let baseUrl = '';
  const server = createServer((req, res) => handler(req, res, baseUrl));
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind fixture server');
  baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    url: baseUrl,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe('self-update unit & security controls', () => {
  it('validates strict semver tags and rejects malformed inputs', () => {
    expect(validateVersionTag('0.1.46')).toBe('0.1.46');
    expect(validateVersionTag('v0.1.47')).toBe('0.1.47');
    expect(validateVersionTag('  v1.2.3  ')).toBe('1.2.3');

    for (const bad of ['', '1.2', 'v1.2.3-beta.1', 'v1.2.3+build', '../0.1.47', '0.1.47/../../etc', 'vv0.1.47', 'latest']) {
      expect(() => validateVersionTag(bad)).toThrow(/Invalid version tag/);
    }

    expect(compareSemver('0.1.47', '0.1.46')).toBe(1);
    expect(compareSemver('0.1.46', '0.1.46')).toBe(0);
    expect(compareSemver('0.1.45', '0.1.46')).toBe(-1);
    expect(compareSemver('1.0.0', '0.99.99')).toBe(1);
  });

  it('parses CLI flags for self-update', () => {
    expect(parseSelfUpdateArgs([])).toEqual({ check: false, force: false, help: false });
    expect(parseSelfUpdateArgs(['--check', '--force', '--version', 'v0.1.47'])).toEqual({
      check: true,
      force: true,
      help: false,
      version: '0.1.47',
    });
    expect(parseSelfUpdateArgs(['--version=0.2.0'])).toEqual({
      check: false,
      force: false,
      help: false,
      version: '0.2.0',
    });
    expect(parseSelfUpdateArgs(['-h'])).toEqual({ check: false, force: false, help: true });
    expect(() => parseSelfUpdateArgs(['--version'])).toThrow(/Missing value/);
    expect(() => parseSelfUpdateArgs(['--version', 'not-semver'])).toThrow(/Invalid version tag/);
    expect(() => parseSelfUpdateArgs(['--bogus'])).toThrow(/Unknown self-update option/);
  });

  it('enforces HTTPS and GitHub host allowlist on download URLs', () => {
    expect(validateDownloadUrl('https://github.com/codescv/kotori/releases/latest').hostname).toBe('github.com');
    expect(validateDownloadUrl('https://api.github.com/repos/codescv/kotori/releases/latest').hostname).toBe('api.github.com');
    expect(validateDownloadUrl('https://objects.githubusercontent.com/abc/kotori.tar.gz').hostname).toBe('objects.githubusercontent.com');
    expect(validateDownloadUrl('https://release-assets.githubusercontent.com/abc/kotori.tar.gz').hostname).toBe('release-assets.githubusercontent.com');

    expect(() => validateDownloadUrl('http://github.com/codescv/kotori')).toThrow(/HTTPS required/);
    expect(() => validateDownloadUrl('https://evil.example.com/kotori.tar.gz')).toThrow(/Disallowed download host/);
    expect(() => validateDownloadUrl('https://github.com.evil.com/kotori.tar.gz')).toThrow(/Disallowed download host/);
    expect(() => validateDownloadUrl('https://user:pass@github.com/codescv/kotori')).toThrow(/credentials/);
    expect(() => validateDownloadUrl('http://127.0.0.1:8080/kotori.tar.gz')).toThrow(/HTTPS required/);

    // Explicit test-only option permits loopback HTTP only.
    expect(validateDownloadUrl('http://127.0.0.1:8080/kotori.tar.gz', { allowInsecureLoopback: true }).hostname).toBe('127.0.0.1');
    expect(() => validateDownloadUrl('http://evil.example.com/kotori.tar.gz', { allowInsecureLoopback: true })).toThrow(/HTTPS required/);
    expect(() => validateDownloadUrl('https://evil.example.com/kotori.tar.gz', { allowInsecureLoopback: true })).toThrow(/Disallowed download host/);
  });

  it('parses and verifies SHA-256 checksums fail-closed', () => {
    const payload = Buffer.from('kotori-release-bytes');
    const goodHex = sha256Hex(payload);
    const parsed = parseSha256File(`${goodHex}  kotori-desktop-v0.1.47.tar.gz\n`, 'kotori-desktop-v0.1.47.tar.gz');
    expect(parsed).toBe(goodHex);

    expect(() => verifySha256(payload, parsed)).not.toThrow();
    expect(() => verifySha256(Buffer.from('tampered'), parsed)).toThrow(/SHA-256 checksum mismatch/);
    expect(() => verifySha256(payload, 'not-a-hex-digest')).toThrow(/Malformed expected SHA-256/);
    expect(() => parseSha256File('', 'kotori-desktop-v0.1.47.tar.gz')).toThrow(/empty/);
    expect(() => parseSha256File(`${goodHex}  other-file.tar.gz\n`, 'kotori-desktop-v0.1.47.tar.gz')).toThrow(/does not contain/);
  });

  it('audits tar entry listings strictly against traversal and unapproved paths', () => {
    expect(() =>
      auditTarEntries(['VERSION', 'bin/', 'bin/kotori.mjs', 'dist/', 'dist/server.mjs', 'dist/migrations/001_init.sql', 'dist/web/index.html']),
    ).not.toThrow();

    expect(() => auditTarEntries([])).toThrow(/empty/);
    expect(() => auditTarEntries(['/etc/passwd'])).toThrow(/absolute path/);
    expect(() => auditTarEntries(['dist/../../etc/passwd'])).toThrow(/unsafe path segment/);
    expect(() => auditTarEntries(['./VERSION'])).toThrow(/unsafe path segment/);
    expect(() => auditTarEntries(['dist\\server.mjs'])).toThrow(/backslash/);
    expect(() => auditTarEntries(['dist/server.mjs\0.txt'])).toThrow(/NUL byte/);
    expect(() => auditTarEntries(['package.json'])).toThrow(/outside allowlist/);
    expect(() => auditTarEntries(['node_modules/evil/index.js'])).toThrow(/outside allowlist/);
  });

  it('audits extracted staging directory for symlinks, hardlinks, and required files', () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, 'bin'), { recursive: true });
    mkdirSync(join(dir, 'dist', 'migrations'), { recursive: true });
    mkdirSync(join(dir, 'dist', 'web'), { recursive: true });
    writeFileSync(join(dir, 'bin', 'kotori.mjs'), 'ok');
    writeFileSync(join(dir, 'dist', 'server.mjs'), 'ok');
    writeFileSync(join(dir, 'dist', 'web', 'index.html'), 'ok');
    expect(() => auditExtractedDir(dir)).not.toThrow();

    // Symlink rejection
    const symlinked = makeTempDir();
    mkdirSync(join(symlinked, 'bin'), { recursive: true });
    mkdirSync(join(symlinked, 'dist', 'migrations'), { recursive: true });
    mkdirSync(join(symlinked, 'dist', 'web'), { recursive: true });
    writeFileSync(join(symlinked, 'bin', 'kotori.mjs'), 'ok');
    writeFileSync(join(symlinked, 'dist', 'server.mjs'), 'ok');
    writeFileSync(join(symlinked, 'dist', 'web', 'index.html'), 'ok');
    symlinkSync('/etc/passwd', join(symlinked, 'dist', 'web', 'leak.txt'));
    expect(() => auditExtractedDir(symlinked)).toThrow(/symlink not allowed/);

    // Hardlink rejection
    const hardlinked = makeTempDir();
    mkdirSync(join(hardlinked, 'bin'), { recursive: true });
    mkdirSync(join(hardlinked, 'dist', 'migrations'), { recursive: true });
    mkdirSync(join(hardlinked, 'dist', 'web'), { recursive: true });
    writeFileSync(join(hardlinked, 'bin', 'kotori.mjs'), 'ok');
    writeFileSync(join(hardlinked, 'dist', 'server.mjs'), 'ok');
    writeFileSync(join(hardlinked, 'dist', 'web', 'index.html'), 'ok');
    linkSync(join(hardlinked, 'dist', 'server.mjs'), join(hardlinked, 'dist', 'hardlink.mjs'));
    expect(() => auditExtractedDir(hardlinked)).toThrow(/hardlink not allowed/);

    // Missing required file
    const incomplete = makeTempDir();
    mkdirSync(join(incomplete, 'bin'), { recursive: true });
    writeFileSync(join(incomplete, 'bin', 'kotori.mjs'), 'ok');
    expect(() => auditExtractedDir(incomplete)).toThrow(/missing required file/);
  });

  it('resolves install root precedence and blocks running inside a source checkout', () => {
    const root = makeTempDir();
    expect(resolveInstallRoot({ installDir: root, env: { KOTORI_INSTALL_DIR: '/other' } })).toBe(resolve(root));
    expect(resolveInstallRoot({ env: { KOTORI_INSTALL_DIR: root } })).toBe(resolve(root));

    const inferredModule = pathToFileURL(join(root, 'releases', 'v0.1.46', 'dist', 'server.mjs')).href;
    expect(resolveInstallRoot({ env: {}, moduleUrl: inferredModule })).toBe(resolve(root));

    // Actual repo source checkout must refuse cleanly.
    const repoServerMain = fileURLToPath(new URL('../server/main.ts', import.meta.url));
    const repoHostNodeDir = dirname(dirname(dirname(repoServerMain)));
    const repoBundledUrl = pathToFileURL(join(repoHostNodeDir, 'dist', 'server.mjs')).href;
    expect(() => resolveInstallRoot({ env: {}, moduleUrl: repoBundledUrl })).toThrow(/source repository checkout/);
    expect(() => resolveInstallRoot({ env: {}, moduleUrl: pathToFileURL(repoServerMain).href })).toThrow(/git pull && pnpm build/);
  });

  it('handles --version and --help in main.ts without starting the server', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });

    await main(['--version']);
    await main(['-v']);
    await main(['--help']);
    await main(['-h']);

    expect(logs[0]).toBe(`kotori ${KOTORI_VERSION}`);
    expect(logs[1]).toBe(`kotori ${KOTORI_VERSION}`);
    expect(logs[2]).toBe(formatHelp());
    expect(logs[2]).toContain('kotori self-update [--check] [--force] [--version <vX.Y.Z>]');
    expect(logs[2]).toContain('--app');
    expect(logs[3]).toBe(formatHelp());
  });
});

describe('self-update E2E against loopback fixture server', () => {
  it('supports --check, upgrades atomically, prunes old releases, preserves user data, and supports --force', async () => {
    const installRoot = makeTempDir('kotori-install-');
    const userDataDir = makeTempDir('kotori-data-');
    writeFileSync(join(userDataDir, 'kotori.sqlite'), 'precious-user-db');

    seedInstalledVersion(installRoot, '0.1.44', false);
    seedInstalledVersion(installRoot, '0.1.45', false);
    seedInstalledVersion(installRoot, '0.1.46', true);

    const rel47 = createReleaseTarball('0.1.47');
    const server = await startFixtureServer((req, res, baseUrl) => {
      if (req.url === '/repos/codescv/kotori/releases/latest' || req.url === '/repos/codescv/kotori/releases/tags/v0.1.47') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v0.1.47',
            assets: [
              { name: rel47.archiveName, browser_download_url: `${baseUrl}/download/${rel47.archiveName}` },
              { name: `${rel47.archiveName}.sha256`, browser_download_url: `${baseUrl}/download/${rel47.archiveName}.sha256` },
            ],
          }),
        );
        return;
      }
      if (req.url === `/download/${rel47.archiveName}`) {
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(rel47.archiveBytes);
        return;
      }
      if (req.url === `/download/${rel47.archiveName}.sha256`) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(rel47.checksumText);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    try {
      const logs: string[] = [];
      const common = {
        installDir: installRoot,
        apiBaseUrl: server.url,
        webBaseUrl: server.url,
        allowInsecureLoopback: true,
        stdout: (line: string) => logs.push(line),
      };

      // 1. --check does not modify disk
      const checkRes = await runSelfUpdate(['--check'], common);
      expect(checkRes.status).toBe('update-available');
      expect(checkRes.currentVersion).toBe('0.1.46');
      expect(checkRes.targetVersion).toBe('0.1.47');
      expect(readlinkSync(join(installRoot, 'current'))).toBe('releases/v0.1.46');

      // 2. Full upgrade 0.1.46 -> 0.1.47
      const updateRes = await runSelfUpdate([], common);
      expect(updateRes.status).toBe('updated');
      expect(readlinkSync(join(installRoot, 'current'))).toBe('releases/v0.1.47');
      expect(readFileSync(join(installRoot, 'current', 'VERSION'), 'utf8').trim()).toBe('0.1.47');

      // 3. Old releases pruned (keep current v0.1.47 + 1 previous v0.1.46; v0.1.44 & v0.1.45 pruned)
      const remaining = readdirSync(join(installRoot, 'releases')).sort();
      expect(remaining).toEqual(['v0.1.46', 'v0.1.47']);

      // 4. User data completely untouched
      expect(readFileSync(join(userDataDir, 'kotori.sqlite'), 'utf8')).toBe('precious-user-db');

      // 5. Re-running without --force is a no-op
      const noopRes = await runSelfUpdate([], common);
      expect(noopRes.status).toBe('up-to-date');

      // 6. Re-running with --force reinstalls cleanly and leaves no backup/staging dirs
      const forceRes = await runSelfUpdate(['--force', '--version', 'v0.1.47'], common);
      expect(forceRes.status).toBe('updated');
      expect(readlinkSync(join(installRoot, 'current'))).toBe('releases/v0.1.47');
      expect(readdirSync(join(installRoot, 'releases')).sort()).toEqual(['v0.1.46', 'v0.1.47']);
    } finally {
      await server.close();
    }
  });

  it('falls back to /releases/latest redirect and releases.atom when GitHub API is rate-limited (403/429)', async () => {
    const rel48 = createReleaseTarball('0.1.48');

    // Case A: redirect fallback
    const installRootA = makeTempDir('kotori-rate-a-');
    seedInstalledVersion(installRootA, '0.1.46', true);
    const serverA = await startFixtureServer((req, res, baseUrl) => {
      if (req.url === '/repos/codescv/kotori/releases/latest') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
        return;
      }
      if (req.url === '/codescv/kotori/releases/latest') {
        res.writeHead(302, { location: `${baseUrl}/codescv/kotori/releases/tag/v0.1.48` });
        res.end();
        return;
      }
      if (req.url === '/codescv/kotori/releases/tag/v0.1.48') {
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.url === `/codescv/kotori/releases/download/v0.1.48/${rel48.archiveName}`) {
        res.writeHead(200);
        res.end(rel48.archiveBytes);
        return;
      }
      if (req.url === `/codescv/kotori/releases/download/v0.1.48/${rel48.archiveName}.sha256`) {
        res.writeHead(200);
        res.end(rel48.checksumText);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const resA = await runSelfUpdate([], {
        installDir: installRootA,
        apiBaseUrl: serverA.url,
        webBaseUrl: serverA.url,
        allowInsecureLoopback: true,
        stdout: () => undefined,
      });
      expect(resA.status).toBe('updated');
      expect(readlinkSync(join(installRootA, 'current'))).toBe('releases/v0.1.48');
    } finally {
      await serverA.close();
    }

    // Case B: atom fallback when /releases/latest does not redirect to a tag
    const installRootB = makeTempDir('kotori-rate-b-');
    seedInstalledVersion(installRootB, '0.1.46', true);
    const serverB = await startFixtureServer((req, res) => {
      if (req.url === '/repos/codescv/kotori/releases/latest') {
        res.writeHead(429);
        res.end();
        return;
      }
      if (req.url === '/codescv/kotori/releases/latest') {
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.url === '/codescv/kotori/releases.atom') {
        res.writeHead(200, { 'content-type': 'application/atom+xml' });
        res.end(
          `<?xml version="1.0"?><feed><entry><link rel="alternate" href="https://github.com/codescv/kotori/releases/tag/v0.1.48"/></entry></feed>`,
        );
        return;
      }
      if (req.url === `/codescv/kotori/releases/download/v0.1.48/${rel48.archiveName}`) {
        res.writeHead(200);
        res.end(rel48.archiveBytes);
        return;
      }
      if (req.url === `/codescv/kotori/releases/download/v0.1.48/${rel48.archiveName}.sha256`) {
        res.writeHead(200);
        res.end(rel48.checksumText);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const resB = await runSelfUpdate([], {
        installDir: installRootB,
        apiBaseUrl: serverB.url,
        webBaseUrl: serverB.url,
        allowInsecureLoopback: true,
        stdout: () => undefined,
      });
      expect(resB.status).toBe('updated');
      expect(readlinkSync(join(installRootB, 'current'))).toBe('releases/v0.1.48');
    } finally {
      await serverB.close();
    }
  });

  it('rejects redirects to disallowed hosts and checks final response.url', async () => {
    const installRoot = makeTempDir();
    seedInstalledVersion(installRoot, '0.1.46', true);

    const server = await startFixtureServer((req, res) => {
      if (req.url === '/repos/codescv/kotori/releases/latest') {
        res.writeHead(302, { location: 'https://evil.example.com/fake.json' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      await expect(
        runSelfUpdate([], {
          installDir: installRoot,
          apiBaseUrl: server.url,
          webBaseUrl: server.url,
          allowInsecureLoopback: true,
          stdout: () => undefined,
        }),
      ).rejects.toThrow(/Disallowed download host/);
    } finally {
      await server.close();
    }

    // Even if a custom fetch follows redirects transparently, final response.url is still validated.
    const fakeFetch: typeof fetch = async () => {
      const response = new Response('{}', { status: 200 });
      Object.defineProperty(response, 'url', { value: 'https://evil.example.com/hijacked' });
      return response;
    };

    await expect(
      runSelfUpdate([], {
        installDir: installRoot,
        fetchImpl: fakeFetch,
        stdout: () => undefined,
      }),
    ).rejects.toThrow(/Disallowed download host/);
  });

  it('fails closed on missing checksum asset, SHA-256 mismatch, oversized download, and malicious tarballs', async () => {
    // 1. Missing checksum asset in release JSON
    const installRoot = makeTempDir();
    seedInstalledVersion(installRoot, '0.1.46', true);
    const rel47 = createReleaseTarball('0.1.47');

    let mode: 'missing-sha' | 'bad-sha' | 'oversized' | 'symlink-tar' = 'missing-sha';
    const symlinkRel = createReleaseTarball('0.1.47', (stageDir) => {
      symlinkSync('/etc/passwd', join(stageDir, 'dist', 'web', 'evil-link'));
    });

    const server = await startFixtureServer((req, res, baseUrl) => {
      if (req.url === '/repos/codescv/kotori/releases/latest') {
        const assets =
          mode === 'missing-sha'
            ? [{ name: rel47.archiveName, browser_download_url: `${baseUrl}/tar` }]
            : [
                { name: rel47.archiveName, browser_download_url: `${baseUrl}/tar` },
                { name: `${rel47.archiveName}.sha256`, browser_download_url: `${baseUrl}/sha` },
              ];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ tag_name: 'v0.1.47', assets }));
        return;
      }
      if (req.url === '/sha') {
        res.writeHead(200);
        res.end(mode === 'symlink-tar' ? symlinkRel.checksumText : rel47.checksumText);
        return;
      }
      if (req.url === '/tar') {
        if (mode === 'oversized') {
          res.writeHead(200, { 'content-length': String(MAX_DOWNLOAD_BYTES + 1) });
          res.end();
          return;
        }
        res.writeHead(200);
        if (mode === 'bad-sha') {
          res.end(Buffer.from('corrupted-archive-bytes'));
        } else {
          res.end(symlinkRel.archiveBytes);
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const opts = {
      installDir: installRoot,
      apiBaseUrl: server.url,
      webBaseUrl: server.url,
      allowInsecureLoopback: true,
      stdout: () => undefined,
    };

    try {
      mode = 'missing-sha';
      await expect(runSelfUpdate([], opts)).rejects.toThrow(/missing required checksum asset/);
      expect(readlinkSync(join(installRoot, 'current'))).toBe('releases/v0.1.46');

      mode = 'bad-sha';
      await expect(runSelfUpdate([], opts)).rejects.toThrow(/SHA-256 checksum mismatch/);
      expect(readlinkSync(join(installRoot, 'current'))).toBe('releases/v0.1.46');

      mode = 'oversized';
      await expect(runSelfUpdate([], opts)).rejects.toThrow(/exceeds limit/);
      expect(readlinkSync(join(installRoot, 'current'))).toBe('releases/v0.1.46');

      mode = 'symlink-tar';
      await expect(runSelfUpdate([], opts)).rejects.toThrow(/symlink not allowed/);
      expect(readlinkSync(join(installRoot, 'current'))).toBe('releases/v0.1.46');
      // Staging directory cleaned up in finally
      expect(readdirSync(join(installRoot, 'releases'))).toEqual(['v0.1.46']);
      expect(existsSync(join(installRoot, 'releases', 'v0.1.47'))).toBe(false);
    } finally {
      await server.close();
    }
  });
});
