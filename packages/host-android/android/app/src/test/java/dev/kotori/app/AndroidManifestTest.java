package dev.kotori.app;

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
}
