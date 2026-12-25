package dev.kotori.app;

import android.content.Context;
import android.content.pm.PackageInfo;
import dev.kotori.app.ota.VibeOtaConfig;
import dev.kotori.app.ota.VibeOtaHttp;
import dev.kotori.app.ota.VibeOtaManager;
import java.io.File;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/**
 * Kotori-specific OTA configuration mirroring {@code packages/host-android/ota-config.json}.
 * Increment {@link #NATIVE_BRIDGE_VERSION} whenever native plugin contracts change in a way
 * required by newer web bundles.
 */
public final class KotoriOtaConfig {
    public static final String APP_ID = "dev.kotori.app";
    public static final int NATIVE_BRIDGE_VERSION = 1;
    public static final String MANIFEST_URL =
        "https://github.com/codescv/kotori/releases/download/ota-latest/ota-manifest.json";
    public static final String PUBLIC_KEY_SPKI_BASE64 =
        "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEFCoS1kGk8bQMuU8PZQkvs3BAhmFs4SDKLu2mSggu+AaBvNAknSisBpUjeUTTfOHAsHPOhS1l7MfgYMYz6LiKjQ==";
    public static final List<String> ALLOWED_BUNDLE_HOSTS = Collections.unmodifiableList(
        Arrays.asList(
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com"
        )
    );

    private KotoriOtaConfig() {}

    public static String resolveBundledVersion(Context context) {
        try {
            PackageInfo pi =
                context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            if (pi != null && pi.versionName != null && !pi.versionName.trim().isEmpty()) {
                return pi.versionName.trim();
            }
        } catch (Exception ignored) {
            // Fall back to 0.0.0 so OTA gating fails safely.
        }
        return "0.0.0";
    }

    public static VibeOtaManager createManager(Context context) {
        Context appCtx = context.getApplicationContext();
        File otaRoot = new File(appCtx.getFilesDir(), "vibe_ota");
        VibeOtaConfig cfg = new VibeOtaConfig(
            APP_ID,
            resolveBundledVersion(appCtx),
            NATIVE_BRIDGE_VERSION,
            MANIFEST_URL,
            PUBLIC_KEY_SPKI_BASE64,
            ALLOWED_BUNDLE_HOSTS,
            otaRoot
        );
        return new VibeOtaManager(
            cfg,
            new VibeOtaHttp.UrlConnectionClient(),
            msg -> KotoriDiagLog.shared().record("OTA", msg)
        );
    }
}
