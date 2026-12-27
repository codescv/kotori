package dev.kotori.app;

import androidx.annotation.Nullable;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Pure-JVM implementation of Kotori's confined {@code Filesystem} plugin operations, backed by
 * {@link KotoriFileAccessGuard}. Zero {@code android.*} runtime dependencies so every operation
 * (including {@code readdir} filtering, symlink-safe {@code rmdir}, atomic {@code rename}, and
 * {@code downloadFile} scheme/redirect/cancel checks) is tested directly on the JVM.
 */
final class KotoriFilesystemOps {
    private static final int MAX_REDIRECTS = 5;
    private static final int BUFFER_SIZE = 32 * 1024;
    private static final long PROGRESS_THROTTLE_MS = 150L;

    static final class FilesystemException extends IOException {
        @Nullable final String code;

        FilesystemException(String message, @Nullable String code) {
            super(message);
            this.code = code;
        }
    }

    static final class FileEntry {
        final String name;
        final String type;
        final long size;
        final long ctime;
        final long mtime;
        final String uri;

        FileEntry(String name, String type, long size, long ctime, long mtime, String uri) {
            this.name = name;
            this.type = type;
            this.size = size;
            this.ctime = ctime;
            this.mtime = mtime;
            this.uri = uri;
        }
    }

    static final class DownloadResult {
        final String path;
        final String uri;

        DownloadResult(String path, String uri) {
            this.path = path;
            this.uri = uri;
        }
    }

    interface ProgressCallback {
        void onProgress(long bytes, long contentLength);
    }

    private final File filesDir;

    KotoriFilesystemOps(File filesDir) {
        this.filesDir = filesDir;
    }

    static String toFileUri(File file) {
        return "file://" + file.getAbsolutePath();
    }

    String getUri(@Nullable String path, @Nullable String directory) throws FilesystemException {
        File resolved = requirePath(path, directory, true, false);
        return toFileUri(resolved);
    }

    FileEntry stat(@Nullable String path, @Nullable String directory) throws FilesystemException {
        File resolved = requirePath(path, directory, true, false);
        if (!resolved.exists()) {
            throw new FilesystemException("File does not exist", "OS-PLUG-FILE-0008");
        }
        return toFileEntry(resolved);
    }

    String readFile(
        @Nullable String path,
        @Nullable String directory,
        @Nullable String encoding
    ) throws IOException {
        File resolved = requirePath(path, directory, false, false);
        if (!resolved.isFile()) {
            throw new FilesystemException("File does not exist", "OS-PLUG-FILE-0008");
        }
        byte[] bytes = readAllBytes(resolved);
        Charset charset = parseCharset(encoding);
        if (charset != null) {
            return new String(bytes, charset);
        }
        return encodeBase64(bytes);
    }

    String writeFile(
        @Nullable String path,
        @Nullable String directory,
        @Nullable String data,
        @Nullable String encoding,
        boolean recursive
    ) throws IOException {
        if (data == null) {
            throw new FilesystemException("Must provide data to write", "OS-PLUG-FILE-0012");
        }
        File target = requirePath(path, directory, false, true);
        byte[] payload = decodePayload(data, encoding);
        ensureParent(target, recursive);

        File parent = target.getParentFile();
        File tmp = new File(parent, ".kotori-w-" + UUID.randomUUID().toString().replace("-", "") + ".tmp");
        boolean moved = false;
        try {
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(payload);
                fos.flush();
            }
            KotoriFileAccessGuard.moveReplaceExisting(tmp, target);
            moved = true;
        } finally {
            if (!moved && tmp.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        }
        return toFileUri(target);
    }

    void appendFile(
        @Nullable String path,
        @Nullable String directory,
        @Nullable String data,
        @Nullable String encoding
    ) throws IOException {
        if (data == null) {
            throw new FilesystemException("Must provide data to write", "OS-PLUG-FILE-0012");
        }
        File target = requirePath(path, directory, false, true);
        byte[] payload = decodePayload(data, encoding);
        ensureParent(target, true);
        try (FileOutputStream fos = new FileOutputStream(target, true)) {
            fos.write(payload);
            fos.flush();
        }
    }

    List<FileEntry> readdir(@Nullable String path, @Nullable String directory)
        throws FilesystemException {
        File target = requirePath(path, directory, true, false);
        if (!target.isDirectory()) {
            throw new FilesystemException("Folder does not exist", "OS-PLUG-FILE-0008");
        }
        File[] children = target.listFiles();
        List<FileEntry> entries = new ArrayList<>();
        if (children == null) {
            return entries;
        }
        Arrays.sort(children, Comparator.comparing(File::getName));
        for (File child : children) {
            if (child == null) continue;
            if (KotoriFileAccessGuard.isProtectedVibeOtaEntryName(child.getName())) {
                continue;
            }
            // Hide any symlink escaping filesDir or pointing into vibe_ota.
            if (KotoriFileAccessGuard.resolveFilesystemPath(
                filesDir, null, child.getAbsolutePath(), false, false
            ) == null) {
                continue;
            }
            entries.add(toFileEntry(child));
        }
        return entries;
    }

    void mkdir(@Nullable String path, @Nullable String directory, boolean recursive)
        throws FilesystemException {
        File target = requirePath(path, directory, false, true);
        if (target.exists()) {
            if (target.isDirectory()) return;
            throw new FilesystemException("A file already exists at this path", "OS-PLUG-FILE-0010");
        }
        boolean created = recursive ? target.mkdirs() : target.mkdir();
        if (!created && !target.isDirectory()) {
            throw new FilesystemException("Could not create directory", "OS-PLUG-FILE-0010");
        }
    }

    void rmdir(@Nullable String path, @Nullable String directory, boolean recursive)
        throws FilesystemException {
        File target = requirePath(path, directory, false, true);
        if (!target.exists()) {
            throw new FilesystemException("Folder does not exist", "OS-PLUG-FILE-0008");
        }
        if (target.isDirectory() && !recursive) {
            String[] list = target.list();
            if (list != null && list.length > 0) {
                throw new FilesystemException("Folder is not empty", "OS-PLUG-FILE-0011");
            }
        }
        if (!KotoriFileAccessGuard.deleteRecursiveSymlinkSafe(filesDir, target)) {
            throw new FilesystemException("Failed to remove directory", "OS-PLUG-FILE-0010");
        }
    }

    void deleteFile(@Nullable String path, @Nullable String directory) throws FilesystemException {
        File target = requirePath(path, directory, false, true);
        if (!target.exists()) {
            throw new FilesystemException("File does not exist", "OS-PLUG-FILE-0008");
        }
        if (target.isDirectory()) {
            throw new FilesystemException("Path is a directory; use rmdir", "OS-PLUG-FILE-0010");
        }
        if (!KotoriFileAccessGuard.unlinkNoFollow(target)) {
            throw new FilesystemException("Failed to delete file", "OS-PLUG-FILE-0010");
        }
    }

    void rename(
        @Nullable String fromPath,
        @Nullable String toPath,
        @Nullable String directory,
        @Nullable String toDirectory
    ) throws IOException {
        String effectiveToDir = toDirectory != null ? toDirectory : directory;
        File from = requirePath(fromPath, directory, false, true);
        File to = requirePath(toPath, effectiveToDir, false, true);
        if (!from.exists()) {
            throw new FilesystemException("File does not exist", "OS-PLUG-FILE-0008");
        }
        if (from.equals(to)) {
            return;
        }
        ensureParent(to, true);
        if (to.isDirectory() && !from.isDirectory()) {
            throw new FilesystemException("Destination is a directory", "OS-PLUG-FILE-0010");
        }
        KotoriFileAccessGuard.moveReplaceExisting(from, to);
    }

    String copy(
        @Nullable String fromPath,
        @Nullable String toPath,
        @Nullable String directory,
        @Nullable String toDirectory
    ) throws IOException {
        String effectiveToDir = toDirectory != null ? toDirectory : directory;
        File from = requirePath(fromPath, directory, false, true);
        File to = requirePath(toPath, effectiveToDir, false, true);
        if (!from.exists()) {
            throw new FilesystemException("File does not exist", "OS-PLUG-FILE-0008");
        }
        if (!from.equals(to)) {
            ensureParent(to, true);
            copyNoFollow(from, to);
        }
        return toFileUri(to);
    }

    DownloadResult downloadFile(
        @Nullable String rawUrl,
        @Nullable String path,
        @Nullable String directory,
        boolean recursive,
        @Nullable Map<String, String> headers,
        @Nullable AtomicBoolean cancelFlag,
        @Nullable AtomicReference<HttpURLConnection> activeConnection,
        @Nullable ProgressCallback progressCallback
    ) throws IOException {
        if (!KotoriFileAccessGuard.isAllowedHttpDownloadUrl(rawUrl)) {
            throw new FilesystemException("Only http and https URLs are allowed", "INVALID_URL");
        }
        File target = requirePath(path, directory, false, true);
        ensureParent(target, recursive);

        URL current = new URL(rawUrl.trim());
        HttpURLConnection conn = null;
        boolean completed = false;
        try {
            for (int redirect = 0; ; redirect++) {
                if (cancelFlag != null && cancelFlag.get()) {
                    throw new FilesystemException("Download cancelled", "CANCELLED");
                }
                conn = (HttpURLConnection) current.openConnection();
                if (activeConnection != null) {
                    activeConnection.set(conn);
                }
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(15_000);
                conn.setReadTimeout(60_000);
                conn.setRequestMethod("GET");
                if (headers != null) {
                    for (Map.Entry<String, String> entry : headers.entrySet()) {
                        String k = entry.getKey();
                        String v = entry.getValue();
                        if (k != null && !k.isEmpty() && v != null) {
                            conn.setRequestProperty(k, v);
                        }
                    }
                }

                int status = conn.getResponseCode();
                if (status == HttpURLConnection.HTTP_MOVED_PERM
                    || status == HttpURLConnection.HTTP_MOVED_TEMP
                    || status == HttpURLConnection.HTTP_SEE_OTHER
                    || status == 307
                    || status == 308) {
                    if (redirect >= MAX_REDIRECTS) {
                        throw new FilesystemException("Too many redirects", "DOWNLOAD_ERROR");
                    }
                    String location = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (location == null || location.trim().isEmpty()) {
                        throw new FilesystemException("Redirect missing Location", "DOWNLOAD_ERROR");
                    }
                    URL next = new URL(current, location.trim());
                    if (!KotoriFileAccessGuard.isAllowedHttpDownloadUrl(next.toString())) {
                        throw new FilesystemException("Redirect target scheme is not allowed", "INVALID_URL");
                    }
                    current = next;
                    continue;
                }
                if (status < 200 || status >= 300) {
                    throw new FilesystemException("HTTP " + status, "DOWNLOAD_ERROR");
                }
                break;
            }

            long contentLength = conn.getContentLengthLong();
            long bytesRead = 0L;
            long lastNotifyMs = 0L;

            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(target)) {
                byte[] buf = new byte[BUFFER_SIZE];
                int n;
                while ((n = in.read(buf)) >= 0) {
                    if (cancelFlag != null && cancelFlag.get()) {
                        throw new FilesystemException("Download cancelled", "CANCELLED");
                    }
                    if (n == 0) continue;
                    out.write(buf, 0, n);
                    bytesRead += n;
                    if (progressCallback != null) {
                        long now = System.currentTimeMillis();
                        if (now - lastNotifyMs >= PROGRESS_THROTTLE_MS) {
                            lastNotifyMs = now;
                            progressCallback.onProgress(bytesRead, contentLength);
                        }
                    }
                }
                out.flush();
            }

            if (cancelFlag != null && cancelFlag.get()) {
                throw new FilesystemException("Download cancelled", "CANCELLED");
            }
            if (progressCallback != null) {
                progressCallback.onProgress(bytesRead, contentLength);
            }
            completed = true;
            return new DownloadResult(target.getAbsolutePath(), toFileUri(target));
        } catch (IOException e) {
            if (cancelFlag != null && cancelFlag.get()) {
                throw new FilesystemException("Download cancelled", "CANCELLED");
            }
            throw e;
        } finally {
            if (activeConnection != null) {
                activeConnection.set(null);
            }
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Throwable ignored) {}
            }
            if (!completed && target.exists()) {
                KotoriFileAccessGuard.unlinkNoFollow(target);
            }
        }
    }

    private File requirePath(
        @Nullable String path,
        @Nullable String directory,
        boolean allowRoot,
        boolean rejectSymlinks
    ) throws FilesystemException {
        File resolved = KotoriFileAccessGuard.resolveFilesystemPath(
            filesDir, directory, path, allowRoot, rejectSymlinks
        );
        if (resolved == null) {
            throw new FilesystemException(
                "Path is outside allowed directories",
                "OS-PLUG-FILE-0005"
            );
        }
        return resolved;
    }

    private void ensureParent(File target, boolean recursive) throws FilesystemException {
        File parent = target.getParentFile();
        if (parent == null) {
            throw new FilesystemException("Parent folder doesn't exist", "OS-PLUG-FILE-0008");
        }
        File baseCanonical = KotoriFileAccessGuard.canonicalizeFile(filesDir);
        if (baseCanonical == null) {
            throw new FilesystemException("Storage root unavailable", "OS-PLUG-FILE-0005");
        }
        if (KotoriFileAccessGuard.containsSymlinkBeneath(parent, filesDir, baseCanonical)) {
            throw new FilesystemException("Symlink parent is not allowed", "OS-PLUG-FILE-0005");
        }
        if (parent.exists()) {
            if (!parent.isDirectory()) {
                throw new FilesystemException("Parent path is not a directory", "OS-PLUG-FILE-0010");
            }
            return;
        }
        if (!recursive) {
            throw new FilesystemException("Parent folder doesn't exist", "OS-PLUG-FILE-0008");
        }
        if (!parent.mkdirs() && !parent.isDirectory()) {
            throw new FilesystemException("Could not create parent folder", "OS-PLUG-FILE-0010");
        }
    }

    private void copyNoFollow(File from, File to) throws IOException {
        if (KotoriFileAccessGuard.isSymbolicLink(from) || KotoriFileAccessGuard.isSymbolicLink(to)) {
            throw new FilesystemException("Symbolic links are not allowed", "OS-PLUG-FILE-0005");
        }
        if (from.isDirectory()) {
            if (to.exists() && !to.isDirectory()) {
                throw new FilesystemException("Cannot copy directory onto file", "OS-PLUG-FILE-0010");
            }
            if (!to.exists() && !to.mkdirs()) {
                throw new FilesystemException("Failed to create target directory", "OS-PLUG-FILE-0010");
            }
            File[] children = from.listFiles();
            if (children != null) {
                for (File child : children) {
                    if (KotoriFileAccessGuard.isProtectedVibeOtaEntryName(child.getName())) continue;
                    copyNoFollow(child, new File(to, child.getName()));
                }
            }
            return;
        }
        try (FileInputStream in = new FileInputStream(from);
             FileOutputStream out = new FileOutputStream(to)) {
            byte[] buf = new byte[BUFFER_SIZE];
            int n;
            while ((n = in.read(buf)) >= 0) {
                if (n > 0) out.write(buf, 0, n);
            }
            out.flush();
        }
    }

    private static FileEntry toFileEntry(File file) {
        boolean isDir = file.isDirectory();
        long mtime = file.lastModified();
        return new FileEntry(
            file.getName(),
            isDir ? "directory" : "file",
            isDir ? 0L : file.length(),
            mtime,
            mtime,
            toFileUri(file)
        );
    }

    private static byte[] readAllBytes(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[BUFFER_SIZE];
            int n;
            while ((n = in.read(buf)) >= 0) {
                if (n > 0) out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    @Nullable
    private static Charset parseCharset(@Nullable String encoding) {
        if (encoding == null || encoding.trim().isEmpty()) return null;
        switch (encoding.trim().toLowerCase(Locale.ROOT)) {
            case "utf8":
            case "utf-8":
                return StandardCharsets.UTF_8;
            case "utf16":
            case "utf-16":
                return StandardCharsets.UTF_16;
            case "ascii":
                return StandardCharsets.US_ASCII;
            default:
                return null;
        }
    }

    private static byte[] decodePayload(String raw, @Nullable String encoding)
        throws FilesystemException {
        Charset charset = parseCharset(encoding);
        if (charset != null) {
            return raw.getBytes(charset);
        }
        return decodeBase64(raw);
    }

    // Pure-Java RFC 4648 Base64 codec (API 24+ & pure-JVM safe without android.util.Base64).
    private static final char[] B64_ENC =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray();
    private static final int[] B64_DEC = new int[128];
    static {
        Arrays.fill(B64_DEC, -1);
        for (int i = 0; i < B64_ENC.length; i++) {
            B64_DEC[B64_ENC[i]] = i;
        }
    }

    static String encodeBase64(byte[] data) {
        int len = data.length;
        if (len == 0) return "";
        StringBuilder sb = new StringBuilder(((len + 2) / 3) * 4);
        int i = 0;
        while (i + 2 < len) {
            int triple = ((data[i] & 0xFF) << 16)
                | ((data[i + 1] & 0xFF) << 8)
                | (data[i + 2] & 0xFF);
            sb.append(B64_ENC[(triple >>> 18) & 0x3F]);
            sb.append(B64_ENC[(triple >>> 12) & 0x3F]);
            sb.append(B64_ENC[(triple >>> 6) & 0x3F]);
            sb.append(B64_ENC[triple & 0x3F]);
            i += 3;
        }
        int rem = len - i;
        if (rem == 1) {
            int v = (data[i] & 0xFF) << 16;
            sb.append(B64_ENC[(v >>> 18) & 0x3F]);
            sb.append(B64_ENC[(v >>> 12) & 0x3F]);
            sb.append("==");
        } else if (rem == 2) {
            int v = ((data[i] & 0xFF) << 16) | ((data[i + 1] & 0xFF) << 8);
            sb.append(B64_ENC[(v >>> 18) & 0x3F]);
            sb.append(B64_ENC[(v >>> 12) & 0x3F]);
            sb.append(B64_ENC[(v >>> 6) & 0x3F]);
            sb.append('=');
        }
        return sb.toString();
    }

    static byte[] decodeBase64(String raw) throws FilesystemException {
        String body = raw;
        if (body.startsWith("data:")) {
            int comma = body.indexOf(',');
            if (comma >= 0) {
                body = body.substring(comma + 1);
            }
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream((body.length() * 3) / 4);
        int buf = 0;
        int bits = 0;
        boolean seenPad = false;
        for (int i = 0; i < body.length(); i++) {
            char c = body.charAt(i);
            if (c == '\n' || c == '\r' || c == ' ' || c == '\t') {
                continue;
            }
            if (c == '=') {
                seenPad = true;
                continue;
            }
            if (seenPad || c >= 128) {
                throw new FilesystemException(
                    "The supplied data is not valid base64 content",
                    "OS-PLUG-FILE-0013"
                );
            }
            int v = B64_DEC[c];
            if (v < 0) {
                throw new FilesystemException(
                    "The supplied data is not valid base64 content",
                    "OS-PLUG-FILE-0013"
                );
            }
            buf = (buf << 6) | v;
            bits += 6;
            if (bits >= 8) {
                bits -= 8;
                out.write((buf >>> bits) & 0xFF);
            }
        }
        return out.toByteArray();
    }
}
