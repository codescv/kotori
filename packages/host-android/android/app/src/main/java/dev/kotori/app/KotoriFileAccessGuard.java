package dev.kotori.app;

import android.annotation.SuppressLint;
import android.os.Build;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import androidx.annotation.Nullable;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Pure-JVM & API 24+ safe path and URI confinement guards for Kotori Android:
 * <ul>
 *   <li>Confines all {@code Filesystem} and {@code KotoriTorrent} paths strictly within canonical
 *       {@code filesDir} while unconditionally denying {@code filesDir/vibe_ota}
 *       (case-insensitively, including traversal syntax and existing or dangling symlinks),
 *       which also isolates {@code cacheDir/updates} APKs and {@code shared_prefs}.</li>
 *   <li>Provides strict proper non-symlink child resolution ({@link #resolveStrictChild}) for
 *       destructive and write operations ({@code deleteFile}, {@code rmdir}, {@code writeFile},
 *       {@code rename}, torrent {@code targetDir}) and symlink-safe recursive deletion
 *       ({@link #deleteRecursiveSymlinkSafe}).</li>
 *   <li>Guards local WebView / ServiceWorker requests ({@code /_capacitor_file_},
 *       {@code /_capacitor_content_}, OTA {@code BASE_PATH} traversal, and
 *       {@code native-bridge.js}).</li>
 * </ul>
 */
final class KotoriFileAccessGuard {
    static final String SCHEME_CONTENT = "content";
    static final String VIBE_OTA_DIR_NAME = "vibe_ota";
    static final String FILEPROVIDER_AUTHORITY_SUFFIX = ".fileprovider";
    static final String CAPACITOR_FILE_PREFIX = "/_capacitor_file_";
    static final String CAPACITOR_CONTENT_PREFIX = "/_capacitor_content_";
    private static final String NATIVE_BRIDGE_ASSET = "native-bridge.js";
    private static final int MAX_SYMLINK_HOPS = 40;

    private KotoriFileAccessGuard() {}

    /**
     * Validates a local WebView or ServiceWorker request path ({@code https://localhost/...})
     * before it reaches Capacitor's {@code WebViewLocalServer}:
     * <ul>
     *   <li>Rejects traversal ({@code ..}, {@code \}, NUL, CR/LF) in raw, decoded, and leniently
     *       decoded paths (blocking OTA {@code BASE_PATH + url.getPath()} escapes).</li>
     *   <li>Blocks {@code native-bridge.js} by {@code lastPathComponent} (case-insensitive).</li>
     *   <li>Confines {@code /_capacitor_file_<path>} strictly inside canonical {@code filesDir}
     *       minus {@code vibe_ota} (blocking {@code shared_prefs}, {@code cacheDir/updates},
     *       escaping symlinks, and outside paths).</li>
     *   <li>Confines {@code /_capacitor_content_<uri>} strictly to external {@code content://}
     *       URIs (rejecting own {@code <packageName>.fileprovider} authority variants).</li>
     *   <li>When an OTA bundle root ({@code activeOtaDir}) is active, verifies non-prefixed asset
     *       paths canonicalize within {@code activeOtaDir} without symlink escape.</li>
     * </ul>
     */
    static boolean isAllowedWebViewLocalPath(
        @Nullable String encodedPath,
        @Nullable String decodedPath,
        @Nullable File filesDir,
        @Nullable String packageName,
        @Nullable File activeOtaDir
    ) {
        if ((encodedPath == null || encodedPath.isEmpty())
            && (decodedPath == null || decodedPath.isEmpty())) {
            return true;
        }
        String raw = encodedPath != null ? encodedPath : decodedPath;
        String decoded = decodedPath != null ? decodedPath : lenientPercentDecode(raw);
        String lenientRaw = lenientPercentDecode(raw);

        if (hasUnsafePathSyntax(raw)
            || hasUnsafePathSyntax(decoded)
            || hasUnsafePathSyntax(lenientRaw)) {
            return false;
        }

        if (isNativeBridgeAssetPath(decoded) || isNativeBridgeAssetPath(lenientRaw)) {
            return false;
        }

        String rawLower = raw.toLowerCase(Locale.ROOT);
        String decodedLower = decoded.toLowerCase(Locale.ROOT);
        String lenientLower = lenientRaw.toLowerCase(Locale.ROOT);

        boolean mentionsFilePrefix =
            rawLower.contains(CAPACITOR_FILE_PREFIX)
                || decodedLower.contains(CAPACITOR_FILE_PREFIX)
                || lenientLower.contains(CAPACITOR_FILE_PREFIX);
        if (mentionsFilePrefix) {
            if (!rawLower.startsWith(CAPACITOR_FILE_PREFIX)
                || !decodedLower.startsWith(CAPACITOR_FILE_PREFIX)) {
                return false;
            }
            String subPath = decoded.substring(CAPACITOR_FILE_PREFIX.length());
            if (!subPath.startsWith("/")) {
                return false;
            }
            return resolveFilesystemPath(filesDir, null, subPath, false, false) != null;
        }

        boolean mentionsContentPrefix =
            rawLower.contains(CAPACITOR_CONTENT_PREFIX)
                || decodedLower.contains(CAPACITOR_CONTENT_PREFIX)
                || lenientLower.contains(CAPACITOR_CONTENT_PREFIX);
        if (mentionsContentPrefix) {
            if (!rawLower.startsWith(CAPACITOR_CONTENT_PREFIX)
                || !decodedLower.startsWith(CAPACITOR_CONTENT_PREFIX)) {
                return false;
            }
            String rawContentUri = "content:/" + raw.substring(CAPACITOR_CONTENT_PREFIX.length());
            String decodedContentUri =
                "content:/" + decoded.substring(CAPACITOR_CONTENT_PREFIX.length());
            return isAllowedSafUriString(rawContentUri, packageName)
                && isAllowedSafUriString(decodedContentUri, packageName);
        }

        if (activeOtaDir != null) {
            File canonicalOta = canonicalizeFile(activeOtaDir);
            if (canonicalOta == null) {
                return false;
            }
            String rel = stripLeadingSlashes(decoded);
            if (!rel.isEmpty()) {
                File rawCandidate = new File(canonicalOta, rel);
                File canonicalCandidate = canonicalizeFile(rawCandidate);
                if (canonicalCandidate == null
                    || !isEqualOrDescendant(canonicalCandidate, canonicalOta, false)
                    || containsSymlinkBeneath(rawCandidate, activeOtaDir, canonicalOta)) {
                    return false;
                }
            }
        }

        return true;
    }

    static boolean isProtectedVibeOtaEntryName(@Nullable String name) {
        return name != null && VIBE_OTA_DIR_NAME.equalsIgnoreCase(name.trim());
    }

    private static boolean isNativeBridgeAssetPath(String path) {
        String trimmed = stripTrailingSeparator(path);
        int slash = trimmed.lastIndexOf('/');
        String lastSegment = slash >= 0 ? trimmed.substring(slash + 1) : trimmed;
        return NATIVE_BRIDGE_ASSET.equalsIgnoreCase(lastSegment);
    }

    static String lenientPercentDecode(@Nullable String value) {
        if (value == null || value.indexOf('%') < 0) return value != null ? value : "";
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        ByteArrayOutputStream out = new ByteArrayOutputStream(bytes.length);
        int i = 0;
        while (i < bytes.length) {
            if (bytes[i] == '%' && i + 2 < bytes.length) {
                int hi = hexDigit(bytes[i + 1]);
                int lo = hexDigit(bytes[i + 2]);
                if (hi >= 0 && lo >= 0) {
                    out.write((hi << 4) | lo);
                    i += 3;
                    continue;
                }
            }
            out.write(bytes[i]);
            i++;
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static int hexDigit(byte b) {
        if (b >= '0' && b <= '9') return b - '0';
        if (b >= 'a' && b <= 'f') return b - 'a' + 10;
        if (b >= 'A' && b <= 'F') return b - 'A' + 10;
        return -1;
    }

    /**
     * Validates a raw SAF URI string: requires {@code content://} with a non-empty authority and
     * rejects Kotori's own {@code <packageName>.fileprovider} authority (including multi-user
     * {@code <userId>@<authority>}, {@code :port}, case, and percent-encoded variants).
     */
    static boolean isAllowedSafUriString(@Nullable String rawUri, @Nullable String packageName) {
        if (rawUri == null) return false;
        String trimmed = rawUri.trim();
        if (trimmed.isEmpty() || containsControlOrNul(trimmed)) {
            return false;
        }
        int colon = trimmed.indexOf(':');
        if (colon <= 0) return false;
        String scheme = trimmed.substring(0, colon);
        if (!SCHEME_CONTENT.equalsIgnoreCase(scheme)) {
            return false;
        }
        if (!trimmed.regionMatches(colon, "://", 0, 3)) {
            return false;
        }
        int authStart = colon + 3;
        int authEnd = trimmed.length();
        for (int i = authStart; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (c == '/' || c == '?' || c == '#') {
                authEnd = i;
                break;
            }
            if (c == '\\' || c == '%') {
                return false;
            }
        }
        String authority = trimmed.substring(authStart, authEnd);
        return isAllowedSafUri(scheme, authority, packageName);
    }

    static boolean isAllowedSafUri(
        @Nullable String scheme,
        @Nullable String authority,
        @Nullable String packageName
    ) {
        if (scheme == null || !SCHEME_CONTENT.equalsIgnoreCase(scheme.trim())) {
            return false;
        }
        if (packageName == null || packageName.trim().isEmpty()) {
            return false;
        }
        if (authority == null || containsControlOrNul(authority)) {
            return false;
        }
        if (authority.indexOf('\\') >= 0 || authority.indexOf('%') >= 0) {
            return false;
        }
        String normalizedHost = normalizeAuthorityHost(authority);
        if (normalizedHost.isEmpty()) {
            return false;
        }
        String ownAuthority =
            (packageName.trim() + FILEPROVIDER_AUTHORITY_SUFFIX).toLowerCase(Locale.ROOT);
        return !normalizedHost.equals(ownAuthority);
    }

    static String normalizeAuthorityHost(@Nullable String rawAuthority) {
        if (rawAuthority == null) return "";
        String s = rawAuthority.trim();
        int at = s.lastIndexOf('@');
        if (at >= 0) {
            s = s.substring(at + 1);
        }
        int colon = s.indexOf(':');
        if (colon >= 0) {
            s = s.substring(0, colon);
        }
        return s.trim().toLowerCase(Locale.ROOT);
    }

    /**
     * Validates that {@code rawUrl} is strictly an {@code http://} or {@code https://} URL with a
     * non-empty host and no control characters.
     */
    static boolean isAllowedHttpDownloadUrl(@Nullable String rawUrl) {
        if (rawUrl == null) return false;
        String trimmed = rawUrl.trim();
        if (trimmed.isEmpty() || containsControlOrNul(trimmed)) {
            return false;
        }
        try {
            URL url = new URL(trimmed);
            String scheme = url.getProtocol();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                return false;
            }
            String host = url.getHost();
            if (host == null || host.trim().isEmpty()) {
                return false;
            }
            URI uri = url.toURI();
            String uriScheme = uri.getScheme();
            String uriHost = uri.getHost();
            return ("http".equalsIgnoreCase(uriScheme) || "https".equalsIgnoreCase(uriScheme))
                && uriHost != null
                && !uriHost.trim().isEmpty();
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Resolves a {@code Filesystem} plugin path strictly inside canonical {@code filesDir} minus
     * {@code vibe_ota}. Only {@code directory == null / "" / "DATA"} is accepted (blocking
     * {@code Directory.Cache} and external roots).
     *
     * @param allowRoot when {@code true} (read-only {@code getUri}/{@code stat}/{@code readdir}),
     *     {@code filesDir} itself may be returned; when {@code false}, only strict proper
     *     descendants are accepted.
     * @param rejectSymlinkComponents when {@code true} (destructive/write/torrent ops), any
     *     symbolic link strictly beneath {@code filesDir} is rejected even if its target stays
     *     inside {@code filesDir}.
     */
    @Nullable
    static File resolveFilesystemPath(
        @Nullable File filesDir,
        @Nullable String directory,
        @Nullable String rawPath,
        boolean allowRoot,
        boolean rejectSymlinkComponents
    ) {
        if (filesDir == null) return null;
        boolean hasDir = directory != null && !directory.trim().isEmpty();
        if (hasDir && !"DATA".equalsIgnoreCase(directory.trim())) {
            return null;
        }

        String path = rawPath == null ? "" : rawPath;
        if (hasUnsafePathSyntax(path) || hasUnsafePathSyntax(lenientPercentDecode(path))) {
            return null;
        }

        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.startsWith("file://")) {
            path = path.substring("file://".length());
            if (!path.startsWith("/")) {
                return null;
            }
        } else if (path.contains("://") || lower.startsWith("file:")) {
            return null;
        }

        File baseCanonical = canonicalizeFile(filesDir);
        if (baseCanonical == null) return null;
        String baseCanonPath = stripTrailingSeparator(baseCanonical.getPath());
        String baseRawPath = stripTrailingSeparator(filesDir.getAbsolutePath());

        File rawCandidate;
        if (hasDir) {
            if (path.isEmpty()) {
                return allowRoot ? baseCanonical : null;
            }
            if (path.startsWith("/")) {
                if (isPathPrefixMatch(path, baseCanonPath) || isPathPrefixMatch(path, baseRawPath)) {
                    rawCandidate = new File(path);
                } else {
                    String rel = stripLeadingSlashes(path);
                    if (rel.isEmpty()) {
                        return allowRoot ? baseCanonical : null;
                    }
                    rawCandidate = new File(baseCanonical, rel);
                }
            } else {
                rawCandidate = new File(baseCanonical, path);
            }
        } else {
            if (path.isEmpty() || !path.startsWith("/")) {
                return null;
            }
            rawCandidate = new File(path);
        }

        File canonicalTarget = canonicalizeFile(rawCandidate);
        if (canonicalTarget == null) return null;

        if (!isEqualOrDescendant(canonicalTarget, baseCanonical, false)) {
            return null;
        }
        if (canonicalTarget.equals(baseCanonical)) {
            return allowRoot ? canonicalTarget : null;
        }
        if (isInsideProtectedVibeOta(baseCanonical, canonicalTarget)) {
            return null;
        }
        if (rejectSymlinkComponents
            && containsSymlinkBeneath(rawCandidate, filesDir, baseCanonical)) {
            return null;
        }
        return canonicalTarget;
    }

    /**
     * Resolves an absolute path (or {@code file://} URI) strictly to a proper non-symlink
     * descendant of canonical {@code filesDir} outside {@code vibe_ota} (never {@code filesDir}
     * itself). Used by destructive filesystem ops and {@code KotoriTorrentPlugin.startTorrent}.
     */
    @Nullable
    static File resolveStrictChild(@Nullable File filesDir, @Nullable String rawPath) {
        return resolveFilesystemPath(filesDir, null, rawPath, false, true);
    }

    /**
     * Validates a torrent output file ({@code targetDir + relativePath}) as a strict proper
     * non-symlink descendant of both {@code targetDir} and {@code filesDir} outside
     * {@code vibe_ota}.
     */
    @Nullable
    static File resolveTorrentOutputFile(
        @Nullable File filesDir,
        @Nullable File targetDir,
        @Nullable String relativePath
    ) {
        if (filesDir == null || targetDir == null || relativePath == null) return null;
        String rel = relativePath.trim();
        if (rel.isEmpty() || rel.startsWith("/")
            || hasUnsafePathSyntax(rel)
            || hasUnsafePathSyntax(lenientPercentDecode(rel))) {
            return null;
        }
        File safeTargetDir = resolveStrictChild(filesDir, targetDir.getAbsolutePath());
        if (safeTargetDir == null) return null;

        File baseCanonical = canonicalizeFile(filesDir);
        if (baseCanonical == null) return null;

        File rawCandidate = new File(safeTargetDir, rel);
        File canonicalCandidate = canonicalizeFile(rawCandidate);
        if (canonicalCandidate == null) return null;

        if (canonicalCandidate.equals(safeTargetDir)
            || !isEqualOrDescendant(canonicalCandidate, safeTargetDir, false)) {
            return null;
        }
        if (canonicalCandidate.equals(baseCanonical)
            || !isEqualOrDescendant(canonicalCandidate, baseCanonical, false)) {
            return null;
        }
        if (isInsideProtectedVibeOta(baseCanonical, canonicalCandidate)) {
            return null;
        }
        if (containsSymlinkBeneath(rawCandidate, safeTargetDir, safeTargetDir)
            || containsSymlinkBeneath(rawCandidate, filesDir, baseCanonical)) {
            return null;
        }
        return canonicalCandidate;
    }

    /**
     * Recursively deletes {@code target} after verifying it is a strict proper non-symlink
     * descendant of canonical {@code filesDir} outside {@code vibe_ota}. Encountered child
     * symlinks are unlinked without recursing into their targets.
     */
    static boolean deleteRecursiveSymlinkSafe(@Nullable File filesDir, @Nullable File target) {
        if (filesDir == null || target == null) return false;
        File safeTarget = resolveStrictChild(filesDir, target.getAbsolutePath());
        if (safeTarget == null) return false;
        if (!safeTarget.exists() && !isSymbolicLink(safeTarget)) {
            return true;
        }
        return deleteTreeNoFollow(safeTarget);
    }

    private static boolean deleteTreeNoFollow(File node) {
        if (node == null) return false;
        if (isSymbolicLink(node)) {
            return unlinkNoFollow(node);
        }
        if (node.isDirectory()) {
            File[] children = node.listFiles();
            if (children != null) {
                for (File child : children) {
                    if (!deleteTreeNoFollow(child)) {
                        return false;
                    }
                }
            }
        }
        return unlinkNoFollow(node);
    }

    /**
     * Returns {@code true} if {@code rawCandidate} or any existing component strictly beneath
     * {@code baseDir} / {@code baseCanonical} is a symbolic link, or if walking up never reaches
     * the base directory.
     */
    static boolean containsSymlinkBeneath(File rawCandidate, File baseDir, File baseCanonical) {
        File baseRawNorm = normalizeLexical(baseDir.getAbsoluteFile());
        File current = normalizeLexical(rawCandidate.getAbsoluteFile());
        while (true) {
            if (current.equals(baseRawNorm) || current.equals(baseCanonical)) {
                return false;
            }
            if (isSymbolicLink(current)) {
                return true;
            }
            if (current.exists()) {
                try {
                    if (current.getCanonicalFile().equals(baseCanonical)) {
                        return false;
                    }
                } catch (IOException ignored) {
                    return true;
                }
            }
            File parent = current.getParentFile();
            if (parent == null || parent.equals(current)) {
                return true;
            }
            current = parent;
        }
    }

    /**
     * Resolves symlinks from the nearest existing ancestor (also following dangling symlinks up
     * to {@value #MAX_SYMLINK_HOPS} hops) and re-appends non-existent trailing components.
     */
    @Nullable
    static File canonicalizeFile(@Nullable File input) {
        if (input == null) return null;
        File current = normalizeLexical(input.getAbsoluteFile());
        List<String> trailing = new ArrayList<>();
        int hops = 0;

        while (true) {
            if (isSymbolicLink(current)) {
                hops++;
                if (hops > MAX_SYMLINK_HOPS) {
                    return null;
                }
                String linkDest = readSymbolicLink(current);
                if (linkDest == null) {
                    return null;
                }
                File parent = current.getParentFile();
                File resolvedParent = parent;
                if (parent != null && parent.exists() && !isSymbolicLink(parent)) {
                    try {
                        resolvedParent = parent.getCanonicalFile();
                    } catch (IOException ignored) {
                        resolvedParent = parent;
                    }
                }
                File target = linkDest.startsWith(File.separator) || resolvedParent == null
                    ? new File(linkDest)
                    : new File(resolvedParent, linkDest);
                for (int i = trailing.size() - 1; i >= 0; i--) {
                    target = new File(target, trailing.get(i));
                }
                current = normalizeLexical(target.getAbsoluteFile());
                trailing.clear();
                continue;
            }
            if (current.exists()) {
                try {
                    File result = current.getCanonicalFile();
                    for (int i = trailing.size() - 1; i >= 0; i--) {
                        result = new File(result, trailing.get(i));
                    }
                    return normalizeLexical(result);
                } catch (IOException e) {
                    return null;
                }
            }
            File parent = current.getParentFile();
            String name = current.getName();
            if (parent == null || name.isEmpty() || parent.equals(current)) {
                File result = current;
                for (int i = trailing.size() - 1; i >= 0; i--) {
                    result = new File(result, trailing.get(i));
                }
                return normalizeLexical(result);
            }
            trailing.add(name);
            current = parent;
        }
    }

    static boolean isSymbolicLink(@Nullable File file) {
        if (file == null) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return isSymbolicLinkNio(file);
        }
        Boolean posix = tryOsIsSymbolicLink(file.getPath());
        if (posix != null) {
            return posix;
        }
        // Pure-JVM unit tests (Build.VERSION.SDK_INT == 0; unreachable on Android API 24+).
        if (Build.VERSION.SDK_INT == 0) {
            return isSymbolicLinkNio(file);
        }
        return true;
    }

    @Nullable
    static String readSymbolicLink(@Nullable File file) {
        if (file == null) return null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return readSymbolicLinkNio(file);
        }
        String posix = tryOsReadlink(file.getPath());
        if (posix != null) {
            return posix;
        }
        if (Build.VERSION.SDK_INT == 0) {
            return readSymbolicLinkNio(file);
        }
        return null;
    }

    static boolean unlinkNoFollow(File file) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return deleteIfExistsNio(file);
        }
        Boolean posix = tryOsRemove(file.getPath());
        if (posix != null) {
            return posix;
        }
        if (Build.VERSION.SDK_INT == 0) {
            return deleteIfExistsNio(file);
        }
        return file.delete();
    }

    static void moveReplaceExisting(File from, File to) throws IOException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            moveReplaceExistingNio(from, to);
            return;
        }
        try {
            Os.rename(from.getAbsolutePath(), to.getAbsolutePath());
            return;
        } catch (ErrnoException e) {
            throw new IOException("rename failed: " + e.getMessage(), e);
        } catch (Throwable stubOnJvm) {
            if (Build.VERSION.SDK_INT == 0) {
                moveReplaceExistingNio(from, to);
                return;
            }
            if (to.exists() && !to.delete()) {
                throw new IOException("Failed to overwrite destination: " + to.getName());
            }
            if (!from.renameTo(to)) {
                throw new IOException("Failed to rename file");
            }
        }
    }

    @SuppressLint("NewApi")
    private static boolean isSymbolicLinkNio(File file) {
        try {
            return Files.isSymbolicLink(file.toPath());
        } catch (Exception e) {
            return true;
        }
    }

    @SuppressLint("NewApi")
    @Nullable
    private static String readSymbolicLinkNio(File file) {
        try {
            Path target = Files.readSymbolicLink(file.toPath());
            return target != null ? target.toString() : null;
        } catch (Exception e) {
            return null;
        }
    }

    @SuppressLint("NewApi")
    private static boolean deleteIfExistsNio(File file) {
        try {
            Files.deleteIfExists(file.toPath());
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    @SuppressLint("NewApi")
    private static void moveReplaceExistingNio(File from, File to) throws IOException {
        try {
            Files.move(
                from.toPath(),
                to.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
                StandardCopyOption.ATOMIC_MOVE
            );
        } catch (IOException atomicUnsupported) {
            Files.move(from.toPath(), to.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    @Nullable
    private static Boolean tryOsIsSymbolicLink(String path) {
        try {
            StructStat st = Os.lstat(path);
            return st != null && OsConstants.S_ISLNK(st.st_mode);
        } catch (ErrnoException e) {
            if (e.errno == OsConstants.ENOENT || e.errno == OsConstants.ENOTDIR) {
                return Boolean.FALSE;
            }
            return Boolean.TRUE;
        } catch (Throwable stubOnJvm) {
            return null;
        }
    }

    @Nullable
    private static String tryOsReadlink(String path) {
        try {
            return Os.readlink(path);
        } catch (ErrnoException e) {
            return null;
        } catch (Throwable stubOnJvm) {
            return null;
        }
    }

    @Nullable
    private static Boolean tryOsRemove(String path) {
        try {
            Os.remove(path);
            return Boolean.TRUE;
        } catch (ErrnoException e) {
            if (e.errno == OsConstants.ENOENT) {
                return Boolean.TRUE;
            }
            return Boolean.FALSE;
        } catch (Throwable stubOnJvm) {
            return null;
        }
    }

    private static boolean isInsideProtectedVibeOta(File baseCanonical, File canonicalTarget) {
        String baseStr = stripTrailingSeparator(baseCanonical.getPath());
        String targetStr = stripTrailingSeparator(canonicalTarget.getPath());
        if (targetStr.startsWith(baseStr + File.separator)) {
            String rel = targetStr.substring(baseStr.length() + 1);
            String[] segments = rel.split("/");
            if (segments.length > 0 && VIBE_OTA_DIR_NAME.equalsIgnoreCase(segments[0])) {
                return true;
            }
            for (String seg : segments) {
                if (VIBE_OTA_DIR_NAME.equalsIgnoreCase(seg)) {
                    return true;
                }
            }
        }
        File otaCanonical = canonicalizeFile(new File(baseCanonical, VIBE_OTA_DIR_NAME));
        return otaCanonical != null && isEqualOrDescendant(canonicalTarget, otaCanonical, true);
    }

    static boolean isEqualOrDescendant(File target, File root, boolean caseInsensitive) {
        String p = stripTrailingSeparator(target.getPath());
        String r = stripTrailingSeparator(root.getPath());
        if (caseInsensitive) {
            p = p.toLowerCase(Locale.ROOT);
            r = r.toLowerCase(Locale.ROOT);
        }
        if (p.equals(r)) return true;
        if (r.equals(File.separator)) return p.startsWith(File.separator);
        return p.startsWith(r + File.separator);
    }

    private static boolean isPathPrefixMatch(String path, String root) {
        String p = stripTrailingSeparator(path);
        String r = stripTrailingSeparator(root);
        return p.equals(r) || p.startsWith(r + "/");
    }

    private static File normalizeLexical(File file) {
        String path = file.getPath();
        boolean abs = path.startsWith("/");
        String[] rawParts = path.split("/");
        List<String> stack = new ArrayList<>(rawParts.length);
        for (String part : rawParts) {
            if (part.isEmpty() || ".".equals(part)) {
                continue;
            }
            if ("..".equals(part)) {
                if (!stack.isEmpty() && !"..".equals(stack.get(stack.size() - 1))) {
                    stack.remove(stack.size() - 1);
                } else if (!abs) {
                    stack.add("..");
                }
            } else {
                stack.add(part);
            }
        }
        StringBuilder sb = new StringBuilder();
        if (abs) sb.append('/');
        for (int i = 0; i < stack.size(); i++) {
            if (i > 0) sb.append('/');
            sb.append(stack.get(i));
        }
        return new File(sb.length() == 0 ? (abs ? "/" : ".") : sb.toString());
    }

    private static String stripLeadingSlashes(String value) {
        int i = 0;
        while (i < value.length() && value.charAt(i) == '/') {
            i++;
        }
        return value.substring(i);
    }

    private static String stripTrailingSeparator(String path) {
        String s = path;
        while (s.length() > 1 && s.endsWith(File.separator)) {
            s = s.substring(0, s.length() - 1);
        }
        return s;
    }

    static boolean hasUnsafePathSyntax(String value) {
        if (containsControlOrNul(value) || value.indexOf('\\') >= 0) {
            return true;
        }
        String inspect = value;
        String lower = inspect.toLowerCase(Locale.ROOT);
        if (lower.startsWith("file://")) {
            inspect = inspect.substring("file://".length());
        } else if (lower.startsWith("file:")) {
            inspect = inspect.substring("file:".length());
        }
        String[] parts = inspect.split("/");
        for (String part : parts) {
            if ("..".equals(part)) {
                return true;
            }
        }
        return false;
    }

    private static boolean containsControlOrNul(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '\0' || c == '\r' || c == '\n') {
                return true;
            }
        }
        return false;
    }
}
