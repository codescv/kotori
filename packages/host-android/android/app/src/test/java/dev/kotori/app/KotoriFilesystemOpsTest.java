package dev.kotori.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Pure-JVM tests for {@link KotoriFilesystemOps} covering every operation used by Kotori JS
 * ({@code getUri}, {@code stat}, {@code readFile}, {@code writeFile}, {@code appendFile},
 * {@code readdir} hiding {@code vibe_ota}, {@code mkdir}, symlink-safe {@code rmdir},
 * {@code deleteFile}, atomic overwrite {@code rename}, {@code copy}, and {@code downloadFile}
 * with HTTP(S)-only scheme enforcement, redirect validation, progress, and cancellation).
 */
public class KotoriFilesystemOpsTest {
    @Rule
    public final TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void crudOperationsAndReaddirHidesVibeOta() throws Exception {
        File filesDir = tmp.newFolder("files");
        File vibeOta = new File(filesDir, "vibe_ota");
        assertTrue(vibeOta.mkdirs());
        File otaState = new File(vibeOta, "ota-state.json");
        Files.write(otaState.toPath(), "{\"schema\":1}".getBytes(StandardCharsets.UTF_8));

        KotoriFilesystemOps ops = new KotoriFilesystemOps(filesDir);
        String rootUri = ops.getUri("", "DATA");
        assertEquals("file://" + filesDir.getCanonicalPath(), rootUri);

        // Write UTF-8 and Base64 (including data: URL prefix), read back, append, stat.
        String srtPath = filesDir.getCanonicalPath() + "/subtitles/ep 1/日本語 #1.srt";
        String sample = "1\n00:00:01,000 --> 00:00:02,000\nこんにちは\n";
        ops.writeFile(
            srtPath,
            null,
            KotoriFilesystemOps.encodeBase64(sample.getBytes(StandardCharsets.UTF_8)),
            null,
            true
        );
        assertEquals(sample, ops.readFile(srtPath, null, "utf8"));
        assertEquals(
            KotoriFilesystemOps.encodeBase64(sample.getBytes(StandardCharsets.UTF_8)),
            ops.readFile(srtPath, null, null)
        );
        ops.appendFile(srtPath, null, KotoriFilesystemOps.encodeBase64("!".getBytes(StandardCharsets.UTF_8)), null);
        assertEquals(sample + "!", ops.readFile(srtPath, null, "utf8"));

        KotoriFilesystemOps.FileEntry st = ops.stat(srtPath, null);
        assertEquals("file", st.type);
        assertEquals("日本語 #1.srt", st.name);
        assertEquals((sample + "!").getBytes(StandardCharsets.UTF_8).length, st.size);

        ops.writeFile("manga/p.png", "DATA", "data:image/png;base64,iVBORw0KGgo=", null, true);
        ops.mkdir("downloads/sub", "DATA", true);
        ops.mkdir("downloads/sub", "DATA", true); // idempotent

        // readdir on filesDir root MUST hide vibe_ota!
        List<KotoriFilesystemOps.FileEntry> rootEntries = ops.readdir("", "DATA");
        List<String> rootNames = new ArrayList<>();
        for (KotoriFilesystemOps.FileEntry e : rootEntries) {
            rootNames.add(e.name);
        }
        assertFalse("readdir must hide vibe_ota", rootNames.contains("vibe_ota"));
        assertTrue(rootNames.contains("downloads"));
        assertTrue(rootNames.contains("manga"));
        assertTrue(rootNames.contains("subtitles"));

        // rename atomically overwrites existing destination (matches native-download promotion).
        ops.writeFile("downloads/target.bin", "DATA", "old", "utf8", true);
        ops.writeFile("downloads/.kotori-dl-1.dlpart", "DATA", "new", "utf8", true);
        ops.rename("downloads/.kotori-dl-1.dlpart", "downloads/target.bin", "DATA", "DATA");
        assertEquals("new", ops.readFile("downloads/target.bin", "DATA", "utf8"));

        // copy and deleteFile.
        ops.copy("downloads/target.bin", "downloads/copy.bin", "DATA", "DATA");
        assertEquals("new", ops.readFile("downloads/copy.bin", "DATA", "utf8"));
        ops.deleteFile("downloads/copy.bin", "DATA");
        try {
            ops.stat("downloads/copy.bin", "DATA");
            fail("Expected stat to fail after deleteFile");
        } catch (KotoriFilesystemOps.FilesystemException expected) {
            assertEquals("OS-PLUG-FILE-0008", expected.code);
        }

        // Non-empty rmdir fails when recursive=false, succeeds when recursive=true without following symlinks.
        Path nestedOtaLink = new File(filesDir, "downloads/sub/ota-link").toPath();
        Files.createSymbolicLink(nestedOtaLink, vibeOta.toPath());
        try {
            ops.rmdir("downloads", "DATA", false);
            fail("Expected non-empty rmdir to fail");
        } catch (KotoriFilesystemOps.FilesystemException expected) {
            assertEquals("OS-PLUG-FILE-0011", expected.code);
        }
        ops.rmdir("downloads", "DATA", true);
        assertTrue("vibe_ota must survive symlink-safe rmdir", otaState.exists());
    }

    @Test
    public void destructiveOpsRejectFilesDirRootAndVibeOtaAndCache() throws Exception {
        File filesDir = tmp.newFolder("files_sec");
        File vibeOta = new File(filesDir, "vibe_ota");
        assertTrue(vibeOta.mkdirs());
        File otaState = new File(vibeOta, "ota-state.json");
        Files.write(otaState.toPath(), "{\"schema\":1}".getBytes(StandardCharsets.UTF_8));
        File keepRoot = new File(filesDir, "keep.txt");
        Files.write(keepRoot.toPath(), "ok".getBytes(StandardCharsets.UTF_8));

        KotoriFilesystemOps ops = new KotoriFilesystemOps(filesDir);

        expectSecurityFailure(() -> ops.rmdir("", "DATA", true));
        expectSecurityFailure(() -> ops.rmdir(filesDir.getAbsolutePath(), null, true));
        expectSecurityFailure(() -> ops.deleteFile("", "DATA"));
        expectSecurityFailure(() -> ops.deleteFile(filesDir.getAbsolutePath(), null));
        expectSecurityFailure(() -> ops.readFile("vibe_ota/ota-state.json", "DATA", "utf8"));
        expectSecurityFailure(() -> ops.writeFile("vibe_ota/evil.js", "DATA", "x", "utf8", true));
        expectSecurityFailure(() -> ops.deleteFile("vibe_ota/ota-state.json", "DATA"));
        expectSecurityFailure(() -> ops.rmdir("vibe_ota", "DATA", true));
        expectSecurityFailure(() -> ops.rename("keep.txt", "vibe_ota/ota-state.json", "DATA", "DATA"));
        expectSecurityFailure(() -> ops.readFile("updates/kotori.apk", "CACHE", null));
        expectSecurityFailure(() -> ops.writeFile("updates/kotori.apk", "CACHE", "x", "utf8", true));

        assertTrue(otaState.exists());
        assertTrue(keepRoot.exists());
    }

    @Test
    public void downloadFile_enforcesHttpSchemeRedirectsProgressAndCancellation() throws Exception {
        File filesDir = tmp.newFolder("files_dl");
        KotoriFilesystemOps ops = new KotoriFilesystemOps(filesDir);

        byte[] body = "hello-kotori-download".getBytes(StandardCharsets.UTF_8);
        ServerSocket server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        AtomicBoolean serverRunning = new AtomicBoolean(true);
        Thread acceptThread = new Thread(() -> {
            while (serverRunning.get()) {
                try (Socket client = server.accept()) {
                    BufferedReader reader = new BufferedReader(
                        new InputStreamReader(client.getInputStream(), StandardCharsets.US_ASCII)
                    );
                    String reqLine = reader.readLine();
                    if (reqLine == null) continue;
                    String line;
                    while ((line = reader.readLine()) != null && !line.isEmpty()) {
                        // drain request headers
                    }
                    OutputStream os = client.getOutputStream();
                    if (reqLine.startsWith("GET /ok.bin ")) {
                        String head = "HTTP/1.1 200 OK\r\n"
                            + "Content-Length: " + body.length + "\r\n"
                            + "Connection: close\r\n\r\n";
                        os.write(head.getBytes(StandardCharsets.US_ASCII));
                        os.write(body);
                    } else if (reqLine.startsWith("GET /bad-redirect ")) {
                        String head = "HTTP/1.1 302 Found\r\n"
                            + "Location: file:///etc/hosts\r\n"
                            + "Content-Length: 0\r\n"
                            + "Connection: close\r\n\r\n";
                        os.write(head.getBytes(StandardCharsets.US_ASCII));
                    } else {
                        String head = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        os.write(head.getBytes(StandardCharsets.US_ASCII));
                    }
                    os.flush();
                } catch (IOException ignored) {
                    if (!serverRunning.get()) break;
                }
            }
        });
        acceptThread.setDaemon(true);
        acceptThread.start();
        try {
            String base = "http://127.0.0.1:" + server.getLocalPort();

            // Valid HTTP download emits progress and writes confined file.
            List<Long> seenBytes = new ArrayList<>();
            KotoriFilesystemOps.DownloadResult res = ops.downloadFile(
                base + "/ok.bin",
                "downloads/.kotori-dl-1.dlpart",
                "DATA",
                true,
                Collections.singletonMap("X-Test", "1"),
                new AtomicBoolean(false),
                new AtomicReference<>(),
                (bytes, total) -> seenBytes.add(bytes)
            );
            assertTrue(new File(res.path).isFile());
            assertEquals("hello-kotori-download", ops.readFile("downloads/.kotori-dl-1.dlpart", "DATA", "utf8"));
            assertFalse(seenBytes.isEmpty());
            assertEquals(Long.valueOf(body.length), seenBytes.get(seenBytes.size() - 1));

            // Non-HTTP(S) schemes rejected.
            expectSecurityFailure(() -> ops.downloadFile(
                "file:///etc/hosts", "downloads/a.bin", "DATA", true, null, null, null, null));
            expectSecurityFailure(() -> ops.downloadFile(
                "content://dev.kotori.app.fileprovider/updates/a.apk",
                "downloads/a.bin", "DATA", true, null, null, null, null));

            // Redirect to file:// rejected.
            expectSecurityFailure(() -> ops.downloadFile(
                base + "/bad-redirect", "downloads/redir.bin", "DATA", true, null, null, null, null));
            assertFalse(new File(filesDir, "downloads/redir.bin").exists());

            // Pre-cancelled download rejects and leaves no file behind.
            AtomicBoolean cancelled = new AtomicBoolean(true);
            expectSecurityFailure(() -> ops.downloadFile(
                base + "/ok.bin", "downloads/cancelled.bin", "DATA", true, null, cancelled, null, null));
            assertFalse(new File(filesDir, "downloads/cancelled.bin").exists());

            // Download into vibe_ota or Directory.Cache rejected.
            expectSecurityFailure(() -> ops.downloadFile(
                base + "/ok.bin", "vibe_ota/injected.js", "DATA", true, null, null, null, null));
            expectSecurityFailure(() -> ops.downloadFile(
                base + "/ok.bin", "updates/kotori.apk", "CACHE", true, null, null, null, null));
        } finally {
            serverRunning.set(false);
            try {
                server.close();
            } catch (IOException ignored) {}
        }
    }

    private interface ThrowingRunnable {
        void run() throws Exception;
    }

    private static void expectSecurityFailure(ThrowingRunnable action) {
        try {
            action.run();
            fail("Expected FilesystemException");
        } catch (KotoriFilesystemOps.FilesystemException expected) {
            // pass
        } catch (Exception other) {
            fail("Unexpected exception type: " + other);
        }
    }
}
