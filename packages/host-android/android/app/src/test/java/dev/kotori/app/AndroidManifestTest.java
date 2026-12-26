package dev.kotori.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import javax.xml.parsers.DocumentBuilderFactory;
import org.junit.BeforeClass;
import org.junit.Test;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;

public class AndroidManifestTest {
    private static final String ANDROID_NS = "http://schemas.android.com/apk/res/android";
    private static Document manifest;

    @BeforeClass
    public static void parse() throws Exception {
        File f = new File("src/main/AndroidManifest.xml");
        if (!f.exists()) f = new File("app/src/main/AndroidManifest.xml");
        assertTrue("manifest not found from " + new File(".").getAbsolutePath(), f.exists());
        DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance();
        dbf.setNamespaceAware(true);
        manifest = dbf.newDocumentBuilder().parse(f);
    }

    private static String attr(Element e, String name) {
        return e.getAttributeNS(ANDROID_NS, name);
    }

    @Test
    public void queries_declareMailtoSendAndSendMultipleEmailVisibility() {
        NodeList queriesNodes = manifest.getElementsByTagName("queries");
        assertTrue("<queries> block must exist", queriesNodes.getLength() > 0);
        Element queries = (Element) queriesNodes.item(0);

        Set<String> intentPairs = new HashSet<>();
        NodeList intents = queries.getElementsByTagName("intent");
        for (int i = 0; i < intents.getLength(); i++) {
            Element intentEl = (Element) intents.item(i);
            NodeList actionNodes = intentEl.getElementsByTagName("action");
            NodeList dataNodes = intentEl.getElementsByTagName("data");
            String action = actionNodes.getLength() > 0 ? attr((Element) actionNodes.item(0), "name") : "";
            for (int j = 0; j < dataNodes.getLength(); j++) {
                Element d = (Element) dataNodes.item(j);
                String scheme = attr(d, "scheme");
                String mime = attr(d, "mimeType");
                if (!scheme.isEmpty()) intentPairs.add(action + "|scheme:" + scheme);
                if (!mime.isEmpty()) intentPairs.add(action + "|mime:" + mime);
            }
        }

        for (String expected : Arrays.asList(
            "android.intent.action.SENDTO|scheme:mailto",
            "android.intent.action.VIEW|scheme:mailto",
            "android.intent.action.SEND|mime:image/*",
            "android.intent.action.SEND|mime:text/plain",
            "android.intent.action.SEND|mime:*/*",
            "android.intent.action.SEND|mime:message/rfc822",
            "android.intent.action.SEND_MULTIPLE|mime:*/*",
            "android.intent.action.SEND_MULTIPLE|mime:image/*",
            "android.intent.action.SEND_MULTIPLE|mime:text/plain"
        )) {
            assertTrue("Missing <queries> intent: " + expected, intentPairs.contains(expected));
        }

        Set<String> pkgs = new HashSet<>();
        NodeList pkgNodes = queries.getElementsByTagName("package");
        for (int i = 0; i < pkgNodes.getLength(); i++) {
            pkgs.add(attr((Element) pkgNodes.item(i), "name"));
        }
        assertTrue("Missing com.google.android.gm in <queries>", pkgs.contains("com.google.android.gm"));
    }

    @Test
    public void application_excludesVibeOtaFromAutoBackupAndDeviceTransfer() throws Exception {
        NodeList appNodes = manifest.getElementsByTagName("application");
        assertTrue("<application> must exist", appNodes.getLength() > 0);
        Element app = (Element) appNodes.item(0);
        assertEquals("true", attr(app, "allowBackup"));
        assertEquals("@xml/backup_rules", attr(app, "fullBackupContent"));
        assertEquals("@xml/data_extraction_rules", attr(app, "dataExtractionRules"));

        DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance();
        File resXmlDir = new File("src/main/res/xml");
        if (!resXmlDir.isDirectory()) resXmlDir = new File("app/src/main/res/xml");

        Document backupRules = dbf.newDocumentBuilder().parse(new File(resXmlDir, "backup_rules.xml"));
        assertTrue(
            "backup_rules.xml must exclude domain='file' path='vibe_ota'",
            hasExcludeRule(backupRules.getDocumentElement(), "file", "vibe_ota")
        );

        Document extractionRules =
            dbf.newDocumentBuilder().parse(new File(resXmlDir, "data_extraction_rules.xml"));
        Element cloudBackup = (Element) extractionRules.getElementsByTagName("cloud-backup").item(0);
        Element deviceTransfer =
            (Element) extractionRules.getElementsByTagName("device-transfer").item(0);
        assertTrue(
            "data_extraction_rules.xml <cloud-backup> must exclude vibe_ota",
            cloudBackup != null && hasExcludeRule(cloudBackup, "file", "vibe_ota")
        );
        assertTrue(
            "data_extraction_rules.xml <device-transfer> must exclude vibe_ota",
            deviceTransfer != null && hasExcludeRule(deviceTransfer, "file", "vibe_ota")
        );
    }

    @Test
    public void filePathsXml_declaresUpdatesCacheAndPreservesCapacitorCameraPaths() throws Exception {
        DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance();
        File resXmlDir = new File("src/main/res/xml");
        if (!resXmlDir.isDirectory()) resXmlDir = new File("app/src/main/res/xml");

        Document filePaths = dbf.newDocumentBuilder().parse(new File(resXmlDir, "file_paths.xml"));
        Element root = filePaths.getDocumentElement();

        boolean hasUpdatesCache = false;
        boolean hasExternalImages = false;
        boolean hasCacheImages = false;
        NodeList cachePaths = root.getElementsByTagName("cache-path");
        for (int i = 0; i < cachePaths.getLength(); i++) {
            Element el = (Element) cachePaths.item(i);
            if ("updates/".equals(el.getAttribute("path"))) hasUpdatesCache = true;
            if ("my_cache_images".equals(el.getAttribute("name"))) hasCacheImages = true;
        }
        NodeList externalPaths = root.getElementsByTagName("external-path");
        for (int i = 0; i < externalPaths.getLength(); i++) {
            Element el = (Element) externalPaths.item(i);
            if ("my_images".equals(el.getAttribute("name"))) hasExternalImages = true;
        }
        assertTrue("file_paths.xml must expose cache updates/ for APK FileProvider", hasUpdatesCache);
        assertTrue("file_paths.xml must preserve my_images for Capacitor BridgeWebChromeClient", hasExternalImages);
        assertTrue("file_paths.xml must preserve my_cache_images for Capacitor", hasCacheImages);
    }

    private static boolean hasExcludeRule(Element parent, String domain, String path) {
        NodeList excludes = parent.getElementsByTagName("exclude");
        for (int i = 0; i < excludes.getLength(); i++) {
            Element el = (Element) excludes.item(i);
            if (domain.equals(el.getAttribute("domain")) && path.equals(el.getAttribute("path"))) {
                return true;
            }
        }
        return false;
    }
}
