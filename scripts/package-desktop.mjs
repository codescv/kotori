#!/usr/bin/env node
/**
 * Builds and packages a standalone, zero-pnpm Kotori desktop release archive:
 *   - kotori-desktop-v<version>.tar.gz
 *   - kotori-desktop-v<version>.tar.gz.sha256
 *
 * Flags:
 *   --out-dir <dir>   Output directory (default: dist-release)
 *   --skip-build      Skip running `pnpm --filter @kotori/host-node build`
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST_NODE_DIR = join(ROOT_DIR, 'packages', 'host-node');
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const FORBIDDEN_EXTENSIONS = new Set(['.node', '.dylib', '.so', '.dll', '.exe', '.map']);
const FORBIDDEN_NAMES = new Set(['node_modules', 'package.json', 'pnpm-lock.yaml']);

function parseArgs(argv) {
  let outDir = join(ROOT_DIR, 'dist-release');
  let skipBuild = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-build') {
      skipBuild = true;
    } else if (arg === '--out-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing value for --out-dir');
      }
      outDir = resolve(process.cwd(), next);
      i += 1;
    } else if (arg.startsWith('--out-dir=')) {
      const val = arg.slice('--out-dir='.length);
      if (!val) {
        throw new Error('Missing value for --out-dir');
      }
      outDir = resolve(process.cwd(), val);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/package-desktop.mjs [--out-dir <dir>] [--skip-build]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { outDir, skipBuild };
}

function copyWebTree(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    const srcPath = join(srcDir, entry);
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to package symlink in dist/web: ${srcPath}`);
    }
    if (st.isDirectory()) {
      copyWebTree(srcPath, join(destDir, entry));
    } else if (st.isFile()) {
      if (extname(entry).toLowerCase() === '.map') continue;
      if (entry.startsWith('._') || entry === '.DS_Store') continue;
      copyFileSync(srcPath, join(destDir, entry));
    }
  }
}

function auditStagedTree(stageDir) {
  const findings = [];

  function walk(dir) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const rel = relative(stageDir, full);
      const st = lstatSync(full);

      if (st.isSymbolicLink()) {
        findings.push(`Symlink not allowed: ${rel}`);
        continue;
      }
      if (FORBIDDEN_NAMES.has(entry)) {
        findings.push(`Forbidden path name: ${rel}`);
      }
      if (entry.startsWith('._')) {
        findings.push(`AppleDouble file not allowed: ${rel}`);
      }
      const ext = extname(entry).toLowerCase();
      if (FORBIDDEN_EXTENSIONS.has(ext)) {
        findings.push(`Forbidden file extension (${ext}): ${rel}`);
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (!st.isFile()) {
        findings.push(`Special file not allowed: ${rel}`);
      }
    }
  }

  walk(stageDir);

  if (findings.length > 0) {
    throw new Error(`Release hygiene audit failed:\n  - ${findings.join('\n  - ')}`);
  }
}

function verifyTarListing(archivePath) {
  const out = execFileSync('tar', ['-tzf', archivePath], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  const entries = out
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);

  if (entries.length === 0) {
    throw new Error('Generated archive is empty');
  }

  for (const entry of entries) {
    if (entry.includes('\0')) {
      throw new Error(`Archive contains NUL byte in entry: ${JSON.stringify(entry)}`);
    }
    if (entry.includes('\\')) {
      throw new Error(`Archive contains backslash in entry: ${entry}`);
    }
    if (entry.startsWith('/')) {
      throw new Error(`Archive contains absolute path: ${entry}`);
    }
    const trimmed = entry.endsWith('/') ? entry.slice(0, -1) : entry;
    const segments = trimmed.split('/');
    if (segments.some((seg) => seg === '..' || seg === '.' || seg === '')) {
      throw new Error(`Archive contains unsafe path segment: ${entry}`);
    }
    const top = segments[0];
    if (top !== 'VERSION' && top !== 'bin' && top !== 'dist') {
      throw new Error(`Archive contains unexpected top-level entry: ${entry}`);
    }
  }

  return entries.length;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function main() {
  const { outDir, skipBuild } = parseArgs(process.argv.slice(2));

  const rootPkgPath = join(ROOT_DIR, 'package.json');
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf8'));
  const version = typeof rootPkg.version === 'string' ? rootPkg.version.trim() : '';
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Root package.json version must match X.Y.Z semver, got: ${JSON.stringify(rootPkg.version)}`);
  }

  if (!skipBuild) {
    console.log('[package:desktop] Building @kotori/host-node…');
    execFileSync('pnpm', ['--filter', '@kotori/host-node', 'build'], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
    });
  }

  const binSrc = join(HOST_NODE_DIR, 'bin', 'kotori.mjs');
  const serverSrc = join(HOST_NODE_DIR, 'dist', 'server.mjs');
  const migrationsSrc = join(HOST_NODE_DIR, 'dist', 'migrations');
  const webSrc = join(HOST_NODE_DIR, 'dist', 'web');
  const webIndexSrc = join(webSrc, 'index.html');

  for (const required of [binSrc, serverSrc, migrationsSrc, webIndexSrc]) {
    if (!existsSync(required)) {
      throw new Error(
        `Missing required build artifact: ${relative(ROOT_DIR, required)} (run without --skip-build or run pnpm --filter @kotori/host-node build first)`,
      );
    }
  }

  const sqlFiles = readdirSync(migrationsSrc).filter((f) => f.endsWith('.sql')).sort();
  if (sqlFiles.length === 0) {
    throw new Error(`No .sql migration files found in ${relative(ROOT_DIR, migrationsSrc)}`);
  }

  const stageDir = mkdtempSync(join(tmpdir(), 'kotori-desktop-stage-'));
  try {
    writeFileSync(join(stageDir, 'VERSION'), `${version}\n`, 'utf8');

    const stageBinDir = join(stageDir, 'bin');
    mkdirSync(stageBinDir, { recursive: true });
    const stageBinFile = join(stageBinDir, 'kotori.mjs');
    copyFileSync(binSrc, stageBinFile);
    chmodSync(stageBinFile, 0o755);

    const stageDistDir = join(stageDir, 'dist');
    mkdirSync(stageDistDir, { recursive: true });
    copyFileSync(serverSrc, join(stageDistDir, 'server.mjs'));

    const stageMigrationsDir = join(stageDistDir, 'migrations');
    mkdirSync(stageMigrationsDir, { recursive: true });
    for (const sqlFile of sqlFiles) {
      copyFileSync(join(migrationsSrc, sqlFile), join(stageMigrationsDir, sqlFile));
    }

    copyWebTree(webSrc, join(stageDistDir, 'web'));

    auditStagedTree(stageDir);

    mkdirSync(outDir, { recursive: true });
    const archiveName = `kotori-desktop-v${version}.tar.gz`;
    const archivePath = join(outDir, archiveName);
    const checksumPath = `${archivePath}.sha256`;

    execFileSync('tar', ['-czf', archivePath, '-C', stageDir, 'VERSION', 'bin', 'dist'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });

    const entryCount = verifyTarListing(archivePath);

    const archiveBytes = readFileSync(archivePath);
    const sha256 = createHash('sha256').update(archiveBytes).digest('hex');
    writeFileSync(checksumPath, `${sha256}  ${basename(archivePath)}\n`, 'utf8');

    const size = statSync(archivePath).size;
    console.log(`[package:desktop] Packaged Kotori v${version} (${entryCount} tar entries)`);
    console.log(`  archive : ${archivePath}`);
    console.log(`  checksum: ${checksumPath}`);
    console.log(`  size    : ${formatBytes(size)} (${size} bytes)`);
    console.log(`  sha256  : ${sha256}`);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error('[package:desktop] ERROR:', error instanceof Error ? error.message : String(error));
  process.exit(1);
}
