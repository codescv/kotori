package dev.kotori.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Pure-JVM regression tests for {@link KotoriFileAccessGuard}:
 * <ul>
 *   <li>Confines {@code Filesystem} and {@code KotoriTorrent} paths to canonical {@code filesDir}
 *       minus {@code vibe_ota} (blocking {@code Directory.Cache}, {@code cacheDir/updates} APKs,
 *       {@code shared_prefs}, traversal, and existing or dangling symlinks).</li>
 *   <li>Enforces strict proper non-symlink descendant semantics for destructive operations and
 *       symlink-safe recursive deletion.</li>
 *   <li>Guards WebView and ServiceWorker local paths ({@code /_capacitor_file_},
 *       {@code /_capacitor_content_} rejecting own {@code dev.kotori.app.fileprovider}, OTA
 *       {@code BASE_PATH} traversal / symlink escape, and {@code native-bridge.js}).</li>
 * </ul>
 */
public class KotoriFileAccessGuardTest {
    private static final String PKG = "dev.kotori.app";

    @Rule
    public final TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void safGuard_allowsExternalContentUrisAndRejectsOwnFileProvider() {
        assertTrue(KotoriFileAccessGuard.isAllowedSafUriString(
            "content://com.android.externalstorage.documents/tree/primary%3AAnime",
            PKG
        ));
        assertTrue(KotoriFileAccessGuard.isAllowedSafUri(
            "content",
            "com.android.providers.downloads.documents",
            PKG
        ));

        String[] rejected = new String[] {
            "content://dev.kotori.app.fileprovider/updates/kotori.apk",
            "CONTENT://DEV.KOTORI.APP.FILEPROVIDER/feedback/log.txt",
            "content://0@dev.kotori.app.fileprovider/my_cache_images/secret.txt",
            "content://10@DEV.KOTORI.APP.FILEPROVIDER:443/updates/kotori.apk",
            "content://dev.kotori.app.%66ileprovider/updates/kotori.apk",
            "file:///data/user/0/dev.kotori.app/files/vibe_ota/ota-state.json",
            "content:///etc/hosts",
            "http://example.com/a.mp4",
        };
        for (String uri : rejected) {
            assertFalse("Expected SAF rejection for " + uri,
                KotoriFileAccessGuard.isAllowedSafUriString(uri, PKG));
        }
    }

    @Test
    public void filesystemPathGuard_confinesToFilesDirMinusVibeOtaAndRejectsCache()
        throws IOException {
        File filesDir = tmp.newFolder("files");
        File cacheDir = tmp.newFolder("cache");
        File updatesDir = new File(cacheDir, "updates");
        assertTrue(updatesDir.mkdirs());
        File cachedApk = new File(updatesDir, "kotori-0.1.70.apk");
        Files.write(cachedApk.toPath(), "apk".getBytes(StandardCharsets.UTF_8));

        File downloadsDir = new File(filesDir, "downloads");
        assertTrue(downloadsDir.mkdirs());
        File vibeOtaDir = new File(filesDir, "vibe_ota");
        assertTrue(vibeOtaDir.mkdirs());
        File otaState = new File(vibeOtaDir, "ota-state.json");
        Files.write(otaState.toPath(), "{\"schema\":1}".getBytes(StandardCharsets.UTF_8));

        // Read-only root allowed when allowRoot=true, rejected when allowRoot=false.
        File rootUri = KotoriFileAccessGuard.resolveFilesystemPath(filesDir, "DATA", "", true, false);
        assertNotNull(rootUri);
        assertEquals(filesDir.getCanonicalPath(), rootUri.getCanonicalPath());
        assertNull(KotoriFileAccessGuard.resolveFilesystemPath(filesDir, "DATA", "", false, true));
        assertNull(KotoriFileAccessGuard.resolveStrictChild(filesDir, filesDir.getAbsolutePath()));
        assertNull(KotoriFileAccessGuard.resolveStrictChild(filesDir, "file://" + filesDir.getAbsolutePath()));

        // Directory.Cache and other non-DATA directories are unconditionally rejected.
        assertNull(KotoriFileAccessGuard.resolveFilesystemPath(filesDir, "CACHE", "updates/kotori-0.1.70.apk", true, false));
        assertNull(KotoriFileAccessGuard.resolveFilesystemPath(filesDir, "EXTERNAL", "a.txt", true, false));
        assertNull(KotoriFileAccessGuard.resolveFilesystemPath(filesDir, "DOCUMENTS", "a.txt", true, false));
        assertNull(KotoriFileAccessGuard.resolveStrictChild(filesDir, cachedApk.getAbsolutePath()));

        // Valid child under filesDir (relative with DATA, absolute, or file://).
        File relOk = KotoriFileAccessGuard.resolveFilesystemPath(
            filesDir, "DATA", "downloads/[100%] ep01.mkv", false, true);
        assertNotNull(relOk);
        assertEquals(
            new File(downloadsDir, "[100%] ep01.mkv").getCanonicalPath(),
            relOk.getCanonicalPath()
        );
        File absOk = KotoriFileAccessGuard.resolveStrictChild(
            filesDir, "file://" + new File(downloadsDir, "task-1").getAbsolutePath());
        assertNotNull(absOk);

        // vibe_ota, case variants, traversal, backslash, NUL, and symlinks rejected.
        String[] blocked = new String[] {
            "vibe_ota",
            "vibe_ota/ota-state.json",
            "VIBE_OTA/ota-state.json",
            "downloads/../vibe_ota/ota-state.json",
            "downloads/%2e%2e/vibe_ota/ota-state.json",
            "downloads\\..\\vibe_ota\\ota-state.json",
            "downloads/ep1.mkv\0.txt",
            "../cache/updates/kotori-0.1.70.apk",
        };
        for (String p : blocked) {
            assertNull("DATA must reject: " + p,
                KotoriFileAccessGuard.resolveFilesystemPath(filesDir, "DATA", p, true, false));
        }
        assertNull(KotoriFileAccessGuard.resolveStrictChild(filesDir, otaState.getAbsolutePath()));

        // Symlink inside downloads pointing to vibe_ota, outside cache, or even another child inside filesDir.
        Path otaLink = downloadsDir.toPath().resolve("ota-link");
        Files.createSymbolicLink(otaLink, vibeOtaDir.toPath());
        assertNull(KotoriFileAccessGuard.resolveFilesystemPath(
            filesDir, "DATA", "downloads/ota-link/ota-state.json", true, false));
        assertNull(KotoriFileAccessGuard.resolveStrictChild(
            filesDir, otaLink.resolve("sub").toString()));

        Path danglingOtaLink = downloadsDir.toPath().resolve("dangling-ota");
        Files.createSymbolicLink(danglingOtaLink, Path.of("../vibe_ota/bundles/9.9.9/index.html"));
        assertNull(KotoriFileAccessGuard.resolveFilesystemPath(
            filesDir, "DATA", "downloads/dangling-ota", true, false));

        File realSub = new File(downloadsDir, "real-sub");
        assertTrue(realSub.mkdirs());
        Path internalLink = downloadsDir.toPath().resolve("internal-link");
        Files.createSymbolicLink(internalLink, realSub.toPath());
        // Strict non-symlink child rejects even internal symlinks for destructive/write/torrent ops.
        assertNull(KotoriFileAccessGuard.resolveStrictChild(filesDir, internalLink.toString()));
        assertNull(KotoriFileAccessGuard.resolveStrictChild(
            filesDir, internalLink.resolve("child").toString()));
    }

    @Test
    public void torrentOutputAndSymlinkSafeDelete_enforceConfinementAndNeverFollowSymlinks()
        throws IOException {
        File filesDir = tmp.newFolder("bt_files");
        File vibeOtaDir = new File(filesDir, "vibe_ota");
        assertTrue(vibeOtaDir.mkdirs());
        File otaMarker = new File(vibeOtaDir, "ota-state.json");
        Files.write(otaMarker.toPath(), "{\"schema\":1}".getBytes(StandardCharsets.UTF_8));
        File rootMarker = new File(filesDir, "keep-root.txt");
        Files.write(rootMarker.toPath(), "keep".getBytes(StandardCharsets.UTF_8));

        File taskDir = new File(filesDir, "downloads/task-1");
        assertTrue(taskDir.mkdirs());

        // Valid torrent output file resolves cleanly.
        File validOut = KotoriFileAccessGuard.resolveTorrentOutputFile(
            filesDir, taskDir, "Show/Season 1/ep01.mkv");
        assertNotNull(validOut);
        assertEquals(
            new File(taskDir, "Show/Season 1/ep01.mkv").getCanonicalPath(),
            validOut.getCanonicalPath()
        );

        // TOCTOU symlink planted inside taskDir pointing to vibe_ota is rejected.
        Path evilShow = taskDir.toPath().resolve("EvilShow");
        Files.createSymbolicLink(evilShow, vibeOtaDir.toPath());
        assertNull(KotoriFileAccessGuard.resolveTorrentOutputFile(
            filesDir, taskDir, "EvilShow/ota-state.json"));
        assertNull(KotoriFileAccessGuard.resolveTorrentOutputFile(
            filesDir, filesDir, "downloads/ep01.mkv"));
        assertNull(KotoriFileAccessGuard.resolveTorrentOutputFile(
            filesDir, vibeOtaDir, "ep01.mkv"));

        // deleteRecursiveSymlinkSafe refuses filesDir root, vibe_ota, and symlinked targetDir.
        assertFalse(KotoriFileAccessGuard.deleteRecursiveSymlinkSafe(filesDir, filesDir));
        assertFalse(KotoriFileAccessGuard.deleteRecursiveSymlinkSafe(filesDir, vibeOtaDir));
        assertTrue(rootMarker.exists());
        assertTrue(otaMarker.exists());

        Path linkTargetDir = filesDir.toPath().resolve("downloads/link-task");
        Files.createSymbolicLink(linkTargetDir, vibeOtaDir.toPath());
        assertFalse(KotoriFileAccessGuard.deleteRecursiveSymlinkSafe(filesDir, linkTargetDir.toFile()));
        assertTrue("Target of symlinked taskDir must survive", otaMarker.exists());

        // deleteRecursiveSymlinkSafe on a real taskDir containing a nested symlink to vibe_ota
        // deletes taskDir and unlinks the symlink WITHOUT touching vibe_ota contents!
        File normalFile = new File(taskDir, "partial.bin");
        Files.write(normalFile.toPath(), new byte[] { 1, 2, 3 });
        assertTrue(KotoriFileAccessGuard.deleteRecursiveSymlinkSafe(filesDir, taskDir));
        assertFalse(taskDir.exists());
        assertTrue("Nested symlink target vibe_ota must survive recursive delete", otaMarker.exists());
    }

    @Test
    public void webViewLocalPathGuard_confinesFilesContentOtaBasePathAndNativeBridge()
        throws IOException {
        File filesDir = tmp.newFolder("wv_files");
        File downloadsDir = new File(filesDir, "downloads");
        assertTrue(downloadsDir.mkdirs());
        File vibeOtaDir = new File(filesDir, "vibe_ota");
        File activeOtaDir = new File(vibeOtaDir, "bundles/0.1.71");
        File otaAssetsDir = new File(activeOtaDir, "assets");
        assertTrue(otaAssetsDir.mkdirs());
        File otaIndex = new File(activeOtaDir, "index.html");
        Files.write(otaIndex.toPath(), "<html>ota</html>".getBytes(StandardCharsets.UTF_8));
        File otaState = new File(vibeOtaDir, "ota-state.json");
        Files.write(otaState.toPath(), "{\"schema\":1}".getBytes(StandardCharsets.UTF_8));

        File episodeFile = new File(downloadsDir, "ep1.mp4");
        Files.write(episodeFile.toPath(), new byte[] { 1, 2, 3 });
        File outsidePrefs = tmp.newFile("CapacitorStorage.xml");
        Path otaLink = downloadsDir.toPath().resolve("ota-link.json");
        Files.createSymbolicLink(otaLink, otaState.toPath());
        Path otaEscapeLink = otaAssetsDir.toPath().resolve("escape.json");
        Files.createSymbolicLink(otaEscapeLink, otaState.toPath());

        // Allowed requests.
        assertTrue(KotoriFileAccessGuard.isAllowedWebViewLocalPath("/", "/", filesDir, PKG, activeOtaDir));
        assertTrue(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/index.html", "/index.html", filesDir, PKG, activeOtaDir));
        assertTrue(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/app.js", "/assets/app.js", filesDir, PKG, activeOtaDir));
        assertTrue(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + episodeFile.getAbsolutePath(),
            "/_capacitor_file_" + episodeFile.getAbsolutePath(),
            filesDir, PKG, activeOtaDir
        ));
        assertTrue(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_content_/com.android.externalstorage.documents/document/primary%3Aa.mkv",
            "/_capacitor_content_/com.android.externalstorage.documents/document/primary:a.mkv",
            filesDir, PKG, activeOtaDir
        ));

        // Blocked /_capacitor_file_ escapes.
        assertFalse(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + otaState.getAbsolutePath(),
            "/_capacitor_file_" + otaState.getAbsolutePath(),
            filesDir, PKG, activeOtaDir
        ));
        assertFalse(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + outsidePrefs.getAbsolutePath(),
            "/_capacitor_file_" + outsidePrefs.getAbsolutePath(),
            filesDir, PKG, activeOtaDir
        ));
        assertFalse(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + otaLink.toString(),
            "/_capacitor_file_" + otaLink.toString(),
            filesDir, PKG, activeOtaDir
        ));
        assertFalse(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/%5fcapacitor_file_" + outsidePrefs.getAbsolutePath(),
            "/_capacitor_file_" + outsidePrefs.getAbsolutePath(),
            filesDir, PKG, activeOtaDir
        ));

        // Blocked /_capacitor_content_ targeting own dev.kotori.app.fileprovider.
        assertFalse(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_content_/dev.kotori.app.fileprovider/updates/kotori.apk",
            "/_capacitor_content_/dev.kotori.app.fileprovider/updates/kotori.apk",
            filesDir, PKG, activeOtaDir
        ));
        assertFalse(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_content_/0@dev.kotori.app.fileprovider/feedback/log.txt",
            "/_capacitor_content_/0@dev.kotori.app.fileprovider/feedback/log.txt",
            filesDir, PKG, activeOtaDir
        ));

        // Blocked OTA BASE_PATH traversal, symlink escape inside activeOtaDir, and native-bridge.js.
        assertFalse(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/%2e%2e/ota-state.json", "/../ota-state.json", filesDir, PKG, activeOtaDir));
        assertFalse(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/../../ota-state.json", "/assets/../../ota-state.json", filesDir, PKG, activeOtaDir));
        assertFalse(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/a%5cb.js", "/assets/a\\b.js", filesDir, PKG, activeOtaDir));
        assertFalse(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/escape.json", "/assets/escape.json", filesDir, PKG, activeOtaDir));
        assertFalse(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/native-bridge.js", "/native-bridge.js", filesDir, PKG, activeOtaDir));
        assertFalse(KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            "/x/Native-Bridge.JS", "/x/Native-Bridge.JS", filesDir, PKG, activeOtaDir));
    }
}
