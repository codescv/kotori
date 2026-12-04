#!/bin/sh
# Kotori standalone desktop installer (macOS / Linux, zero pnpm required).
#
# Usage:
#   curl -LsSf https://raw.githubusercontent.com/codescv/kotori/main/install.sh | sh
#
# Environment overrides:
#   KOTORI_VERSION      Pin release version (e.g. v0.1.47 or 0.1.47)
#   KOTORI_INSTALL_DIR  Install root (default: ${XDG_DATA_HOME:-$HOME/.local/share}/kotori)
#   KOTORI_BIN_DIR      Wrapper bin dir (default: $HOME/.local/bin)
#   KOTORI_NODE         Explicit path to Node.js >= 22.13.0 binary (default: node)
#   KOTORI_BASE_URL     Release base URL (https://..., or http://127.0.0.1 / http://localhost)
set -eu

DEFAULT_BASE_URL="https://github.com/codescv/kotori"
DEFAULT_API_LATEST_URL="https://api.github.com/repos/codescv/kotori/releases/latest"
MIN_NODE_VERSION="22.13.0"
MAX_TARBALL_BYTES=52428800

log() {
  printf '%s\n' "[kotori] $*"
}

err() {
  printf '%s\n' "[kotori] ERROR: $*" >&2
}

TMP_DIR=""
STAGING_DIR=""

cleanup() {
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
  if [ -n "${STAGING_DIR:-}" ] && [ -d "$STAGING_DIR" ]; then
    rm -rf "$STAGING_DIR"
  fi
}

trap cleanup EXIT INT TERM

# --- 1. Resolve configuration ---
if [ -z "${HOME:-}" ]; then
  err "HOME environment variable is not set."
  exit 1
fi

INSTALL_DIR="${KOTORI_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/kotori}"
BIN_DIR="${KOTORI_BIN_DIR:-$HOME/.local/bin}"
NODE_EXPLICIT="${KOTORI_NODE:-}"
NODE_BIN="${NODE_EXPLICIT:-node}"
BASE_URL="${KOTORI_BASE_URL:-$DEFAULT_BASE_URL}"
BASE_URL="${BASE_URL%/}"

case "$BASE_URL" in
  https://*)
    IS_HTTPS=1
    ;;
  http://127.0.0.1|http://127.0.0.1:*|http://127.0.0.1/*|http://localhost|http://localhost:*|http://localhost/*)
    IS_HTTPS=0
    ;;
  *)
    err "KOTORI_BASE_URL must start with https:// (or http://127.0.0.1 / http://localhost for local testing): $BASE_URL"
    exit 1
    ;;
esac

# --- 2. Check prerequisites (curl, tar, Node.js >= 22.13.0; zero pnpm!) ---
if ! command -v curl >/dev/null 2>&1; then
  err "curl is required to download Kotori."
  exit 1
fi

if ! command -v tar >/dev/null 2>&1; then
  err "tar is required to extract Kotori."
  exit 1
fi

if [ -n "$NODE_EXPLICIT" ]; then
  if [ ! -x "$NODE_BIN" ] && ! command -v "$NODE_BIN" >/dev/null 2>&1; then
    err "KOTORI_NODE is not executable: $NODE_BIN"
    exit 1
  fi
else
  if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
    err "Node.js >= $MIN_NODE_VERSION is required, but 'node' was not found on PATH."
    err "Install Node.js 22+ from https://nodejs.org (or: brew install node@22 / fnm install 22)."
    exit 1
  fi
fi

if ! "$NODE_BIN" -e '
  const parts = process.versions.node.split(".").map(Number);
  const maj = parts[0] || 0;
  const min = parts[1] || 0;
  const pat = parts[2] || 0;
  const ok = maj > 22 || (maj === 22 && (min > 13 || (min === 13 && pat >= 0)));
  if (!ok) {
    console.error(`[kotori] ERROR: Node.js >= 22.13.0 is required (found v${process.versions.node}).`);
    console.error("[kotori] ERROR: Upgrade Node.js via https://nodejs.org, brew install node@22, or fnm install 22.");
    process.exit(1);
  }
'; then
  exit 1
fi

# Strict URL syntax check (reject credentials or deceptive hostnames).
if ! "$NODE_BIN" -e '
  const raw = process.argv[1];
  let u;
  try { u = new URL(raw); } catch { process.exit(1); }
  if (u.username || u.password) process.exit(1);
  if (u.protocol === "https:") process.exit(0);
  if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) process.exit(0);
  process.exit(1);
' -- "$BASE_URL"; then
  err "Invalid KOTORI_BASE_URL: $BASE_URL"
  exit 1
fi

RESOLVED_NODE_PATH="$("$NODE_BIN" -e 'process.stdout.write(process.execPath)')"

curl_fetch() {
  if [ "$IS_HTTPS" -eq 1 ]; then
    curl --connect-timeout 15 --proto '=https' --proto-redir '=https' --tlsv1.2 "$@"
  else
    curl --connect-timeout 15 "$@"
  fi
}

# --- 3. Resolve target version ---
RAW_VERSION="${KOTORI_VERSION:-}"

if [ -z "$RAW_VERSION" ]; then
  log "Resolving latest Kotori release..."
  LATEST_URL="$BASE_URL/releases/latest"

  # Prefer redirect resolution first (immune to GitHub API 60 req/hr rate limit).
  EFFECTIVE_URL="$(curl_fetch -fsSIL -o /dev/null -w '%{url_effective}' "$LATEST_URL" 2>/dev/null || true)"
  if [ -n "$EFFECTIVE_URL" ]; then
    RAW_VERSION="$("$NODE_BIN" -e '
      const u = process.argv[1] || "";
      const m = /\/releases\/tag\/(v?\d+\.\d+\.\d+)(?:[/?#]|$)/.exec(u);
      if (m && m[1]) process.stdout.write(m[1]);
    ' -- "$EFFECTIVE_URL")"
  fi

  # Fallback: GitHub API JSON (or JSON body at $BASE_URL/releases/latest).
  if [ -z "$RAW_VERSION" ]; then
    if [ "$BASE_URL" = "$DEFAULT_BASE_URL" ]; then
      API_BODY="$(curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL -H 'Accept: application/vnd.github+json' -H 'User-Agent: kotori-installer' "$DEFAULT_API_LATEST_URL" 2>/dev/null || true)"
    else
      API_BODY="$(curl_fetch -fsSL -H 'Accept: application/vnd.github+json' -H 'User-Agent: kotori-installer' "$LATEST_URL" 2>/dev/null || true)"
    fi
    if [ -n "$API_BODY" ]; then
      RAW_VERSION="$("$NODE_BIN" -e '
        try {
          const data = JSON.parse(process.argv[1]);
          if (data && typeof data.tag_name === "string") process.stdout.write(data.tag_name);
        } catch {}
      ' -- "$API_BODY")"
    fi
  fi

  if [ -z "$RAW_VERSION" ]; then
    err "Could not determine the latest Kotori release version from $LATEST_URL."
    err "You can specify a version explicitly: KOTORI_VERSION=v0.1.47 sh install.sh"
    exit 1
  fi
fi

VERSION="$("$NODE_BIN" -e '
  const raw = (process.argv[1] || "").trim();
  const m = /^v?(\d+\.\d+\.\d+)$/.exec(raw);
  if (!m) {
    console.error(`[kotori] ERROR: Invalid version "${raw}". Expected strict semver (e.g. v0.1.47).`);
    process.exit(1);
  }
  process.stdout.write(m[1]);
' -- "$RAW_VERSION")"

TAG="v$VERSION"
ARCHIVE_NAME="kotori-desktop-${TAG}.tar.gz"
CHECKSUM_NAME="${ARCHIVE_NAME}.sha256"
TARBALL_URL="$BASE_URL/releases/download/$TAG/$ARCHIVE_NAME"
CHECKSUM_URL="$BASE_URL/releases/download/$TAG/$CHECKSUM_NAME"

# --- 4. Download tarball and mandatory SHA-256 checksum ---
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kotori-install.XXXXXX")"
TARBALL_PATH="$TMP_DIR/$ARCHIVE_NAME"
CHECKSUM_PATH="$TMP_DIR/$CHECKSUM_NAME"

log "Downloading Kotori ${TAG}..."
if ! curl_fetch -fsSL -o "$CHECKSUM_PATH" "$CHECKSUM_URL"; then
  err "Failed to download required SHA-256 checksum ($CHECKSUM_URL)."
  exit 1
fi

if ! curl_fetch -fsSL --max-filesize "$MAX_TARBALL_BYTES" -o "$TARBALL_PATH" "$TARBALL_URL"; then
  err "Failed to download release archive ($TARBALL_URL)."
  exit 1
fi

# --- 5. Enforce size cap + verify SHA-256 (fail-closed, timingSafeEqual) ---
"$NODE_BIN" -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const crypto = require("node:crypto");

  const tarballPath = process.argv[1];
  const checksumPath = process.argv[2];
  const expectedName = process.argv[3];
  const maxBytes = Number(process.argv[4]);

  const st = fs.statSync(tarballPath);
  if (st.size <= 0 || st.size > maxBytes) {
    console.error(`[kotori] ERROR: Archive size (${st.size} bytes) out of allowed bounds (1..${maxBytes}).`);
    process.exit(1);
  }

  const lines = fs.readFileSync(checksumPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let expectedHex = null;
  for (const line of lines) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S+)$/.exec(line);
    if (m && path.basename(m[2]) === expectedName) {
      expectedHex = m[1].toLowerCase();
      break;
    }
  }
  if (!expectedHex) {
    console.error(`[kotori] ERROR: Checksum file does not contain a valid SHA-256 entry for ${expectedName}.`);
    process.exit(1);
  }

  const actualBuf = crypto.createHash("sha256").update(fs.readFileSync(tarballPath)).digest();
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    console.error(`[kotori] ERROR: SHA-256 mismatch for ${expectedName} (expected ${expectedHex}, got ${actualBuf.toString("hex")}).`);
    process.exit(1);
  }
' -- "$TARBALL_PATH" "$CHECKSUM_PATH" "$ARCHIVE_NAME" "$MAX_TARBALL_BYTES"

# --- 6. Pre-extraction archive safety audit ---
"$NODE_BIN" -e '
  const { execFileSync } = require("node:child_process");
  const tarballPath = process.argv[1];
  const out = execFileSync("tar", ["-tzf", tarballPath], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  const entries = out.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
  if (entries.length === 0) {
    console.error("[kotori] ERROR: Archive audit failed: tarball is empty.");
    process.exit(1);
  }
  for (const raw of entries) {
    if (raw.includes("\0") || raw.includes("\\") || raw.startsWith("/") || raw.startsWith("~")) {
      console.error(`[kotori] ERROR: Archive audit failed: unsafe path "${raw}".`);
      process.exit(1);
    }
    const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
    const segs = trimmed.split("/");
    if (!trimmed || segs.some((s) => s === "" || s === "." || s === "..")) {
      console.error(`[kotori] ERROR: Archive audit failed: unsafe segment in "${raw}".`);
      process.exit(1);
    }
    const allowed =
      trimmed === "VERSION" ||
      trimmed === "bin" ||
      trimmed.startsWith("bin/") ||
      trimmed === "dist" ||
      trimmed.startsWith("dist/");
    if (!allowed) {
      console.error(`[kotori] ERROR: Archive audit failed: unexpected entry "${raw}".`);
      process.exit(1);
    }
  }
' -- "$TARBALL_PATH"

# --- 7. Extract into staging dir, audit extracted tree, atomically activate ---
RELEASES_DIR="$INSTALL_DIR/releases"
mkdir -p "$RELEASES_DIR"
STAGING_DIR="$(mktemp -d "$RELEASES_DIR/.staging.XXXXXX")"
chmod 755 "$STAGING_DIR"

tar --no-same-owner -xzf "$TARBALL_PATH" -C "$STAGING_DIR"

"$NODE_BIN" -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const crypto = require("node:crypto");

  const installDir = path.resolve(process.argv[1]);
  const stagingDir = path.resolve(process.argv[2]);
  const tag = process.argv[3];
  const releasesDir = path.join(installDir, "releases");
  const targetDir = path.join(releasesDir, tag);

  let backupDir = null;
  let movedIntoTarget = false;
  try {
    // Post-extraction audit: zero symlinks, hardlinks, or special files; all realpaths inside stagingDir.
    const rootPrefix = stagingDir.endsWith(path.sep) ? stagingDir : stagingDir + path.sep;
    const realRoot = fs.realpathSync(stagingDir);
    const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;

    function walk(dir) {
      for (const entry of fs.readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (!full.startsWith(rootPrefix)) {
          throw new Error(`Path escapes staging dir: ${full}`);
        }
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) throw new Error(`Symlink not allowed: ${full}`);
        if (!st.isFile() && !st.isDirectory()) throw new Error(`Special file not allowed: ${full}`);
        if (st.isFile() && st.nlink > 1) throw new Error(`Hardlink not allowed: ${full}`);
        const realFull = fs.realpathSync(full);
        if (!realFull.startsWith(realRootPrefix)) {
          throw new Error(`Resolved path escapes staging dir: ${realFull}`);
        }
        if (st.isDirectory()) walk(full);
      }
    }
    walk(stagingDir);

    for (const rel of ["bin/kotori.mjs", "dist/server.mjs", "dist/web/index.html"]) {
      const full = path.join(stagingDir, rel);
      if (!fs.existsSync(full) || !fs.lstatSync(full).isFile()) {
        throw new Error(`Missing required release file: ${rel}`);
      }
    }
    const migDir = path.join(stagingDir, "dist/migrations");
    if (!fs.existsSync(migDir) || !fs.lstatSync(migDir).isDirectory()) {
      throw new Error("Missing required directory: dist/migrations");
    }
    fs.chmodSync(stagingDir, 0o755);
    fs.chmodSync(path.join(stagingDir, "bin/kotori.mjs"), 0o755);

    let previousTag = null;
    const currentLink = path.join(installDir, "current");
    try {
      const oldTarget = fs.readlinkSync(currentLink);
      const oldBase = path.basename(oldTarget);
      if (/^v\d+\.\d+\.\d+$/.test(oldBase)) previousTag = oldBase;
    } catch {}

    if (fs.existsSync(targetDir)) {
      backupDir = path.join(releasesDir, `.backup-${tag}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
      fs.renameSync(targetDir, backupDir);
    }
    fs.renameSync(stagingDir, targetDir);
    movedIntoTarget = true;

    const tmpLink = path.join(installDir, `current.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
    try {
      fs.symlinkSync(`releases/${tag}`, tmpLink);
      fs.renameSync(tmpLink, currentLink);
    } catch (e) {
      fs.rmSync(tmpLink, { force: true });
      throw e;
    }

    if (backupDir) {
      fs.rmSync(backupDir, { recursive: true, force: true });
      backupDir = null;
    }

    // Prune old releases keeping active + 1 previous version.
    const versions = fs.readdirSync(releasesDir)
      .filter((e) => /^v\d+\.\d+\.\d+$/.test(e))
      .filter((e) => { try { return fs.lstatSync(path.join(releasesDir, e)).isDirectory(); } catch { return false; } });
    const keep = new Set([tag]);
    if (previousTag && previousTag !== tag && versions.includes(previousTag)) {
      keep.add(previousTag);
    } else {
      const cmp = (a, b) => {
        const pa = a.slice(1).split(".").map(Number);
        const pb = b.slice(1).split(".").map(Number);
        for (let i = 0; i < 3; i += 1) {
          if (pa[i] !== pb[i]) return pb[i] - pa[i];
        }
        return 0;
      };
      const others = versions.filter((e) => e !== tag).sort(cmp);
      if (others[0]) keep.add(others[0]);
    }
    for (const v of versions) {
      if (!keep.has(v)) fs.rmSync(path.join(releasesDir, v), { recursive: true, force: true });
    }
  } catch (error) {
    if (backupDir) {
      if (movedIntoTarget) fs.rmSync(targetDir, { recursive: true, force: true });
      if (!fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
        try { fs.renameSync(backupDir, targetDir); } catch {}
      }
    }
    console.error(`[kotori] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
' -- "$INSTALL_DIR" "$STAGING_DIR" "$TAG"

STAGING_DIR=""

# --- 8. Write executable wrapper in $BIN_DIR/kotori ---
mkdir -p "$BIN_DIR"
WRAPPER_PATH="$BIN_DIR/kotori"

"$NODE_BIN" -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const crypto = require("node:crypto");

  const wrapperPath = process.argv[1];
  const installDir = path.resolve(process.argv[2]);
  const explicitNode = process.argv[3];
  const resolvedNode = process.argv[4];

  const sq = String.fromCharCode(39);
  const shQuote = (s) => sq + s.split(sq).join(sq + "\\" + sq + sq) + sq;

  const lines = [
    "#!/bin/sh",
    "set -eu",
    `DEFAULT_INSTALL_DIR=${shQuote(installDir)}`,
    "INSTALL_DIR=\"${KOTORI_INSTALL_DIR:-$DEFAULT_INSTALL_DIR}\"",
  ];

  if (explicitNode) {
    lines.push(`DEFAULT_NODE_BIN=${shQuote(explicitNode)}`);
    lines.push("NODE_BIN=\"${KOTORI_NODE:-$DEFAULT_NODE_BIN}\"");
  } else {
    lines.push(`FALLBACK_NODE_BIN=${shQuote(resolvedNode)}`);
    lines.push("if [ -n \"${KOTORI_NODE:-}\" ]; then");
    lines.push("  NODE_BIN=\"$KOTORI_NODE\"");
    lines.push("elif command -v node >/dev/null 2>&1; then");
    lines.push("  NODE_BIN=\"node\"");
    lines.push("else");
    lines.push("  NODE_BIN=\"$FALLBACK_NODE_BIN\"");
    lines.push("fi");
  }

  lines.push("exec \"$NODE_BIN\" \"$INSTALL_DIR/current/bin/kotori.mjs\" \"$@\"");

  const tmpPath = `${wrapperPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpPath, `${lines.join("\n")}\n`, { mode: 0o755 });
  fs.chmodSync(tmpPath, 0o755);
  fs.renameSync(tmpPath, wrapperPath);
' -- "$WRAPPER_PATH" "$INSTALL_DIR" "$NODE_EXPLICIT" "$RESOLVED_NODE_PATH"

# --- 9. Post-install smoke check ---
INSTALLED_VERSION="$("$WRAPPER_PATH" --version)"

log "Installed $INSTALLED_VERSION"
log "  Location : $INSTALL_DIR/current"
log "  Command  : $WRAPPER_PATH"
log ""
log "Run 'kotori' to start, 'kotori --app' for a standalone window, or 'kotori self-update' to update."

case ":${PATH:-}:" in
  *":$BIN_DIR:"*)
    ;;
  *)
    printf '\n'
    log "Note: $BIN_DIR is not currently in your PATH. Add it with:"
    printf '  # zsh (~/.zshrc):\n'
    printf '  export PATH="%s:$PATH"\n' "$BIN_DIR"
    printf '  # bash (~/.bashrc):\n'
    printf '  export PATH="%s:$PATH"\n' "$BIN_DIR"
    ;;
esac
