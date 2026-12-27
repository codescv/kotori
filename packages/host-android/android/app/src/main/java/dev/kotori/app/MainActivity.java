package dev.kotori.app;

import android.content.pm.ActivityInfo;
import android.graphics.Color;
import android.hardware.SensorManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.OrientationEventListener;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.annotation.Nullable;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.ServerPath;
import com.getcapacitor.WebViewListener;
import dev.kotori.app.ota.VibeOtaManager;
import dev.kotori.app.ota.VibeOtaWatchdog;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends BridgeActivity {
    private float safeTopDp = 0f;
    private float safeRightDp = 0f;
    private float safeBottomDp = 0f;
    private float safeLeftDp = 0f;
    private boolean immersive = false;
    private volatile boolean activityResumed = false;
    @Nullable private volatile File activeOtaDir = null;
    private OrientationEventListener portraitUnlockListener;
    private Runnable portraitUnlockFallbackRunnable;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean otaReadyConfirmed = new AtomicBoolean(false);
    @Nullable private Runnable otaReadyCallback;
    private final VibeOtaWatchdog otaWatchdog = new VibeOtaWatchdog(
        SystemClock::elapsedRealtime,
        new VibeOtaWatchdog.Scheduler() {
            @Override
            public void postDelayed(Runnable runnable, long delayMs) {
                mainHandler.postDelayed(runnable, delayMs);
            }

            @Override
            public void removeCallbacks(Runnable runnable) {
                mainHandler.removeCallbacks(runnable);
            }
        },
        this::handleOtaWatchdogTimeout
    );

    public boolean isActivityResumed() {
        return activityResumed && !isFinishing() && !isDestroyed();
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        CrashLogRecorder.install(getApplicationContext(), KotoriDiagLog.shared());
        KotoriDiagLog.shared().record("APP", "MainActivity onCreate");
        registerPlugin(KotoriFilesystemPlugin.class);
        registerPlugin(KotoriTorrentPlugin.class);
        registerPlugin(KotoriOtaPlugin.class);

        // Evaluate silent next-launch OTA state once per process (and read live state on Activity
        // recreate) before Capacitor mounts web root.
        VibeOtaManager.LaunchDecision otaLaunch =
            KotoriOtaRuntime.prepareLaunchOnce(getApplicationContext());
        this.activeOtaDir = otaLaunch.otaDirectory;
        if (otaLaunch.otaDirectory != null) {
            bridgeBuilder.setServerPath(
                new ServerPath(ServerPath.PathType.BASE_PATH, otaLaunch.otaDirectory.getAbsolutePath())
            );
        } else {
            bridgeBuilder.setServerPath(
                new ServerPath(ServerPath.PathType.ASSET_PATH, Bridge.DEFAULT_WEB_ASSET_DIR)
            );
        }
        otaReadyConfirmed.set(!otaLaunch.needsConfirmation);
        if (otaLaunch.needsConfirmation) {
            otaReadyCallback = () -> {
                otaReadyConfirmed.set(true);
                mainHandler.post(otaWatchdog::disarm);
            };
            KotoriOtaRuntime.setOnAppReadyCallback(otaReadyCallback);
        } else {
            KotoriOtaRuntime.setOnAppReadyCallback(null);
        }

        super.onCreate(savedInstanceState);

        if (otaLaunch.needsConfirmation && !otaReadyConfirmed.get()) {
            otaWatchdog.arm(
                KotoriOtaRuntime.getManager(getApplicationContext()).getConfig().watchdogTimeoutMs
            );
        }

        KotoriTorrentPlugin.cleanupStaleUpdateFiles(this);

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                dispatchBackToWebView();
            }
        });

        Window window = getWindow();
        if (window != null) {
            WindowCompat.setDecorFitsSystemWindows(window, false);
            window.setStatusBarColor(Color.TRANSPARENT);
            window.setNavigationBarColor(Color.TRANSPARENT);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.setStatusBarContrastEnforced(false);
                window.setNavigationBarContrastEnforced(false);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                WindowManager.LayoutParams lp = window.getAttributes();
                lp.layoutInDisplayCutoutMode =
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                        ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                        : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                window.setAttributes(lp);
            }

            View decorView = window.getDecorView();
            WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(window, decorView);
            if (controller != null) {
                controller.setAppearanceLightStatusBars(false);
                controller.setAppearanceLightNavigationBars(false);
            }

            View content = findViewById(android.R.id.content);
            if (content != null) {
                content.setPadding(0, 0, 0, 0);
            }

            ViewCompat.setOnApplyWindowInsetsListener(decorView, (v, windowInsets) -> {
                Insets bars = windowInsets.getInsets(
                    this.immersive
                        ? WindowInsetsCompat.Type.displayCutout()
                        : (WindowInsetsCompat.Type.systemBars()
                            | WindowInsetsCompat.Type.displayCutout())
                );
                Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
                boolean kbVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime());
                float density = getResources().getDisplayMetrics().density;
                if (density <= 0f) density = 1f;
                safeTopDp = bars.top / density;
                safeRightDp = bars.right / density;
                safeBottomDp = (kbVisible ? 0 : bars.bottom) / density;
                safeLeftDp = bars.left / density;

                // Keep DecorView & WebView 100% edge-to-edge full screen; only pad bottom when IME is visible.
                int imePadBottom = kbVisible && ime.bottom > bars.bottom ? ime.bottom : 0;
                v.setPadding(0, 0, 0, imePadBottom);
                if (content != null) {
                    content.setPadding(0, 0, 0, 0);
                }
                syncSafeAreaCssVars();

                return new WindowInsetsCompat.Builder(windowInsets)
                    .setInsets(
                        WindowInsetsCompat.Type.systemBars()
                            | WindowInsetsCompat.Type.displayCutout(),
                        Insets.of(0, 0, 0, 0)
                    )
                    .build();
            });
            ViewCompat.requestApplyInsets(decorView);
        }

        if (getBridge() != null) {
            getBridge().addWebViewListener(new WebViewListener() {
                @Override
                public void onPageCommitVisible(WebView view, String url) {
                    syncSafeAreaCssVars();
                }

                @Override
                public void onPageLoaded(WebView view) {
                    syncSafeAreaCssVars();
                }
            });
            if (getBridge().getWebView() != null) {
                WebView webView = getBridge().getWebView();
                getBridge().setWebViewClient(new BridgeWebViewClient(getBridge()) {
                    @Override
                    public WebResourceResponse shouldInterceptRequest(
                        WebView view,
                        WebResourceRequest request
                    ) {
                        WebResourceResponse blocked = interceptDisallowedLocalRequest(request);
                        if (blocked != null) {
                            return blocked;
                        }
                        return super.shouldInterceptRequest(view, request);
                    }
                });
                installGuardedServiceWorkerClient();
                webView.postDelayed(this::syncSafeAreaCssVars, 150);
                webView.postDelayed(this::syncSafeAreaCssVars, 600);
            }
        }
    }

    @Override
    public void onStart() {
        super.onStart();
        if (!otaReadyConfirmed.get()) {
            otaWatchdog.resume();
        }
    }

    @Override
    public void onStop() {
        otaWatchdog.pause();
        super.onStop();
    }

    @Override
    public void onResume() {
        super.onResume();
        activityResumed = true;
        if (getWindow() != null) {
            ViewCompat.requestApplyInsets(getWindow().getDecorView());
        }
        syncSafeAreaCssVars();
        KotoriTorrentPlugin.resumePendingApkInstall(this);
    }

    @Override
    public void onPause() {
        activityResumed = false;
        super.onPause();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && immersive) {
            setImmersive(true, "keep");
        }
    }

    @Override
    public void onDestroy() {
        otaWatchdog.disarm();
        KotoriOtaRuntime.clearOnAppReadyCallback(otaReadyCallback);
        otaReadyCallback = null;
        cancelPortraitUnlock();
        super.onDestroy();
    }

    private void handleOtaWatchdogTimeout() {
        if (otaReadyConfirmed.get() || isFinishing() || isDestroyed()) return;
        VibeOtaManager mgr = KotoriOtaRuntime.getManager(getApplicationContext());
        VibeOtaManager.RollbackResult rb =
            KotoriOtaRuntime.rollbackUnconfirmedLaunch(getApplicationContext(), "watchdog-timeout");
        if (rb.rolledBack && getBridge() != null) {
            WebView wv = getBridge().getWebView();
            if (wv != null) {
                wv.clearCache(true);
            }
            if (rb.targetDirectory != null) {
                this.activeOtaDir = rb.targetDirectory;
                getBridge().setServerBasePath(rb.targetDirectory.getAbsolutePath());
            } else {
                this.activeOtaDir = null;
                getBridge().setServerAssetPath(Bridge.DEFAULT_WEB_ASSET_DIR);
            }
            if (rb.needsConfirmation) {
                otaWatchdog.arm(mgr.getConfig().watchdogTimeoutMs);
            } else {
                otaReadyConfirmed.set(true);
                otaWatchdog.disarm();
                otaReadyCallback = null;
            }
        } else if (!rb.needsConfirmation) {
            otaReadyConfirmed.set(true);
            otaWatchdog.disarm();
            otaReadyCallback = null;
        }
    }

    public void setImmersive(boolean on, String orientation) {
        this.immersive = on;
        cancelPortraitUnlock();

        Window window = getWindow();
        View decorView = window != null ? window.getDecorView() : null;
        if (window != null && decorView != null) {
            WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(window, decorView);
            if (controller != null) {
                controller.setSystemBarsBehavior(
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                );
                if (on) {
                    controller.hide(WindowInsetsCompat.Type.systemBars());
                } else {
                    controller.show(WindowInsetsCompat.Type.systemBars());
                }
            }
            if (on) {
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
        }

        String mode = orientation == null ? "keep" : orientation;
        switch (mode) {
            case "landscape":
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                break;
            case "portrait-then-unlock":
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_USER_PORTRAIT);
                portraitUnlockListener = new OrientationEventListener(
                    this,
                    SensorManager.SENSOR_DELAY_NORMAL
                ) {
                    @Override
                    public void onOrientationChanged(int deg) {
                        if (deg != OrientationEventListener.ORIENTATION_UNKNOWN
                            && ((deg >= 330 || deg <= 30) || (deg >= 150 && deg <= 210))
                            && !immersive) {
                            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                            disable();
                            if (portraitUnlockListener == this) {
                                portraitUnlockListener = null;
                            }
                        }
                    }
                };
                if (portraitUnlockListener.canDetectOrientation()) {
                    portraitUnlockListener.enable();
                } else {
                    portraitUnlockListener.disable();
                    portraitUnlockListener = null;
                    if (decorView != null) {
                        portraitUnlockFallbackRunnable = () -> {
                            portraitUnlockFallbackRunnable = null;
                            if (!immersive) {
                                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                            }
                        };
                        decorView.postDelayed(portraitUnlockFallbackRunnable, 1500);
                    }
                }
                break;
            case "keep":
            default:
                break;
        }

        if (decorView != null) {
            ViewCompat.requestApplyInsets(decorView);
        }
    }

    private void cancelPortraitUnlock() {
        if (portraitUnlockListener != null) {
            portraitUnlockListener.disable();
            portraitUnlockListener = null;
        }
        if (portraitUnlockFallbackRunnable != null) {
            Window window = getWindow();
            if (window != null && window.getDecorView() != null) {
                window.getDecorView().removeCallbacks(portraitUnlockFallbackRunnable);
            }
            portraitUnlockFallbackRunnable = null;
        }
    }

    private void syncSafeAreaCssVars() {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        WebView webView = getBridge().getWebView();
        String js = String.format(
            Locale.US,
            "(function(){var r=document.documentElement.style;"
                + "r.setProperty('--k-safe-top','%.2fpx');"
                + "r.setProperty('--k-safe-right','%.2fpx');"
                + "r.setProperty('--k-safe-bottom','%.2fpx');"
                + "r.setProperty('--k-safe-left','%.2fpx');"
                + "r.setProperty('--safe-area-inset-top','%.2fpx');"
                + "r.setProperty('--safe-area-inset-right','%.2fpx');"
                + "r.setProperty('--safe-area-inset-bottom','%.2fpx');"
                + "r.setProperty('--safe-area-inset-left','%.2fpx');"
                + "})();",
            safeTopDp, safeRightDp, safeBottomDp, safeLeftDp,
            safeTopDp, safeRightDp, safeBottomDp, safeLeftDp
        );
        webView.post(() -> webView.evaluateJavascript(js, null));
    }

    private void installGuardedServiceWorkerClient() {
        try {
            ServiceWorkerController.getInstance().setServiceWorkerClient(
                new ServiceWorkerClient() {
                    @Nullable
                    @Override
                    public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                        WebResourceResponse blocked = interceptDisallowedLocalRequest(request);
                        if (blocked != null) {
                            return blocked;
                        }
                        return null;
                    }
                }
            );
        } catch (Throwable ignored) {
            // WebView provider without ServiceWorkerController support.
        }
    }

    @Nullable
    private WebResourceResponse interceptDisallowedLocalRequest(WebResourceRequest request) {
        if (request == null || request.getUrl() == null) return null;
        Uri url = request.getUrl();
        String host = url.getHost();
        String bridgeHost = getBridge() != null ? getBridge().getHost() : "localhost";
        boolean isLocalHost =
            host != null
                && ((bridgeHost != null && host.equalsIgnoreCase(bridgeHost))
                    || "localhost".equalsIgnoreCase(host)
                    || "127.0.0.1".equalsIgnoreCase(host));
        if (!isLocalHost) {
            return null;
        }
        if (!KotoriFileAccessGuard.isAllowedWebViewLocalPath(
            url.getEncodedPath(),
            url.getPath(),
            getFilesDir(),
            getPackageName(),
            activeOtaDir
        )) {
            return buildForbiddenResponse();
        }
        return null;
    }

    private static WebResourceResponse buildForbiddenResponse() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(
            "text/plain",
            "UTF-8",
            403,
            "Forbidden",
            headers,
            new ByteArrayInputStream("Forbidden".getBytes(StandardCharsets.UTF_8))
        );
    }

    private void dispatchBackToWebView() {
        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            webView.post(() -> webView.evaluateJavascript(
                "(function(){try{return window.__kotoriHandleBack?Boolean(window.__kotoriHandleBack()):false;}catch(e){return false;}})()",
                result -> {
                    if (!"true".equals(result)) {
                        moveTaskToBack(true);
                    }
                }
            ));
        } else {
            moveTaskToBack(true);
        }
    }
}
