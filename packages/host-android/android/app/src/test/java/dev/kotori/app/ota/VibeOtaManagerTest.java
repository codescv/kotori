package dev.kotori.app.ota;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import dev.kotori.app.KotoriOtaConfig;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

public class VibeOtaManagerTest {
    private File tempDir;
    private KeyPair keyPair;
    private String pubKeySpkiB64;

    @Before
    public void setUp() throws Exception {
        tempDir = Files.createTempDirectory("vibe-ota-test").toFile();
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
        kpg.initialize(new ECGenParameterSpec("secp256r1"));
        keyPair = kpg.generateKeyPair();
        pubKeySpkiB64 = Base64.getEncoder().encodeToString(keyPair.getPublic().getEncoded());
    }

    @After
    public void tearDown() {
        VibeOtaManager.deleteRecursively(tempDir);
    }

    @Test
    public void kotoriOtaConfigPublicKeyParsesAsEcP256Spki() throws Exception {
        PublicKey key = VibeOtaCrypto.parseSpkiPublicKey(KotoriOtaConfig.PUBLIC_KEY_SPKI_BASE64);
        assertEquals("EC", key.getAlgorithm());
        assertEquals("dev.kotori.app", KotoriOtaConfig.APP_ID);
        assertTrue(KotoriOtaConfig.NATIVE_BRIDGE_VERSION >= 1);
    }

    @Test
    public void strictBase64RejectsMalformedInputs() {
        assertEquals(0, VibeOtaCrypto.decodeBase64Strict("AAAA").length - 3);
        for (String bad : Arrays.asList("", "abc", "ab=c", "ab==", "!!!!", "AA===")) {
            try {
                VibeOtaCrypto.decodeBase64Strict(bad);
                fail("Expected IllegalArgumentException for Base64: " + bad);
            } catch (IllegalArgumentException expected) {
                // expected
            }
        }
    }

    @Test
    public void semverValidationAndComparison() {
        assertTrue(VibeOtaSemver.isValid("0.1.67"));
        assertTrue(VibeOtaSemver.isValid("1.2.3-rc.1"));
        assertFalse(VibeOtaSemver.isValid("../0.1.67"));
        assertFalse(VibeOtaSemver.isValid("0.1.67/evil"));
        assertFalse(VibeOtaSemver.isValid("0.1"));
        assertFalse(VibeOtaSemver.isValid(""));

        assertTrue(VibeOtaSemver.compare("0.1.68", "0.1.67") > 0);
        assertTrue(VibeOtaSemver.compare("0.1.68", "0.1.68-rc.1") > 0);
        assertTrue(VibeOtaSemver.compare("0.1.68-rc.1", "0.1.67") > 0);
        assertTrue(VibeOtaSemver.compare("0.1.68-rc.10", "0.1.68-rc.2") > 0);
        assertEquals(0, VibeOtaSemver.compare("v0.1.67", "0.1.67"));
    }

    @Test
    public void manifestRejectsTamperedSignatureWrongAppAndDisallowedHost() throws Exception {
        byte[] zip = makeZip(Collections.singletonMap("index.html", "<html>ok</html>"));
        String sha = VibeOtaCrypto.sha256Hex(zip);
        String goodUrl = "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.68.zip";
        VibeOtaConfig cfg = makeConfig("0.1.67", 1, "https://github.com/codescv/kotori/releases/download/ota-latest/ota-manifest.json", false);

        String validJson = signManifestJson("dev.kotori.app", "0.1.68", 1, goodUrl, sha, zip.length);
        VibeOtaManifest parsed = VibeOtaManifest.parseAndVerify(validJson, cfg);
        assertEquals("0.1.68", parsed.webVersion);

        // Tamper with webVersion after signing.
        String tampered = validJson.replace("\"0.1.68\"", "\"0.1.99\"");
        try {
            VibeOtaManifest.parseAndVerify(tampered, cfg);
            fail("Expected SecurityException for tampered manifest");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("signature"));
        }

        // Wrong appId signed with same key must be rejected.
        String wrongApp = signManifestJson("dev.other.app", "0.1.68", 1, goodUrl, sha, zip.length);
        try {
            VibeOtaManifest.parseAndVerify(wrongApp, cfg);
            fail("Expected SecurityException for wrong appId");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("appId"));
        }

        // Disallowed host must be rejected.
        String evilHost = signManifestJson("dev.kotori.app", "0.1.68", 1, "https://evil.example.com/bundle.zip", sha, zip.length);
        try {
            VibeOtaManifest.parseAndVerify(evilHost, cfg);
            fail("Expected SecurityException for disallowed host");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("host"));
        }

        // Plain HTTP in production mode must be rejected.
        String plainHttp = signManifestJson("dev.kotori.app", "0.1.68", 1, "http://github.com/bundle.zip", sha, zip.length);
        try {
            VibeOtaManifest.parseAndVerify(plainHttp, cfg);
            fail("Expected SecurityException for plain HTTP");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("non-HTTPS"));
        }
    }

    @Test
    public void verifiesRealNodeReleaseOtaManifestAndZip() throws Exception {
        // Ephemeral test-only keypair + manifest + pure-JS ZIP produced by scripts/release-ota.mjs.
        String nodePubKey =
            "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEV2SLoUCh1alCLws5FXJgiDez1mvEbUX5kYMEzs0qdbixk5/Te2t3c9OzCmsgLtP6cFi2u9z6nP+AGMFb3XNMLw==";
        String nodeZipB64 =
            "UEsDBBQAAAgAAAAAIQCrJMCyGwAAABsAAAANAAAAYXNzZXRzL2FwcC5qc2NvbnNvbGUubG9nKCJrb3Rvcmktb3RhIik7ClBLAwQUAAAICAAAACEAfrwfWSkAAAArAAAACgAAAGluZGV4Lmh0bWyzUUzJTy6pLEhVyCjJzbGzKcksyUm1884vyS/KVDDQM9Qzs7DRhwgCAFBLAQIUAxQAAAgAAAAAIQCrJMCyGwAAABsAAAANAAAAAAAAAAAAAACkgQAAAABhc3NldHMvYXBwLmpzUEsBAhQDFAAACAgAAAAhAH68H1kpAAAAKwAAAAoAAAAAAAAAAAAAAKSBRgAAAGluZGV4Lmh0bWxQSwUGAAAAAAIAAgBzAAAAlwAAAAAA";
        String nodeManifestJson =
            "{\"schema\":1,\"appId\":\"dev.kotori.app\",\"webVersion\":\"0.1.68\",\"minNativeBridgeVersion\":1,"
                + "\"bundleUrl\":\"https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.68.zip\","
                + "\"sha256\":\"783f288f74187850d5e3ca6c7b2e4166b6b9601aaa62151ff112f58ed42b7160\","
                + "\"sizeBytes\":288,\"publishedAt\":\"2026-12-25T00:00:00Z\","
                + "\"signature\":\"MEUCIQDHYhfgkGwe1dJTxjBCs0j+fZy0uptB+tpCnivvzCUapwIgGBzAbW5oynr8SmITB6tuS1kEMrhquZ4hOgKFO2pJt8o=\"}";

        VibeOtaConfig nodeCfg = new VibeOtaConfig(
            KotoriOtaConfig.APP_ID,
            "0.1.67",
            KotoriOtaConfig.NATIVE_BRIDGE_VERSION,
            KotoriOtaConfig.MANIFEST_URL,
            nodePubKey,
            KotoriOtaConfig.ALLOWED_BUNDLE_HOSTS,
            new File(tempDir, "node-cross-verify")
        );

        VibeOtaManifest manifest = VibeOtaManifest.parseAndVerify(nodeManifestJson, nodeCfg);
        assertEquals("0.1.68", manifest.webVersion);
        assertEquals(288L, manifest.sizeBytes);

        byte[] zipBytes = VibeOtaCrypto.decodeBase64Strict(nodeZipB64);
        assertEquals(manifest.sizeBytes, zipBytes.length);
        assertEquals(manifest.sha256, VibeOtaCrypto.sha256Hex(zipBytes));

        File zipFile = writeTempFile("node-release.zip", zipBytes);
        File extractDir = new File(tempDir, "node-extracted");
        VibeOtaZip.extractSafe(zipFile, extractDir, nodeCfg);
        assertEquals(
            "<!doctype html><title>Kotori 0.1.68</title>",
            new String(Files.readAllBytes(new File(extractDir, "index.html").toPath()), StandardCharsets.UTF_8)
        );
        assertEquals(
            "console.log(\"kotori-ota\");\n",
            new String(Files.readAllBytes(new File(extractDir, "assets/app.js").toPath()), StandardCharsets.UTF_8)
        );

        // Optional live verification against a dry-run output directory generated by `release-ota.mjs`.
        String liveDirPath = System.getProperty("kotori.ota.verifyDir");
        if (liveDirPath == null || liveDirPath.trim().isEmpty()) {
            liveDirPath = System.getenv("KOTORI_OTA_VERIFY_DIR");
        }
        if (liveDirPath != null && !liveDirPath.trim().isEmpty()) {
            File liveDir = new File(liveDirPath);
            File liveManifestFile = new File(liveDir, "ota-manifest.json");
            assertTrue("Missing live manifest: " + liveManifestFile, liveManifestFile.isFile());
            String liveJson = readUtf8(liveManifestFile);
            VibeOtaConfig prodCfg = new VibeOtaConfig(
                KotoriOtaConfig.APP_ID,
                "0.0.1",
                KotoriOtaConfig.NATIVE_BRIDGE_VERSION,
                KotoriOtaConfig.MANIFEST_URL,
                KotoriOtaConfig.PUBLIC_KEY_SPKI_BASE64,
                KotoriOtaConfig.ALLOWED_BUNDLE_HOSTS,
                new File(tempDir, "live-verify")
            );
            VibeOtaManifest liveManifest = VibeOtaManifest.parseAndVerify(liveJson, prodCfg);
            File liveZip = new File(liveDir, "kotori-web-" + liveManifest.webVersion + ".zip");
            assertTrue("Missing live zip: " + liveZip, liveZip.isFile());
            assertEquals(liveManifest.sizeBytes, liveZip.length());
            assertEquals(liveManifest.sha256, VibeOtaCrypto.sha256Hex(liveZip));
            File liveOut = new File(tempDir, "live-extracted");
            VibeOtaZip.extractSafe(liveZip, liveOut, prodCfg);
            assertTrue(new File(liveOut, "index.html").isFile());
        }
    }

    @Test
    public void zipExtractorRejectsTraversalNativeBridgeMissingIndexAndZipBomb() throws Exception {
        VibeOtaConfig cfg = makeConfig("0.1.67", 1, "https://github.com/test/ota-manifest.json", false);

        // 1. Zip Slip ../
        File slipZip = writeTempFile("slip.zip", makeZip(Collections.singletonMap("../escape.txt", "pwn")));
        try {
            VibeOtaZip.extractSafe(slipZip, new File(tempDir, "out-slip"), cfg);
            fail("Expected SecurityException for Zip Slip");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("traversal"));
        }

        // 2. Unix symlink entry (S_IFLNK = 0120000)
        File symlinkZip = writeTempFile("symlink.zip", makeUnixSymlinkZip("index.html", "/etc/passwd"));
        try {
            VibeOtaZip.extractSafe(symlinkZip, new File(tempDir, "out-symlink"), cfg);
            fail("Expected SecurityException for Unix symlink");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().toLowerCase().contains("symlink"));
        }

        // 3. Encrypted ZIP entry (GP bit 0)
        File encryptedZip = writeTempFile("encrypted.zip", makeEncryptedEntryZip("index.html", "<html>secret</html>"));
        try {
            VibeOtaZip.extractSafe(encryptedZip, new File(tempDir, "out-encrypted"), cfg);
            fail("Expected SecurityException for encrypted ZIP entry");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().toLowerCase().contains("encrypted"));
        }

        // 4. native-bridge.js forbidden (both root and nested)
        Map<String, String> withBridge = new LinkedHashMap<>();
        withBridge.put("index.html", "<html>hi</html>");
        withBridge.put("native-bridge.js", "evil()");
        File bridgeZip = writeTempFile("bridge.zip", makeZip(withBridge));
        try {
            VibeOtaZip.extractSafe(bridgeZip, new File(tempDir, "out-bridge"), cfg);
            fail("Expected SecurityException for native-bridge.js");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("native-bridge.js"));
        }

        Map<String, String> withNestedBridge = new LinkedHashMap<>();
        withNestedBridge.put("index.html", "<html>hi</html>");
        withNestedBridge.put("assets/native-bridge.js", "evil()");
        File nestedBridgeZip = writeTempFile("nested-bridge.zip", makeZip(withNestedBridge));
        try {
            VibeOtaZip.extractSafe(nestedBridgeZip, new File(tempDir, "out-nested-bridge"), cfg);
            fail("Expected SecurityException for nested assets/native-bridge.js");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("native-bridge.js"));
        }

        // 5. Missing index.html
        File noIndexZip = writeTempFile("noindex.zip", makeZip(Collections.singletonMap("assets/app.js", "console.log(1)")));
        try {
            VibeOtaZip.extractSafe(noIndexZip, new File(tempDir, "out-noindex"), cfg);
            fail("Expected IOException for missing index.html");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().contains("index.html"));
        }

        // 4. Uncompressed byte cap
        VibeOtaConfig tinyCfg = new VibeOtaConfig(
            "dev.kotori.app",
            "0.1.67",
            1,
            "https://github.com/test/ota-manifest.json",
            pubKeySpkiB64,
            Arrays.asList("github.com"),
            new File(tempDir, "tiny-ota"),
            1024L * 1024L,
            64L,
            64L,
            10,
            10_000L,
            false
        );
        String bigBody = new String(new char[200]).replace('\0', 'a');
        File bombZip = writeTempFile("bomb.zip", makeZip(Collections.singletonMap("index.html", bigBody)));
        try {
            VibeOtaZip.extractSafe(bombZip, new File(tempDir, "out-bomb"), tinyCfg);
            fail("Expected SecurityException for size cap");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("cap"));
        }
    }

    @Test
    public void fullSilentNextLaunchLifecycleOverLoopbackHttp() throws Exception {
        Map<String, String> v68Files = new LinkedHashMap<>();
        v68Files.put("index.html", "<!doctype html><title>v0.1.68</title>");
        v68Files.put("assets/index-abc.js", "/* clang-format off */\nconsole.log('0.1.68');");
        byte[] v68Zip = makeZip(v68Files);
        String v68Sha = VibeOtaCrypto.sha256Hex(v68Zip);

        Map<String, byte[]> routes = new LinkedHashMap<>();
        ServerSocket server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        int port = server.getLocalPort();
        String baseUrl = "http://127.0.0.1:" + port;
        String manifestJson = signManifestJson(
            "dev.kotori.app", "0.1.68", 1, baseUrl + "/kotori-web-0.1.68.zip", v68Sha, v68Zip.length
        );
        routes.put("/ota-manifest.json", manifestJson.getBytes(StandardCharsets.UTF_8));
        routes.put("/kotori-web-0.1.68.zip", v68Zip);

        Thread serverThread = new Thread(() -> {
            while (!server.isClosed()) {
                try (Socket sock = server.accept()) {
                    BufferedReader br = new BufferedReader(
                        new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8)
                    );
                    String reqLine = br.readLine();
                    if (reqLine == null) continue;
                    String line;
                    while ((line = br.readLine()) != null && !line.isEmpty()) {
                        // drain request headers
                    }
                    String[] parts = reqLine.split(" ");
                    String reqPath = parts.length >= 2 ? parts[1] : "/";
                    byte[] body = routes.get(reqPath);
                    OutputStream out = sock.getOutputStream();
                    if (body == null) {
                        out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .getBytes(StandardCharsets.US_ASCII));
                    } else {
                        String hdr = "HTTP/1.1 200 OK\r\nContent-Length: " + body.length
                            + "\r\nConnection: close\r\n\r\n";
                        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
                        out.write(body);
                    }
                    out.flush();
                } catch (IOException ignored) {
                    if (server.isClosed()) break;
                }
            }
        });
        serverThread.setDaemon(true);
        serverThread.start();

        try {
            VibeOtaConfig cfg = makeConfig("0.1.67", 1, baseUrl + "/ota-manifest.json", true);
            VibeOtaManager launch1 = new VibeOtaManager(cfg, new VibeOtaHttp.UrlConnectionClient(), null);

            // Launch 1: boots bundled 0.1.67, syncs silently, stages 0.1.68 for next launch.
            VibeOtaManager.LaunchDecision d1 = launch1.prepareLaunch();
            assertFalse(d1.isOtaActive());
            assertEquals("0.1.67", d1.activeVersion);
            assertFalse(d1.needsConfirmation);

            VibeOtaManager.SyncResult sync1 = launch1.sync();
            assertEquals("staged", sync1.status);
            assertEquals("0.1.67", sync1.activeVersion); // still running 0.1.67 silently!
            assertEquals("0.1.68", sync1.pendingVersion);

            // Repeat sync sees already_staged without re-downloading.
            VibeOtaManager.SyncResult sync2 = launch1.sync();
            assertEquals("already_staged", sync2.status);

            // Launch 2: promotes 0.1.68 silently and requires confirmation.
            VibeOtaManager launch2 = new VibeOtaManager(cfg, new VibeOtaHttp.UrlConnectionClient(), null);
            VibeOtaManager.LaunchDecision d2 = launch2.prepareLaunch();
            assertTrue(d2.isOtaActive());
            assertEquals("0.1.68", d2.activeVersion);
            assertTrue(d2.needsConfirmation);
            assertTrue(new File(d2.otaDirectory, "index.html").isFile());
            assertTrue(new File(d2.otaDirectory, "assets/index-abc.js").isFile());

            VibeOtaManager.Status readyStatus = launch2.notifyAppReady();
            assertEquals("0.1.68", readyStatus.activeVersion);
            assertTrue(readyStatus.isOtaActive);
            assertNull(readyStatus.pendingVersion);

            // Launch 3: confirmed OTA boots with needsConfirmation == false.
            VibeOtaManager launch3 = new VibeOtaManager(cfg, new VibeOtaHttp.UrlConnectionClient(), null);
            VibeOtaManager.LaunchDecision d3 = launch3.prepareLaunch();
            assertTrue(d3.isOtaActive());
            assertEquals("0.1.68", d3.activeVersion);
            assertFalse(d3.needsConfirmation);

            // Launch 4: user upgrades native APK to 0.1.69 -> older OTA 0.1.68 is automatically superseded!
            VibeOtaConfig upgradedCfg = makeConfig("0.1.69", 2, baseUrl + "/ota-manifest.json", true);
            VibeOtaManager launch4 = new VibeOtaManager(upgradedCfg, new VibeOtaHttp.UrlConnectionClient(), null);
            VibeOtaManager.LaunchDecision d4 = launch4.prepareLaunch();
            assertFalse(d4.isOtaActive());
            assertEquals("0.1.69", d4.activeVersion);
            assertFalse(new File(cfg.otaRootDir, "bundles/0.1.68").exists());
        } finally {
            server.close();
        }
    }

    @Test
    public void watchdogRollbackAndCrashLoopRollbackBlockBadVersion() throws Exception {
        byte[] v68Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.68-good</html>"));
        byte[] v69Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.69-broken</html>"));
        String v68Sha = VibeOtaCrypto.sha256Hex(v68Zip);
        String v69Sha = VibeOtaCrypto.sha256Hex(v69Zip);

        final String[] currentManifest = new String[1];
        final byte[][] currentZip = new byte[1][];

        VibeOtaHttp mockHttp = new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return currentManifest[0];
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes)
                throws IOException {
                try (FileOutputStream out = new FileOutputStream(targetFile)) {
                    out.write(currentZip[0]);
                }
                return currentZip[0].length;
            }
        };

        VibeOtaConfig cfg = makeConfig("0.1.67", 1, "https://github.com/codescv/kotori/releases/download/ota-latest/ota-manifest.json", false);

        // Stage & confirm 0.1.68 first.
        currentManifest[0] = signManifestJson("dev.kotori.app", "0.1.68", 1, "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.68.zip", v68Sha, v68Zip.length);
        currentZip[0] = v68Zip;
        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.1.68", m2.prepareLaunch().activeVersion);
        m2.notifyAppReady();

        // Stage broken 0.1.69.
        currentManifest[0] = signManifestJson("dev.kotori.app", "0.1.69", 1, "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.69.zip", v69Sha, v69Zip.length);
        currentZip[0] = v69Zip;
        assertEquals("staged", m2.sync().status);

        // Launch 0.1.69, do NOT call notifyAppReady -> watchdog triggers rollback to 0.1.68!
        VibeOtaManager m3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision d3 = m3.prepareLaunch();
        assertEquals("0.1.69", d3.activeVersion);
        assertTrue(d3.needsConfirmation);

        VibeOtaManager.RollbackResult rb = m3.rollbackUnconfirmedLaunch("watchdog-timeout");
        assertTrue(rb.rolledBack);
        assertEquals("0.1.69", rb.failedVersion);
        assertEquals("0.1.68", rb.targetVersion);
        assertNotNull(rb.targetDirectory);
        assertTrue(rb.needsConfirmation);
        assertFalse(new File(cfg.otaRootDir, "bundles/0.1.69").exists());
        // Confirm fallback 0.1.68 booted cleanly before continuing.
        m3.notifyAppReady();

        // Subsequent sync must refuse blocked 0.1.69.
        assertEquals("blocked_version", m3.sync().status);

        // Now test crash-loop rollback on 2 consecutive unconfirmed launches (without watchdog firing).
        byte[] v70Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.70-crash</html>"));
        currentManifest[0] = signManifestJson("dev.kotori.app", "0.1.70", 1, "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.70.zip", VibeOtaCrypto.sha256Hex(v70Zip), v70Zip.length);
        currentZip[0] = v70Zip;
        assertEquals("staged", m3.sync().status);

        // Boot #1 of 0.1.70 crashes before notifyAppReady.
        VibeOtaManager crash1 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.1.70", crash1.prepareLaunch().activeVersion);
        // Boot #2 of 0.1.70 still tries once more (attempts -> 2) and crashes before notifyAppReady.
        VibeOtaManager crash2 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.1.70", crash2.prepareLaunch().activeVersion);
        // Boot #3 detects attempts >= 2 and rolls back to 0.1.68 (guarded with needsConfirmation=true).
        VibeOtaManager crash3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision recovered = crash3.prepareLaunch();
        assertEquals("0.1.70", recovered.rolledBackFromVersion);
        assertEquals("0.1.68", recovered.activeVersion);
        assertTrue(recovered.needsConfirmation);
        assertEquals("blocked_version", crash3.sync().status);

        // If fallback 0.1.68 ALSO fails watchdog, it falls all the way back to immutable bundled 0.1.67.
        VibeOtaManager.RollbackResult toBundled = crash3.rollbackUnconfirmedLaunch("fallback-timeout");
        assertTrue(toBundled.rolledBack);
        assertEquals("0.1.68", toBundled.failedVersion);
        assertEquals("0.1.67", toBundled.targetVersion);
        assertNull(toBundled.targetDirectory);
        assertFalse(toBundled.needsConfirmation);
    }

    @Test
    public void preventsStagedDowngradeDeepJsonCrashAndUnsafeUrlFeatures() throws Exception {
        // 1. Deeply nested JSON must throw IllegalArgumentException (not StackOverflowError).
        StringBuilder deep = new StringBuilder();
        for (int i = 0; i < 200; i++) deep.append("{\"a\":");
        deep.append("1");
        for (int i = 0; i < 200; i++) deep.append("}");
        try {
            VibeOtaJson.parseObject(deep.toString());
            fail("Expected IllegalArgumentException for deeply nested JSON");
        } catch (IllegalArgumentException expected) {
            assertTrue(expected.getMessage().contains("nesting"));
        }

        // 2. Empty allowedBundleHosts fails closed; userinfo & non-443 port rejected.
        VibeOtaConfig emptyHosts = new VibeOtaConfig(
            "dev.kotori.app", "0.1.67", 1,
            "https://github.com/test/ota-manifest.json", pubKeySpkiB64,
            Collections.emptyList(), new File(tempDir, "empty-hosts")
        );
        try {
            VibeOtaManifest.validateUrl("https://github.com/bundle.zip", emptyHosts);
            fail("Expected fail-closed rejection on empty allowedBundleHosts");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("host"));
        }

        VibeOtaConfig cfg = makeConfig("0.1.67", 1, "https://github.com/codescv/kotori/releases/download/ota-latest/ota-manifest.json", false);
        for (String badUrl : Arrays.asList(
            "https://user:pass@github.com/bundle.zip",
            "https://github.com:8443/bundle.zip",
            " https://github.com/bundle.zip"
        )) {
            try {
                VibeOtaManifest.validateUrl(badUrl, cfg);
                fail("Expected SecurityException for " + badUrl);
            } catch (SecurityException expected) {
                // expected
            }
        }

        // 3. Staged 0.1.69 cannot be downgraded to validly signed 0.1.68.
        byte[] v69 = makeZip(Collections.singletonMap("index.html", "<html>0.1.69</html>"));
        byte[] v68 = makeZip(Collections.singletonMap("index.html", "<html>0.1.68</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return manifestHolder[0];
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes)
                throws IOException {
                try (FileOutputStream out = new FileOutputStream(targetFile)) {
                    out.write(zipHolder[0]);
                }
                return zipHolder[0].length;
            }
        };

        VibeOtaManager mgr = new VibeOtaManager(cfg, mockHttp, null);
        mgr.prepareLaunch();
        manifestHolder[0] = signManifestJson("dev.kotori.app", "0.1.69", 1, "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.69.zip", VibeOtaCrypto.sha256Hex(v69), v69.length);
        zipHolder[0] = v69;
        assertEquals("staged", mgr.sync().status);
        assertEquals("0.1.69", mgr.getStatus().pendingVersion);

        manifestHolder[0] = signManifestJson("dev.kotori.app", "0.1.68", 1, "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.68.zip", VibeOtaCrypto.sha256Hex(v68), v68.length);
        zipHolder[0] = v68;
        assertEquals("up_to_date", mgr.sync().status);
        assertEquals("0.1.69", mgr.getStatus().pendingVersion);
    }

    @Test
    public void minNativeBridgeVersionBlocksIncompatibleOta() throws Exception {
        byte[] zip = makeZip(Collections.singletonMap("index.html", "<html>v2</html>"));
        String manifest = signManifestJson(
            "dev.kotori.app",
            "0.2.0",
            2,
            "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.2.0.zip",
            VibeOtaCrypto.sha256Hex(zip),
            zip.length
        );
        VibeOtaHttp mockHttp = new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return manifest;
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes) {
                throw new AssertionError("Should not download incompatible bridge bundle");
            }
        };
        VibeOtaConfig cfg = makeConfig("0.1.67", 1, "https://github.com/codescv/kotori/releases/download/ota-latest/ota-manifest.json", false);
        VibeOtaManager mgr = new VibeOtaManager(cfg, mockHttp, null);
        mgr.prepareLaunch();
        VibeOtaManager.SyncResult res = mgr.sync();
        assertEquals("incompatible_bridge", res.status);
        assertEquals(Integer.valueOf(2), res.minNativeBridgeVersion);
        assertNull(res.pendingVersion);
    }

    @Test
    public void currentLaunchDecisionDoesNotBumpCountersOrPromotePending() throws Exception {
        byte[] v68Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.68</html>"));
        byte[] v69Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.69</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig(
            "0.1.67",
            1,
            "https://github.com/codescv/kotori/releases/download/ota-latest/ota-manifest.json",
            false
        );

        // Stage 0.1.68 on initial bundled launch.
        manifestHolder[0] = signManifestJson(
            "dev.kotori.app",
            "0.1.68",
            1,
            "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.68.zip",
            VibeOtaCrypto.sha256Hex(v68Zip),
            v68Zip.length
        );
        zipHolder[0] = v68Zip;
        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        // Cold launch promotes 0.1.68 as unconfirmed (bootAttempts == 1).
        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision initial = m2.prepareLaunch();
        assertTrue(initial.isOtaActive());
        assertEquals("0.1.68", initial.activeVersion);
        assertTrue(initial.needsConfirmation);

        // Stage newer 0.1.69 while 0.1.68 is running unconfirmed.
        manifestHolder[0] = signManifestJson(
            "dev.kotori.app",
            "0.1.69",
            1,
            "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.69.zip",
            VibeOtaCrypto.sha256Hex(v69Zip),
            v69Zip.length
        );
        zipHolder[0] = v69Zip;
        assertEquals("staged", m2.sync().status);

        // Repeated same-process currentLaunchDecision() calls (e.g. Activity recreations) must keep
        // returning 0.1.68 without incrementing unconfirmedBootAttempts or promoting 0.1.69.
        for (int i = 0; i < 3; i++) {
            VibeOtaManager.LaunchDecision live = m2.currentLaunchDecision();
            assertTrue(live.isOtaActive());
            assertEquals("0.1.67", live.bundledVersion);
            assertEquals("0.1.68", live.activeVersion);
            assertEquals(initial.otaDirectory, live.otaDirectory);
            assertTrue(live.needsConfirmation);
            assertNull(live.rolledBackFromVersion);
        }
        assertEquals("0.1.69", m2.getStatus().pendingVersion);
        VibeOtaState persisted = VibeOtaState.load(new File(cfg.otaRootDir, "ota-state.json"));
        assertEquals(1, persisted.unconfirmedBootAttempts);
        assertEquals("0.1.69", persisted.pendingVersion);

        // Next cold launch sees attempt 2 (still boots 0.1.68, proving counters were not bumped).
        VibeOtaManager m3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision nextCold = m3.prepareLaunch();
        assertEquals("0.1.68", nextCold.activeVersion);
        assertTrue(nextCold.needsConfirmation);
        assertNull(nextCold.rolledBackFromVersion);
    }

    @Test
    public void currentLaunchDecisionAfterRollbackToBundledNeverReturnsDeletedDir() throws Exception {
        byte[] v68Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.68-bad</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig(
            "0.1.67",
            1,
            "https://github.com/codescv/kotori/releases/download/ota-latest/ota-manifest.json",
            false
        );

        manifestHolder[0] = signManifestJson(
            "dev.kotori.app",
            "0.1.68",
            1,
            "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.68.zip",
            VibeOtaCrypto.sha256Hex(v68Zip),
            v68Zip.length
        );
        zipHolder[0] = v68Zip;

        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision launched = m2.prepareLaunch();
        assertEquals("0.1.68", launched.activeVersion);
        assertNotNull(launched.otaDirectory);
        assertTrue(launched.otaDirectory.isDirectory());
        assertTrue(launched.needsConfirmation);

        // Watchdog rolls back to bundled and GC deletes bundles/0.1.68.
        VibeOtaManager.RollbackResult rb = m2.rollbackUnconfirmedLaunch("watchdog-timeout");
        assertTrue(rb.rolledBack);
        assertEquals("0.1.68", rb.failedVersion);
        assertEquals("0.1.67", rb.targetVersion);
        assertNull(rb.targetDirectory);
        assertFalse(rb.needsConfirmation);
        assertFalse(launched.otaDirectory.exists());

        // Same-process Activity recreate must receive bundled assets, never deleted bundles/0.1.68.
        VibeOtaManager.LaunchDecision afterRollback = m2.currentLaunchDecision();
        assertNull(afterRollback.otaDirectory);
        assertFalse(afterRollback.isOtaActive());
        assertEquals("0.1.67", afterRollback.bundledVersion);
        assertEquals("0.1.67", afterRollback.activeVersion);
        assertFalse(afterRollback.needsConfirmation);
        assertEquals("0.1.68", afterRollback.rolledBackFromVersion);
    }

    @Test
    public void currentLaunchDecisionTracksFallbackOtaConfirmationAndResetToBundled() throws Exception {
        byte[] v68Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.68-good</html>"));
        byte[] v69Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.69-bad</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig(
            "0.1.67",
            1,
            "https://github.com/codescv/kotori/releases/download/ota-latest/ota-manifest.json",
            false
        );

        // Stage and confirm 0.1.68 first.
        manifestHolder[0] = signManifestJson(
            "dev.kotori.app",
            "0.1.68",
            1,
            "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.68.zip",
            VibeOtaCrypto.sha256Hex(v68Zip),
            v68Zip.length
        );
        zipHolder[0] = v68Zip;
        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.1.68", m2.prepareLaunch().activeVersion);
        m2.notifyAppReady();

        // Stage broken 0.1.69 and launch it unconfirmed.
        manifestHolder[0] = signManifestJson(
            "dev.kotori.app",
            "0.1.69",
            1,
            "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.69.zip",
            VibeOtaCrypto.sha256Hex(v69Zip),
            v69Zip.length
        );
        zipHolder[0] = v69Zip;
        assertEquals("staged", m2.sync().status);

        VibeOtaManager m3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision badLaunch = m3.prepareLaunch();
        assertEquals("0.1.69", badLaunch.activeVersion);
        assertTrue(badLaunch.needsConfirmation);

        // Rollback from bad 0.1.69 to previous OTA 0.1.68 (unconfirmed).
        VibeOtaManager.RollbackResult rb = m3.rollbackUnconfirmedLaunch("watchdog-timeout");
        assertTrue(rb.rolledBack);
        assertEquals("0.1.68", rb.targetVersion);
        assertTrue(rb.needsConfirmation);
        assertFalse(badLaunch.otaDirectory.exists());

        File dir68 = new File(cfg.otaRootDir, "bundles/0.1.68");
        VibeOtaManager.LaunchDecision onFallback = m3.currentLaunchDecision();
        assertTrue(onFallback.isOtaActive());
        assertEquals("0.1.68", onFallback.activeVersion);
        assertEquals(dir68, onFallback.otaDirectory);
        assertTrue(onFallback.otaDirectory.isDirectory());
        assertTrue(onFallback.needsConfirmation);
        assertEquals("0.1.69", onFallback.rolledBackFromVersion);

        // After notifyAppReady(), needsConfirmation flips to false so recreate will not re-arm watchdog.
        m3.notifyAppReady();
        VibeOtaManager.LaunchDecision confirmed = m3.currentLaunchDecision();
        assertTrue(confirmed.isOtaActive());
        assertEquals("0.1.68", confirmed.activeVersion);
        assertEquals(dir68, confirmed.otaDirectory);
        assertFalse(confirmed.needsConfirmation);

        // resetToBundled() keeps runningOtaDir on disk for this session while next launch uses bundled.
        m3.resetToBundled();
        assertTrue(dir68.isDirectory());
        VibeOtaManager.LaunchDecision afterReset = m3.currentLaunchDecision();
        assertTrue(afterReset.isOtaActive());
        assertEquals("0.1.68", afterReset.activeVersion);
        assertEquals(dir68, afterReset.otaDirectory);
        assertFalse(afterReset.needsConfirmation);

        VibeOtaManager m4 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision nextLaunch = m4.prepareLaunch();
        assertFalse(nextLaunch.isOtaActive());
        assertEquals("0.1.67", nextLaunch.activeVersion);
        assertNull(nextLaunch.otaDirectory);
    }

    @Test
    public void currentLaunchDecisionFallsBackToBundledWhenRunningDirMissingOnDisk() throws Exception {
        byte[] v68Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.68</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig(
            "0.1.67",
            1,
            "https://github.com/codescv/kotori/releases/download/ota-latest/ota-manifest.json",
            false
        );

        manifestHolder[0] = signManifestJson(
            "dev.kotori.app",
            "0.1.68",
            1,
            "https://github.com/codescv/kotori/releases/download/ota-latest/kotori-web-0.1.68.zip",
            VibeOtaCrypto.sha256Hex(v68Zip),
            v68Zip.length
        );
        zipHolder[0] = v68Zip;

        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision launched = m2.prepareLaunch();
        assertEquals("0.1.68", launched.activeVersion);
        assertNotNull(launched.otaDirectory);
        assertTrue(launched.otaDirectory.isDirectory());

        // Simulate external deletion of the running OTA bundle directory.
        VibeOtaManager.deleteRecursively(launched.otaDirectory);
        assertFalse(launched.otaDirectory.exists());

        VibeOtaManager.LaunchDecision fallback = m2.currentLaunchDecision();
        assertNull(fallback.otaDirectory);
        assertFalse(fallback.isOtaActive());
        assertEquals("0.1.67", fallback.bundledVersion);
        assertEquals("0.1.67", fallback.activeVersion);
        assertFalse(fallback.needsConfirmation);
        assertFalse(m2.getStatus().isOtaActive);
        assertEquals("0.1.67", m2.getStatus().activeVersion);
    }

    private static VibeOtaHttp makeMockHttp(String[] manifestHolder, byte[][] zipHolder) {
        return new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return manifestHolder[0];
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes)
                throws IOException {
                try (FileOutputStream out = new FileOutputStream(targetFile)) {
                    out.write(zipHolder[0]);
                }
                return zipHolder[0].length;
            }
        };
    }

    private VibeOtaConfig makeConfig(String bundledVersion, int bridgeVersion, String manifestUrl, boolean loopback) {
        return new VibeOtaConfig(
            "dev.kotori.app",
            bundledVersion,
            bridgeVersion,
            manifestUrl,
            pubKeySpkiB64,
            Arrays.asList("github.com", "objects.githubusercontent.com"),
            new File(tempDir, "ota"),
            VibeOtaConfig.DEFAULT_MAX_BUNDLE_BYTES,
            VibeOtaConfig.DEFAULT_MAX_UNCOMPRESSED_BYTES,
            VibeOtaConfig.DEFAULT_MAX_ENTRY_BYTES,
            VibeOtaConfig.DEFAULT_MAX_ENTRY_COUNT,
            VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS,
            loopback
        );
    }

    private String signManifestJson(
        String appId,
        String webVersion,
        int minBridge,
        String bundleUrl,
        String sha256,
        long sizeBytes
    ) throws Exception {
        String publishedAt = "2026-12-25T00:00:00Z";
        byte[] payload = VibeOtaCrypto.canonicalSigningPayload(
            appId, webVersion, minBridge, bundleUrl, sha256, sizeBytes, publishedAt
        );
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(keyPair.getPrivate());
        signer.update(payload);
        String sigB64 = Base64.getEncoder().encodeToString(signer.sign());

        Map<String, Object> obj = new LinkedHashMap<>();
        obj.put("schema", 1);
        obj.put("appId", appId);
        obj.put("webVersion", webVersion);
        obj.put("minNativeBridgeVersion", minBridge);
        obj.put("bundleUrl", bundleUrl);
        obj.put("sha256", sha256);
        obj.put("sizeBytes", sizeBytes);
        obj.put("publishedAt", publishedAt);
        obj.put("signature", sigB64);
        return VibeOtaJson.stringifyObject(obj);
    }

    private static byte[] makeZip(Map<String, String> entries) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        try (ZipOutputStream zos = new ZipOutputStream(baos)) {
            for (Map.Entry<String, String> e : entries.entrySet()) {
                zos.putNextEntry(new ZipEntry(e.getKey()));
                zos.write(e.getValue().getBytes(StandardCharsets.UTF_8));
                zos.closeEntry();
            }
        }
        return baos.toByteArray();
    }

    /** Builds a minimal stored ZIP with Unix S_IFLNK (0120777) external attributes in the Central Directory. */
    private static byte[] makeUnixSymlinkZip(String name, String linkTarget) throws IOException {
        return makeCustomCentralDirZip(name, linkTarget, 0x0800, (3 << 8) | 20, 0xA1FF0000L);
    }

    /** Builds a minimal stored ZIP with the encrypted general-purpose bit (0x0001) set. */
    private static byte[] makeEncryptedEntryZip(String name, String content) throws IOException {
        return makeCustomCentralDirZip(name, content, 0x0801, 20, 0L);
    }

    private static byte[] makeCustomCentralDirZip(
        String name,
        String content,
        int gpFlags,
        int versionMadeBy,
        long externalAttrs
    ) throws IOException {
        byte[] nameBytes = name.getBytes(StandardCharsets.UTF_8);
        byte[] dataBytes = content.getBytes(StandardCharsets.UTF_8);
        CRC32 crc = new CRC32();
        crc.update(dataBytes);
        long crcVal = crc.getValue();

        ByteArrayOutputStream out = new ByteArrayOutputStream();
        // Local file header
        writeLe32(out, 0x04034B50L);
        writeLe16(out, 20);
        writeLe16(out, gpFlags);
        writeLe16(out, 0); // stored
        writeLe16(out, 0);
        writeLe16(out, 0x21);
        writeLe32(out, crcVal);
        writeLe32(out, dataBytes.length);
        writeLe32(out, dataBytes.length);
        writeLe16(out, nameBytes.length);
        writeLe16(out, 0);
        out.write(nameBytes);
        out.write(dataBytes);

        int cdOffset = out.size();
        // Central directory header
        writeLe32(out, 0x02014B50L);
        writeLe16(out, versionMadeBy);
        writeLe16(out, 20);
        writeLe16(out, gpFlags);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 0x21);
        writeLe32(out, crcVal);
        writeLe32(out, dataBytes.length);
        writeLe32(out, dataBytes.length);
        writeLe16(out, nameBytes.length);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe32(out, externalAttrs);
        writeLe32(out, 0);
        out.write(nameBytes);

        int cdSize = out.size() - cdOffset;
        // EOCD
        writeLe32(out, 0x06054B50L);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 1);
        writeLe16(out, 1);
        writeLe32(out, cdSize);
        writeLe32(out, cdOffset);
        writeLe16(out, 0);
        return out.toByteArray();
    }

    private static void writeLe16(ByteArrayOutputStream out, int v) {
        out.write(v & 0xFF);
        out.write((v >>> 8) & 0xFF);
    }

    private static void writeLe32(ByteArrayOutputStream out, long v) {
        out.write((int) (v & 0xFF));
        out.write((int) ((v >>> 8) & 0xFF));
        out.write((int) ((v >>> 16) & 0xFF));
        out.write((int) ((v >>> 24) & 0xFF));
    }

    private static String readUtf8(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4_096];
            int n;
            while ((n = in.read(buf)) >= 0) {
                if (n > 0) out.write(buf, 0, n);
            }
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }

    private File writeTempFile(String name, byte[] bytes) throws IOException {
        File f = new File(tempDir, name);
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(bytes);
        }
        return f;
    }
}
