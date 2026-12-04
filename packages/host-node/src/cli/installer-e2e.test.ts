import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSelfUpdate } from './self-update';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const HOST_NODE_DIR = join(REPO_ROOT, 'packages', 'host-node');
const PACKAGE_SCRIPT = join(REPO_ROOT, 'scripts', 'package-desktop.mjs');
const INSTALL_SCRIPT = join(REPO_ROOT, 'install.sh');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Build a PATH containing standard POSIX utils + node, with ZERO pnpm. */
function makeZeroPnpmPath(): string {
  const binDir = makeTempDir('kotori-node-only-bin-');
  symlinkSync(process.execPath, join(binDir, 'node'));
  // Ensure basic tools (sh, curl, tar, mktemp, mkdir, rm, printf) are reachable without pnpm.
  const safeSystemDirs = ['/usr/bin', '/bin'].filter((d) => existsSync(d));
  return [binDir, ...safeSystemDirs].join(':');
}

function createBumpedTarballFromExisting(
  sourceArchivePath: string,
  fromVersion: string,
  toVersion: string,
  outDir: string,
): { readonly archiveName: string; readonly archivePath: string; readonly checksumPath: string } {
  const workDir = makeTempDir('kotori-upgrade-tar-');
  const extractDir = join(workDir, 'extract');
  mkdirSync(extractDir, { recursive: true });
  execFileSync('tar', ['-xzf', sourceArchivePath, '-C', extractDir]);

  writeFileSync(join(extractDir, 'VERSION'), `${toVersion}\n`, 'utf8');
  const serverPath = join(extractDir, 'dist', 'server.mjs');
  const serverCode = readFileSync(serverPath, 'utf8');
  const patched = serverCode.replaceAll(fromVersion, toVersion);
  writeFileSync(serverPath, patched, 'utf8');

  const archiveName = `kotori-desktop-v${toVersion}.tar.gz`;
  const archivePath = join(outDir, archiveName);
  execFileSync('tar', ['-czf', archivePath, '-C', extractDir, 'VERSION', 'bin', 'dist'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const sha = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
  const checksumPath = `${archivePath}.sha256`;
  writeFileSync(checksumPath, `${sha}  ${archiveName}\n`, 'utf8');
  return { archiveName, archivePath, checksumPath };
}

describe('standalone desktop packager + install.sh + self-update E2E', () => {
  let version = '';
  let releaseDir = '';
  let archiveName = '';
  let archivePath = '';
  let checksumPath = '';

  beforeAll(() => {
    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
    version = rootPkg.version;
    releaseDir = makeTempDir('kotori-e2e-release-');

    const alreadyBuilt =
      existsSync(join(HOST_NODE_DIR, 'dist', 'server.mjs')) &&
      existsSync(join(HOST_NODE_DIR, 'dist', 'web', 'index.html'));

    const args = [PACKAGE_SCRIPT, '--out-dir', releaseDir];
    if (alreadyBuilt) args.push('--skip-build');

    execFileSync(process.execPath, args, { cwd: REPO_ROOT, encoding: 'utf8' });

    archiveName = `kotori-desktop-v${version}.tar.gz`;
    archivePath = join(releaseDir, archiveName);
    checksumPath = `${archivePath}.sha256`;
  }, 120_000);

  afterAll(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('produces a clean, hygiene-verified tarball and matching .sha256', () => {
    expect(existsSync(archivePath)).toBe(true);
    expect(existsSync(checksumPath)).toBe(true);

    const listing = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean);

    expect(listing).toContain('VERSION');
    expect(listing).toContain('bin/kotori.mjs');
    expect(listing).toContain('dist/server.mjs');
    expect(listing).toContain('dist/web/index.html');
    expect(listing.some((e) => e.startsWith('dist/migrations/') && e.endsWith('.sql'))).toBe(true);

    for (const entry of listing) {
      expect(entry.startsWith('/')).toBe(false);
      expect(entry.split('/')).not.toContain('..');
      expect(entry).not.toMatch(/\.(map|node|dylib|so|dll|exe)$/i);
      expect(entry).not.toContain('node_modules');
      expect(entry).not.toContain('package.json');
      expect(entry).not.toContain('pnpm-lock.yaml');
    }

    const shaText = readFileSync(checksumPath, 'utf8');
    const actualSha = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
    expect(shaText).toBe(`${actualSha}  ${archiveName}\n`);
  });

  it('installs via install.sh, runs server with zero pnpm on PATH, and upgrades cleanly via self-update', async () => {
    const upgradeVersion = '9.9.9';
    const upgraded = createBumpedTarballFromExisting(archivePath, version, upgradeVersion, releaseDir);

    let activeLatestVersion = version;
    let baseUrl = '';
    const server = createServer((req, res) => {
      const urlPath = req.url ?? '/';

      // Redirect-based latest discovery (used by install.sh)
      if (urlPath === '/releases/latest') {
        res.writeHead(302, { location: `${baseUrl}/releases/tag/v${activeLatestVersion}` });
        res.end();
        return;
      }
      if (urlPath === `/releases/tag/v${activeLatestVersion}`) {
        res.writeHead(200);
        res.end('ok');
        return;
      }

      // Download endpoints (used by install.sh and self-update)
      if (urlPath === `/releases/download/v${version}/${archiveName}`) {
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(readFileSync(archivePath));
        return;
      }
      if (urlPath === `/releases/download/v${version}/${archiveName}.sha256`) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(readFileSync(checksumPath));
        return;
      }
      if (urlPath === `/releases/download/v${upgradeVersion}/${upgraded.archiveName}`) {
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(readFileSync(upgraded.archivePath));
        return;
      }
      if (urlPath === `/releases/download/v${upgradeVersion}/${upgraded.archiveName}.sha256`) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(readFileSync(upgraded.checksumPath));
        return;
      }

      // GitHub API endpoint (used by self-update)
      if (urlPath === '/repos/codescv/kotori/releases/latest') {
        const tag = `v${activeLatestVersion}`;
        const name = `kotori-desktop-${tag}.tar.gz`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: tag,
            assets: [
              { name, browser_download_url: `${baseUrl}/releases/download/${tag}/${name}` },
              { name: `${name}.sha256`, browser_download_url: `${baseUrl}/releases/download/${tag}/${name}.sha256` },
            ],
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind E2E server');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const fakeHome = makeTempDir('kotori-e2e-home-');
      const dataDir = makeTempDir('kotori-e2e-data-');
      const zeroPnpmPath = makeZeroPnpmPath();

      // 1. Run `sh install.sh` asynchronously (cannot block the event loop serving the fixture HTTP server!) with ZERO pnpm on PATH.
      const { stdout: installOut } = await execFileAsync('sh', [INSTALL_SCRIPT], {
        env: {
          HOME: fakeHome,
          PATH: zeroPnpmPath,
          KOTORI_BASE_URL: baseUrl,
          TMPDIR: tmpdir(),
        },
        encoding: 'utf8',
      });
      expect(installOut).toContain(`Installed kotori ${version}`);

      const kotoriBin = join(fakeHome, '.local', 'bin', 'kotori');
      const installDir = join(fakeHome, '.local', 'share', 'kotori');
      expect(existsSync(kotoriBin)).toBe(true);
      expect(readlinkSync(join(installDir, 'current'))).toBe(`releases/v${version}`);

      // 2. Verify `kotori --version` works with ZERO pnpm on PATH
      const { stdout: verOut } = await execFileAsync(kotoriBin, ['--version'], {
        env: { HOME: fakeHome, PATH: zeroPnpmPath },
        encoding: 'utf8',
      });
      expect(verOut.trim()).toBe(`kotori ${version}`);

      // 3. Boot `kotori --no-open --port 0 --data-dir <dataDir>` with ZERO pnpm on PATH and hit `/` + `/api/health` + `/api/info`
      const child = spawn(kotoriBin, ['--no-open', '--port', '0', '--data-dir', dataDir], {
        env: { HOME: fakeHome, PATH: zeroPnpmPath },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const listenUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
        let stdoutBuf = '';
        let stderrBuf = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          rejectUrl(new Error(`Timed out waiting for kotori server. stdout=${stdoutBuf}\nstderr=${stderrBuf}`));
        }, 15_000);

        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdoutBuf);
          if (match?.[1]) {
            clearTimeout(timer);
            resolveUrl(match[1]);
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8');
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          rejectUrl(new Error(`kotori exited early (code ${code}). stdout=${stdoutBuf}\nstderr=${stderrBuf}`));
        });
      });

      try {
        const htmlRes = await fetch(`${listenUrl}/`);
        expect(htmlRes.status).toBe(200);
        expect(htmlRes.headers.get('content-type')).toContain('text/html');
        const html = await htmlRes.text();
        expect(html.toLowerCase()).toContain('<!doctype html>');

        const healthRes = await fetch(`${listenUrl}/api/health`);
        expect(healthRes.status).toBe(200);
        const healthJson = (await healthRes.json()) as { ok: boolean; data: { status: string } };
        expect(healthJson.ok).toBe(true);
        expect(healthJson.data.status).toBe('ok');

        const infoRes = await fetch(`${listenUrl}/api/info`);
        expect(infoRes.status).toBe(200);
        const infoJson = (await infoRes.json()) as { ok: boolean; data: { version: string } };
        expect(infoJson.ok).toBe(true);
        expect(infoJson.data.version).toBe(version);
      } finally {
        await new Promise<void>((resolveExit) => {
          const killTimer = setTimeout(() => child.kill('SIGKILL'), 3000);
          child.once('exit', () => {
            clearTimeout(killTimer);
            resolveExit();
          });
          child.kill('SIGTERM');
        });
      }

      // 4. Upgrade via `runSelfUpdate` to v9.9.9 and verify the installed wrapper now runs v9.9.9
      activeLatestVersion = upgradeVersion;
      const updateResult = await runSelfUpdate([], {
        installDir,
        apiBaseUrl: baseUrl,
        webBaseUrl: baseUrl,
        allowInsecureLoopback: true,
        stdout: () => undefined,
      });
      expect(updateResult.status).toBe('updated');
      expect(readlinkSync(join(installDir, 'current'))).toBe(`releases/v${upgradeVersion}`);

      const { stdout: upgradedVerOut } = await execFileAsync(kotoriBin, ['--version'], {
        env: { HOME: fakeHome, PATH: zeroPnpmPath },
        encoding: 'utf8',
      });
      expect(upgradedVerOut.trim()).toBe(`kotori ${upgradeVersion}`);
      expect(existsSync(join(dataDir, 'kotori.sqlite'))).toBe(true);
    } finally {
      await server.close();
    }
  }, 60_000);

  it('refuses to call pnpm when standalone bin/kotori.mjs is missing dist/server.mjs', () => {
    const brokenStandalone = makeTempDir('kotori-broken-standalone-');
    mkdirSync(join(brokenStandalone, 'bin'), { recursive: true });
    const binCopy = join(brokenStandalone, 'bin', 'kotori.mjs');
    writeFileSync(binCopy, readFileSync(join(HOST_NODE_DIR, 'bin', 'kotori.mjs'), 'utf8'), 'utf8');
    chmodSync(binCopy, 0o755);

    const zeroPnpmPath = makeZeroPnpmPath();
    let exitCode = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [binCopy, '--version'], {
        env: { PATH: zeroPnpmPath },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error: unknown) {
      const e = error as { status?: number; stderr?: string };
      exitCode = e.status ?? 1;
      stderr = e.stderr ?? '';
    }

    expect(exitCode).toBe(1);
    expect(stderr).toContain('install.sh');
    expect(stderr).not.toContain('pnpm run build');
  });
});
