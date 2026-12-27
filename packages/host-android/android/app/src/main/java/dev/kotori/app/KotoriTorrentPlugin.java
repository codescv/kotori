package dev.kotori.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Base64;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import androidx.annotation.Nullable;
import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.BitSet;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Native Android BitTorrent engine & external intent launcher for Kotori.
 *
 * Supports:
 * - Fetching `.torrent` files over HTTP(S) or resolving magnet links via BEP 10 / BEP 9 `ut_metadata`
 * - HTTP/HTTPS & UDP (BEP 15) tracker announces
 * - Multi-peer TCP BitTorrent wire protocol with pipelined 16 KiB block requests
 * - SHA-1 piece verification & direct RandomAccessFile disk storage
 */
@CapacitorPlugin(name = "KotoriTorrent")
public class KotoriTorrentPlugin extends Plugin {
    private static final int BLOCK_SIZE = 16384;
    private static final int MAX_INFLIGHT = 16;
    private static final String[] DEFAULT_TRACKERS = new String[] {
        "http://nyaa.tracker.wf:7777/announce",
        "udp://open.stealth.si:80/announce",
        "udp://tracker.opentrackr.org:1337/announce",
        "udp://exodus.desync.com:6969/announce",
        "udp://tracker.torrent.eu.org:451/announce"
    };

    private static final String DEFAULT_ICON_ID = "s4-01";
    private static final Map<String, String> ICON_ALIASES;
    static {
        Map<String, String> m = new LinkedHashMap<>();
        m.put("s4-01", "dev.kotori.app.IconS401");
        m.put("s4-02", "dev.kotori.app.IconS402");
        m.put("s4-03", "dev.kotori.app.IconS403");
        m.put("s4-04", "dev.kotori.app.IconS404");
        m.put("s3-01", "dev.kotori.app.IconS301");
        m.put("s3-02", "dev.kotori.app.IconS302");
        m.put("s3-03", "dev.kotori.app.IconS303");
        m.put("s3-04", "dev.kotori.app.IconS304");
        ICON_ALIASES = Collections.unmodifiableMap(m);
    }

    private static final String UPDATER_PREFS = "kotori_updater";
    private static final String KEY_PENDING_APK_PATH = "pending_apk_path";
    private static final String KEY_PENDING_APK_SAVED_AT = "pending_apk_saved_at";
    private static final long PENDING_APK_TTL_MS = 30L * 60L * 1000L;

    private static final ExecutorService STATIC_IO = Executors.newCachedThreadPool();
    private static final DirectInstallCoordinator DIRECT_INSTALL = new DirectInstallCoordinator();
    private static final AtomicBoolean APK_DOWNLOAD_IN_FLIGHT = new AtomicBoolean(false);
    @Nullable private static volatile KotoriTorrentPlugin activeInstance;

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Map<String, TorrentSession> sessions = new ConcurrentHashMap<>();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    // --- Japanese TTS (Android System WebView has no working window.speechSynthesis) ---
    private static final String ONLINE_TTS_URL = "https://translate.googleapis.com/translate_tts?ie=UTF-8&client=tw-ob&tl=";
    /** The online endpoint rejects long `q` values; longer text is split and played back to back. */
    private static final int ONLINE_TTS_MAX_CHARS = 180;
    private static final int TTS_MAX_TEXT_CHARS = 2000;
    private static final int TTS_CACHE_MAX_FILES = 400;
    /** Lazily created on the main thread; `null` until the first `speakText`. */
    private TextToSpeech tts;
    private volatile boolean ttsInitDone = false;
    private volatile boolean ttsInitFailed = false;
    private volatile boolean ttsJapaneseSupported = false;
    /** Language the engine is currently set to (main thread only). */
    private String ttsCurrentLang;
    /** Player for the online fallback (main thread only; freshly created per segment). */
    private MediaPlayer ttsMediaPlayer;
    /** Request queued while the TTS engine binds (main thread only; newest wins). */
    private PendingSpeech pendingSpeech;
    /** Active system TTS utterance so async `onError` can fall back to `speakOnline`. */
    private volatile ActiveSystemSpeech activeSystemSpeech;
    /** Bumped by every speak / stop so stale online downloads never start playing. */
    private final AtomicInteger ttsToken = new AtomicInteger();

    private static final class PendingSpeech {
        final PluginCall call;
        final String text;
        final String lang;
        final float rate;
        final int token;

        PendingSpeech(PluginCall call, String text, String lang, float rate, int token) {
            this.call = call;
            this.text = text;
            this.lang = lang;
            this.rate = rate;
            this.token = token;
        }
    }

    private static final class ActiveSystemSpeech {
        final String utteranceId;
        final String text;
        final String lang;
        final float rate;
        final int token;

        ActiveSystemSpeech(String utteranceId, String text, String lang, float rate, int token) {
            this.utteranceId = utteranceId;
            this.text = text;
            this.lang = lang;
            this.rate = rate;
            this.token = token;
        }
    }
    private final byte[] peerId = generatePeerId();

    private static byte[] generatePeerId() {
        byte[] id = new byte[20];
        byte[] prefix = "-KT0110-".getBytes(StandardCharsets.US_ASCII);
        System.arraycopy(prefix, 0, id, 0, prefix.length);
        String chars = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
        SecureRandom rng = new SecureRandom();
        for (int i = prefix.length; i < 20; i++) {
            id[i] = (byte) chars.charAt(rng.nextInt(chars.length()));
        }
        return id;
    }

    private static boolean isAliasEnabled(PackageManager pm, String pkg, String aliasClass, boolean isDefault) {
        int state = pm.getComponentEnabledSetting(new ComponentName(pkg, aliasClass));
        if (state == PackageManager.COMPONENT_ENABLED_STATE_ENABLED) return true;
        if (state == PackageManager.COMPONENT_ENABLED_STATE_DEFAULT) return isDefault;
        return false;
    }

    @Override
    public void load() {
        super.load();
        activeInstance = this;
        KotoriDiagLog.shared().record("APP", "KotoriTorrentPlugin loaded");
    }

    @PluginMethod
    public void setAppIcon(PluginCall call) {
        String iconId = call.getString("iconId", DEFAULT_ICON_ID);
        String targetAlias = ICON_ALIASES.get(iconId);
        if (targetAlias == null) {
            call.reject("Unsupported app icon id: " + iconId);
            return;
        }
        try {
            PackageManager pm = getContext().getPackageManager();
            String pkg = getContext().getPackageName();

            boolean targetAlreadyEnabled = isAliasEnabled(
                pm,
                pkg,
                targetAlias,
                DEFAULT_ICON_ID.equals(iconId)
            );
            boolean othersDisabled = true;
            for (Map.Entry<String, String> entry : ICON_ALIASES.entrySet()) {
                if (entry.getKey().equals(iconId)) continue;
                if (isAliasEnabled(pm, pkg, entry.getValue(), DEFAULT_ICON_ID.equals(entry.getKey()))) {
                    othersDisabled = false;
                    break;
                }
            }

            if (!targetAlreadyEnabled || !othersDisabled) {
                pm.setComponentEnabledSetting(
                    new ComponentName(pkg, targetAlias),
                    PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
                    PackageManager.DONT_KILL_APP
                );
                for (Map.Entry<String, String> entry : ICON_ALIASES.entrySet()) {
                    if (entry.getKey().equals(iconId)) continue;
                    pm.setComponentEnabledSetting(
                        new ComponentName(pkg, entry.getValue()),
                        PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                        PackageManager.DONT_KILL_APP
                    );
                }
            }

            JSObject out = new JSObject();
            out.put("iconId", iconId);
            out.put("changed", !targetAlreadyEnabled || !othersDisabled);
            call.resolve(out);
        } catch (Exception e) {
            call.reject("Failed to switch app icon: " + e.getMessage(), e);
        }
    }

    private static final String PREFS_NAME = "kotori_native_prefs";
    private static final String PREF_UI_LOCALE = "ui_locale";
    private volatile String activeUiLocale = "system";

    @PluginMethod
    public void setUiLocale(PluginCall call) {
        String locale = call.getString("locale", "system");
        String resolved = call.getString("resolvedLocale", "");
        String effective = (locale != null && !"system".equals(locale) && !locale.isEmpty())
            ? locale
            : (resolved != null && !resolved.isEmpty() ? resolved : "system");
        activeUiLocale = effective;
        try {
            getContext()
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(PREF_UI_LOCALE, effective)
                .apply();
        } catch (Exception ignored) {
            // Non-fatal in restricted environments
        }
        JSObject out = new JSObject();
        out.put("locale", locale == null ? "system" : locale);
        out.put("resolvedLocale", effective);
        call.resolve(out);
    }

    private String localizedSendFeedbackTitle(Context context) {
        String loc = activeUiLocale;
        if (loc == null || loc.isEmpty() || "system".equals(loc)) {
            try {
                loc = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(PREF_UI_LOCALE, "system");
            } catch (Exception ignored) {
                loc = "system";
            }
        }
        if (loc != null) {
            String lower = loc.toLowerCase(Locale.ROOT);
            if (lower.startsWith("zh")) return "发送反馈";
            if (lower.startsWith("ja")) return "フィードバックを送信";
            if (lower.startsWith("en")) return "Send feedback";
        }
        try {
            return context.getString(R.string.send_feedback);
        } catch (Exception ignored) {
            return "Send feedback";
        }
    }

    @PluginMethod
    public void setImmersive(PluginCall call) {
        final boolean on = Boolean.TRUE.equals(call.getBoolean("immersive", false));
        String rawOrientation = call.getString("orientation", "keep");
        final String orientation = rawOrientation == null ? "keep" : rawOrientation;
        android.app.Activity activity = getActivity();
        if (!(activity instanceof MainActivity)) {
            call.resolve();
            return;
        }
        activity.runOnUiThread(() -> {
            ((MainActivity) activity).setImmersive(on, orientation);
            call.resolve();
        });
    }

    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("url is required");
            return;
        }
        try {
            Uri uri = Uri.parse(url);
            if (url.regionMatches(true, 0, "mailto:", 0, 7)) {
                try {
                    Intent sendTo = new Intent(Intent.ACTION_SENDTO, uri);
                    sendTo.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(sendTo);
                    call.resolve();
                    return;
                } catch (ActivityNotFoundException ignored) {
                    // Fall back to ACTION_VIEW if no ACTION_SENDTO handler is registered
                }
            }
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("No installed app can handle link: " + url, e);
        } catch (Exception e) {
            call.reject("Failed to open external link: " + e.getMessage(), e);
        }
    }

    /** Max decoded size of a feedback image attachment (mirrors the UI's 10 MB limit). */
    private static final int FEEDBACK_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
    private static final long FEEDBACK_CACHE_TTL_MS = 24L * 60L * 60_000L;

    private static final class StagedAttachment {
        final Uri uri;
        final String mimeType;

        StagedAttachment(Uri uri, String mimeType) {
            this.uri = uri;
            this.mimeType = mimeType;
        }
    }

    /**
     * Send an Agent feedback email supporting 0 attachments ({@code mailto:}), 1 attachment
     * (image OR {@code text/plain} diagnostic log via {@code ACTION_SEND}), and 2+ attachments
     * (image + diagnostic log via {@code ACTION_SEND_MULTIPLE}). Preserves sibling files in
     * {@code cacheDir/feedback/} (purging only files older than 24 hours).
     */
    @PluginMethod
    public void sendFeedbackEmail(PluginCall call) {
        final String email = call.getString("email", "");
        final String subject = call.getString("subject", "");
        final String body = call.getString("body", "");
        final String fileName = call.getString("fileName", "");
        final String mimeTypeArg = call.getString("mimeType", "");
        final String base64 = call.getString("base64", "");
        final boolean includeLogs = Boolean.TRUE.equals(call.getBoolean("includeLogs", false));
        final String webLogText = call.getString("webLogText");

        final boolean hasImage = base64 != null && !base64.trim().isEmpty();
        KotoriDiagLog.shared().record(
            "FEEDBACK",
            "sendFeedbackEmail hasImage=" + hasImage + " includeLogs=" + includeLogs
        );

        if (!hasImage && !includeLogs) {
            String to = email == null ? "" : email.trim();
            Uri mailto = Uri.parse(
                "mailto:" + to + "?subject=" + Uri.encode(subject == null ? "" : subject)
                    + "&body=" + Uri.encode(body == null ? "" : body)
            );
            try {
                Intent sendTo = new Intent(Intent.ACTION_SENDTO, mailto);
                sendTo.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(sendTo);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("mode", "mailto");
                call.resolve(ret);
            } catch (ActivityNotFoundException e) {
                call.reject("No installed app can send email", e);
            } catch (Exception e) {
                call.reject("Failed to launch email app: " + e.getMessage(), e);
            }
            return;
        }

        executor.execute(() -> {
            final long nowMs = System.currentTimeMillis();
            final List<StagedAttachment> staged = new ArrayList<>(2);
            try {
                File dir = new File(getContext().getCacheDir(), "feedback");
                if (!dir.exists() && !dir.mkdirs()) {
                    call.reject("Failed to create feedback cache directory");
                    return;
                }
                purgeStaleFeedbackFiles(dir, nowMs);

                if (hasImage) {
                    byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                    if (bytes.length == 0) {
                        call.reject("Image payload is empty");
                        return;
                    }
                    if (bytes.length > FEEDBACK_IMAGE_MAX_BYTES) {
                        call.reject("Image is too large");
                        return;
                    }
                    String imageMime = FeedbackEmailIntentBuilder.normalizeMime(mimeTypeArg);
                    String safeName = sanitizeFeedbackFileName(fileName, imageMime);
                    File imageFile = uniqueFeedbackFile(dir, safeName, nowMs);
                    try (FileOutputStream out = new FileOutputStream(imageFile)) {
                        out.write(bytes);
                    }
                    Uri imageUri = FileProvider.getUriForFile(
                        getContext(),
                        getContext().getPackageName() + ".fileprovider",
                        imageFile
                    );
                    staged.add(new StagedAttachment(imageUri, imageMime));
                }

                if (includeLogs) {
                    List<String> logcatLines = AndroidLogcatReader.shared().readRecent(
                        android.os.Process.myPid(),
                        ProcessLogcatReader.DEFAULT_WINDOW_MS,
                        ProcessLogcatReader.DEFAULT_MAX_LINES,
                        ProcessLogcatReader.DEFAULT_TIMEOUT_MS
                    );
                    KotoriDiagLog.ExportOptions opts = buildDiagExportOptions(
                        getContext(),
                        subject,
                        body,
                        webLogText,
                        logcatLines
                    );
                    String report = KotoriDiagLog.shared().buildExport(opts, nowMs);
                    String logName = KotoriDiagLog.buildAttachmentFileName(
                        "kotori",
                        nowMs,
                        TimeZone.getDefault()
                    );
                    File logFile = uniqueFeedbackFile(dir, logName, nowMs);
                    try (FileOutputStream out = new FileOutputStream(logFile)) {
                        out.write(report.getBytes(StandardCharsets.UTF_8));
                    }
                    Uri logUri = FileProvider.getUriForFile(
                        getContext(),
                        getContext().getPackageName() + ".fileprovider",
                        logFile
                    );
                    staged.add(new StagedAttachment(logUri, "text/plain"));
                }

                mainHandler.post(() -> launchFeedbackEmailIntent(call, email, subject, body, staged));
            } catch (IllegalArgumentException e) {
                call.reject("Invalid image payload: " + e.getMessage(), e);
            } catch (Exception e) {
                call.reject("Failed to prepare feedback email: " + e.getMessage(), e);
            }
        });
    }

    private static void purgeStaleFeedbackFiles(File dir, long nowMs) {
        File[] existing = dir.listFiles();
        if (existing == null) return;
        for (File f : existing) {
            if (f.isFile() && nowMs - f.lastModified() > FEEDBACK_CACHE_TTL_MS) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    private static File uniqueFeedbackFile(File dir, String fileName, long nowMs) {
        File candidate = new File(dir, fileName);
        if (!candidate.exists()) return candidate;
        int dot = fileName.lastIndexOf('.');
        String stem = dot > 0 ? fileName.substring(0, dot) : fileName;
        String ext = dot > 0 ? fileName.substring(dot) : "";
        return new File(dir, stem + "_" + (nowMs % 100000L) + ext);
    }

    private static KotoriDiagLog.ExportOptions buildDiagExportOptions(
        Context context,
        String subject,
        String body,
        String webLogText,
        List<String> logcatLines
    ) {
        KotoriDiagLog.ExportOptions opts = new KotoriDiagLog.ExportOptions();
        opts.appDisplayName = "Kotori";
        opts.projectAlias = "kotori";
        opts.subject = subject != null ? subject : "";
        opts.userTitle = extractTitleFromSubject(subject);
        opts.userDescription = body != null ? body : "";
        opts.osInfo = "Android " + Build.VERSION.RELEASE + " (API " + Build.VERSION.SDK_INT + ")";
        opts.deviceInfo = Build.MANUFACTURER + " " + Build.MODEL;
        opts.locale = Locale.getDefault().toLanguageTag();
        opts.uptimeMs = SystemClock.elapsedRealtime();
        opts.crashFile = CrashLogRecorder.crashFile(context);
        opts.webLogText = webLogText;
        opts.logcatLines = logcatLines;
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            opts.appVersion = info.versionName != null ? info.versionName : "";
            opts.versionCode = PackageInfoCompat.getLongVersionCode(info);
        } catch (Exception ignored) {
            // Leave defaults when PackageInfo unavailable.
        }
        return opts;
    }

    private static String extractTitleFromSubject(String subject) {
        if (subject == null) return "";
        String trimmed = subject.trim();
        int bracketEnd = trimmed.indexOf(']');
        if (bracketEnd >= 0 && bracketEnd + 1 < trimmed.length()) {
            return trimmed.substring(bracketEnd + 1).trim();
        }
        return trimmed;
    }

    private void launchFeedbackEmailIntent(
        PluginCall call,
        String email,
        String subject,
        String body,
        List<StagedAttachment> staged
    ) {
        Context context = getContext();
        String to = email == null ? "" : email.trim();
        String safeSubject = subject == null ? "" : subject;
        String safeBody = body == null ? "" : body;
        List<String> mimes = new ArrayList<>(staged.size());
        for (StagedAttachment att : staged) {
            mimes.add(att.mimeType);
        }
        List<FeedbackEmailIntentBuilder.SendTarget> targets;
        try {
            targets = resolveFeedbackEmailTargets(context, to, mimes);
        } catch (Exception e) {
            targets = new ArrayList<>();
        }
        List<FeedbackEmailIntentBuilder.Spec> plan =
            FeedbackEmailIntentBuilder.planForAttachments(targets, to, mimes);
        Exception lastError = null;
        for (FeedbackEmailIntentBuilder.Spec spec : plan) {
            try {
                Intent send = buildFeedbackSendIntent(context, spec, to, safeSubject, safeBody, staged);
                Intent toStart = send;
                if (spec.strategy == FeedbackEmailIntentBuilder.Strategy.CHOOSER) {
                    toStart = Intent.createChooser(send, safeSubject.isEmpty() ? localizedSendFeedbackTitle(context) : safeSubject);
                    toStart.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                }
                if (spec.packageName != null) {
                    for (StagedAttachment att : staged) {
                        context.grantUriPermission(
                            spec.packageName,
                            att.uri,
                            Intent.FLAG_GRANT_READ_URI_PERMISSION
                        );
                    }
                }
                context.startActivity(toStart);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("mode", spec.mode());
                ret.put("strategy", spec.strategy.name());
                if (spec.packageName != null) ret.put("packageName", spec.packageName);
                call.resolve(ret);
                return;
            } catch (ActivityNotFoundException | SecurityException e) {
                lastError = e;
            } catch (Exception e) {
                lastError = e;
            }
        }
        if (lastError == null || lastError instanceof ActivityNotFoundException) {
            call.reject("No installed app can send email", lastError);
        } else {
            call.reject("Failed to launch email app: " + lastError.getMessage(), lastError);
        }
    }

    private static List<FeedbackEmailIntentBuilder.SendTarget> resolveFeedbackEmailTargets(
        Context context,
        String to,
        List<String> attachmentMimes
    ) {
        PackageManager pm = context.getPackageManager();
        Intent mailtoProbe = new Intent(Intent.ACTION_SENDTO, Uri.parse(FeedbackEmailIntentBuilder.mailtoUri(to)));

        String defaultPackage = null;
        String defaultActivity = null;
        ResolveInfo defaultInfo = pm.resolveActivity(mailtoProbe, PackageManager.MATCH_DEFAULT_ONLY);
        if (defaultInfo != null && defaultInfo.activityInfo != null) {
            defaultPackage = defaultInfo.activityInfo.packageName;
            defaultActivity = defaultInfo.activityInfo.name;
        }

        List<String> candidates = new ArrayList<>();
        Set<String> mailtoActivityNames = new HashSet<>();
        addResolvedPackages(candidates, mailtoActivityNames, pm.queryIntentActivities(mailtoProbe, PackageManager.MATCH_DEFAULT_ONLY));
        addResolvedPackages(candidates, mailtoActivityNames, pm.queryIntentActivities(mailtoProbe, 0));

        List<String> packages = FeedbackEmailIntentBuilder.orderEmailPackages(
            defaultPackage,
            defaultActivity,
            candidates,
            context.getPackageName(),
            true
        );

        return FeedbackEmailIntentBuilder.resolveTargets(
            packages,
            mailtoActivityNames,
            attachmentMimes,
            (pkg, action, probeType) -> {
                Intent probe = new Intent(action);
                probe.setType(probeType);
                probe.setPackage(pkg);
                List<ResolveInfo> sendActivities = pm.queryIntentActivities(probe, PackageManager.MATCH_DEFAULT_ONLY);
                if (sendActivities == null || sendActivities.isEmpty()) {
                    return Collections.emptyList();
                }
                List<String> names = new ArrayList<>(sendActivities.size());
                for (ResolveInfo info : sendActivities) {
                    if (info != null && info.activityInfo != null && pkg.equals(info.activityInfo.packageName)) {
                        names.add(info.activityInfo.name);
                    }
                }
                return names;
            }
        );
    }

    private static void addResolvedPackages(List<String> out, Set<String> activityNames, List<ResolveInfo> infos) {
        if (infos == null) return;
        for (ResolveInfo info : infos) {
            if (info != null && info.activityInfo != null && info.activityInfo.packageName != null) {
                String pkg = info.activityInfo.packageName;
                if (!FeedbackEmailIntentBuilder.isConcreteEmailApp(pkg, info.activityInfo.name, null)) continue;
                if (info.activityInfo.name != null) activityNames.add(info.activityInfo.name);
                if (!out.contains(pkg)) out.add(pkg);
            }
        }
    }

    private static Intent buildFeedbackSendIntent(
        Context context,
        FeedbackEmailIntentBuilder.Spec spec,
        String to,
        String subject,
        String body,
        List<StagedAttachment> staged
    ) {
        if (spec.strategy == FeedbackEmailIntentBuilder.Strategy.SENDTO) {
            Uri mailto = Uri.parse(
                "mailto:" + to + "?subject=" + Uri.encode(subject) + "&body=" + Uri.encode(body)
            );
            Intent sendTo = new Intent(Intent.ACTION_SENDTO, mailto);
            sendTo.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            return sendTo;
        }
        Intent send = new Intent(spec.action);
        if (spec.type != null) send.setType(spec.type);
        if (!to.isEmpty()) send.putExtra(Intent.EXTRA_EMAIL, new String[] { to });
        send.putExtra(Intent.EXTRA_SUBJECT, subject);
        send.putExtra(Intent.EXTRA_TEXT, body);
        if (staged.size() >= 2 || FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE.equals(spec.action)) {
            ArrayList<Uri> uris = new ArrayList<>(staged.size());
            for (StagedAttachment att : staged) {
                uris.add(att.uri);
            }
            send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
            if (!uris.isEmpty()) {
                ClipData clip = ClipData.newRawUri("feedback_attachments", uris.get(0));
                for (int i = 1; i < uris.size(); i++) {
                    clip.addItem(new ClipData.Item(uris.get(i)));
                }
                send.setClipData(clip);
            }
        } else if (staged.size() == 1) {
            Uri uri = staged.get(0).uri;
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.setClipData(ClipData.newRawUri("feedback_attachments", uri));
        }
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        if (spec.className != null) {
            send.setClassName(spec.packageName, spec.className);
        } else if (spec.packageName != null) {
            send.setPackage(spec.packageName);
        }
        if (spec.hasSelector() && spec.selectorMailto != null) {
            send.setSelector(new Intent(Intent.ACTION_SENDTO, Uri.parse(spec.selectorMailto)));
        }
        return send;
    }

    /** Keep only a safe basename (`[A-Za-z0-9._-]`, max 80 chars) with an appropriate extension. */
    static String sanitizeFeedbackFileName(String rawName, String mimeType) {
        String name = rawName == null ? "" : rawName;
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        name = name.replaceAll("[^A-Za-z0-9._-]", "_").replaceAll("^[._]+", "");
        if (name.length() > 80) name = name.substring(name.length() - 80);
        if (name.isEmpty() || !name.contains(".")) {
            String ext = "png";
            if ("text/plain".equalsIgnoreCase(mimeType)) {
                ext = "txt";
            } else if (mimeType != null && mimeType.startsWith("image/")) {
                String sub = mimeType.substring(6).toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]", "");
                if (sub.equals("jpeg")) sub = "jpg";
                if (!sub.isEmpty()) ext = sub;
            }
            name = (name.isEmpty() ? "feedback_image" : name) + "." + ext;
        }
        return name;
    }

    /**
     * Speak `text` (`lang` default `ja-JP`, `rate` default 1.0). Uses the system
     * `TextToSpeech` engine when it has an installed Japanese `Voice`, otherwise
     * (engine missing / failed to bind / no installed `ja` voice / `speak` or
     * async `UtteranceProgressListener.onError`) downloads the phrase from the
     * online Google TTS endpoint (cached in `cacheDir/tts_cache`) and plays it
     * with a fresh `MediaPlayer`.
     * Resolves `{ ok, engine: "system" | "online" }` once playback has started.
     */
    @PluginMethod
    public void speakText(PluginCall call) {
        String raw = call.getString("text", "");
        String text = raw == null ? "" : raw.trim();
        if (text.isEmpty()) {
            call.reject("text is required");
            return;
        }
        if (text.length() > TTS_MAX_TEXT_CHARS) text = text.substring(0, TTS_MAX_TEXT_CHARS);
        String langArg = call.getString("lang", "ja-JP");
        final String lang = langArg == null || langArg.trim().isEmpty() ? "ja-JP" : langArg.trim();
        Float rateArg = call.getFloat("rate", 1.0f);
        float r = rateArg == null || rateArg.isNaN() ? 1.0f : rateArg;
        final float rate = Math.max(0.25f, Math.min(4.0f, r));
        final String finalText = text;
        final int token = ttsToken.incrementAndGet();
        mainHandler.post(() -> {
            activeSystemSpeech = null;
            stopTtsMediaPlayer();
            if (!ttsInitDone) {
                // First call (or engine still binding): queue the newest request and flush it from OnInitListener.
                supersedePending();
                pendingSpeech = new PendingSpeech(call, finalText, lang, rate, token);
                if (tts == null) initTts();
                return;
            }
            speakNow(call, finalText, lang, rate, token);
        });
    }

    @PluginMethod
    public void stopSpeech(PluginCall call) {
        ttsToken.incrementAndGet();
        mainHandler.post(() -> {
            activeSystemSpeech = null;
            supersedePending();
            try {
                if (tts != null) tts.stop();
            } catch (Exception ignored) {
                // engine already gone
            }
            stopTtsMediaPlayer();
            call.resolve();
        });
    }

    private static boolean isUsableJapaneseVoice(Voice v) {
        if (v == null || v.getLocale() == null) return false;
        String lang = v.getLocale().getLanguage();
        if (!"ja".equalsIgnoreCase(lang) && !"jpn".equalsIgnoreCase(lang)) return false;
        Set<String> features = v.getFeatures();
        return features == null || !features.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED);
    }

    /**
     * Verify that the bound `TextToSpeech` engine genuinely has an installed
     * Japanese `Voice` (and select it if the default voice is non-`ja` or
     * uninstalled). Many Android OEM engines return `LANG_AVAILABLE` from
     * `setLanguage(Locale.JAPAN)` even when `KEY_FEATURE_NOT_INSTALLED` is set
     * or no `ja` voice exists at all.
     */
    private static boolean isJapaneseVoiceInstalled(TextToSpeech engine) {
        if (engine == null) return false;
        try {
            if (isUsableJapaneseVoice(engine.getVoice())) return true;
            Set<Voice> voices = engine.getVoices();
            if (voices == null || voices.isEmpty()) return false;
            Voice bestJaVoice = null;
            for (Voice v : voices) {
                if (!isUsableJapaneseVoice(v)) continue;
                if (bestJaVoice == null) {
                    bestJaVoice = v;
                    continue;
                }
                boolean curLocal = !bestJaVoice.isNetworkConnectionRequired();
                boolean candLocal = !v.isNetworkConnectionRequired();
                if (candLocal && !curLocal) {
                    bestJaVoice = v;
                } else if (candLocal == curLocal && v.getQuality() > bestJaVoice.getQuality()) {
                    bestJaVoice = v;
                }
            }
            if (bestJaVoice == null) return false;
            return engine.setVoice(bestJaVoice) == TextToSpeech.SUCCESS;
        } catch (Exception e) {
            return false;
        }
    }

    private void onSystemUtteranceError(String utteranceId) {
        KotoriDiagLog.shared().record("TTS", "system utterance error id=" + utteranceId + ", falling back online");
        mainHandler.post(() -> {
            ActiveSystemSpeech cur = activeSystemSpeech;
            if (cur == null) return;
            if (utteranceId != null && !cur.utteranceId.equals(utteranceId)) return;
            activeSystemSpeech = null;
            if (cur.token != ttsToken.get()) return;
            try {
                if (tts != null) tts.stop();
            } catch (Exception ignored) {
                // ignore
            }
            speakOnline(null, cur.text, cur.lang, cur.rate, cur.token);
        });
    }

    /** Main thread. */
    private void initTts() {
        try {
            tts = new TextToSpeech(getContext().getApplicationContext(), status -> mainHandler.post(() -> onTtsInit(status)));
        } catch (Exception e) {
            KotoriDiagLog.shared().record("TTS", "initTts exception: " + e.getMessage());
            tts = null;
            ttsInitFailed = true;
            ttsInitDone = true;
            flushPendingSpeech();
        }
    }

    /** Main thread. */
    private void onTtsInit(int status) {
        if (status == TextToSpeech.SUCCESS && tts != null) {
            int res;
            try {
                res = tts.setLanguage(Locale.JAPAN);
            } catch (Exception e) {
                res = TextToSpeech.LANG_NOT_SUPPORTED;
            }
            boolean langOk = res != TextToSpeech.LANG_MISSING_DATA && res != TextToSpeech.LANG_NOT_SUPPORTED;
            ttsJapaneseSupported = langOk && isJapaneseVoiceInstalled(tts);
            ttsCurrentLang = ttsJapaneseSupported ? "ja" : null;
            try {
                tts.setAudioAttributes(
                    new AudioAttributes.Builder()
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .build()
                );
            } catch (Exception ignored) {
                // older engines: default stream is fine
            }
            try {
                tts.setOnUtteranceProgressListener(
                    new UtteranceProgressListener() {
                        @Override
                        public void onStart(String utteranceId) {}

                        @Override
                        public void onDone(String utteranceId) {
                            ActiveSystemSpeech cur = activeSystemSpeech;
                            if (cur != null && cur.utteranceId.equals(utteranceId)) {
                                activeSystemSpeech = null;
                            }
                        }

                        @Override
                        @SuppressWarnings("deprecation")
                        public void onError(String utteranceId) {
                            onSystemUtteranceError(utteranceId);
                        }

                        @Override
                        public void onError(String utteranceId, int errorCode) {
                            onSystemUtteranceError(utteranceId);
                        }
                    }
                );
            } catch (Exception ignored) {
                // listener registration failure is non-fatal
            }
        } else {
            ttsInitFailed = true;
            ttsJapaneseSupported = false;
            if (tts != null) {
                try {
                    tts.shutdown();
                } catch (Exception ignored) {
                    // ignore
                }
            }
            tts = null;
        }
        ttsInitDone = true;
        flushPendingSpeech();
    }

    /** Main thread: speak the request queued while the engine was binding. */
    private void flushPendingSpeech() {
        PendingSpeech p = pendingSpeech;
        pendingSpeech = null;
        if (p == null) return;
        if (p.token != ttsToken.get()) {
            resolveSuperseded(p.call);
            return;
        }
        speakNow(p.call, p.text, p.lang, p.rate, p.token);
    }

    /** Main thread. */
    private void supersedePending() {
        PendingSpeech p = pendingSpeech;
        pendingSpeech = null;
        if (p != null) resolveSuperseded(p.call);
    }

    private static void resolveSuperseded(PluginCall call) {
        if (call == null) return;
        JSObject out = new JSObject();
        out.put("ok", false);
        out.put("reason", "superseded");
        call.resolve(out);
    }

    private static boolean isJapanese(String lang) {
        String l = lang.toLowerCase(Locale.ROOT);
        return l.equals("ja") || l.startsWith("ja-") || l.startsWith("ja_");
    }

    /** Main thread: system engine first, online audio otherwise. */
    private void speakNow(PluginCall call, String text, String lang, float rate, int token) {
        if (tts != null && ttsInitDone && !ttsInitFailed) {
            boolean supported;
            if (isJapanese(lang)) {
                supported = ttsJapaneseSupported;
                if (supported && !"ja".equals(ttsCurrentLang)) {
                    try {
                        int res = tts.setLanguage(Locale.JAPAN);
                        supported = res != TextToSpeech.LANG_MISSING_DATA
                            && res != TextToSpeech.LANG_NOT_SUPPORTED
                            && isJapaneseVoiceInstalled(tts);
                        ttsCurrentLang = supported ? "ja" : null;
                    } catch (Exception e) {
                        supported = false;
                    }
                }
            } else {
                int res;
                try {
                    res = tts.setLanguage(Locale.forLanguageTag(lang));
                } catch (Exception e) {
                    res = TextToSpeech.LANG_NOT_SUPPORTED;
                }
                supported = res != TextToSpeech.LANG_MISSING_DATA && res != TextToSpeech.LANG_NOT_SUPPORTED;
                ttsCurrentLang = supported ? lang : null;
            }
            if (supported) {
                try {
                    tts.setSpeechRate(rate);
                    String utteranceId = "kotori_tts_" + token;
                    activeSystemSpeech = new ActiveSystemSpeech(utteranceId, text, lang, rate, token);
                    int r = tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId);
                    if (r == TextToSpeech.SUCCESS) {
                        if (call != null) {
                            JSObject out = new JSObject();
                            out.put("ok", true);
                            out.put("engine", "system");
                            call.resolve(out);
                        }
                        return;
                    }
                    activeSystemSpeech = null;
                } catch (Exception ignored) {
                    activeSystemSpeech = null;
                    // fall through to the online engine
                }
            }
            // Silence a system utterance that may still be playing before switching engines.
            try {
                tts.stop();
            } catch (Exception ignored) {
                // ignore
            }
        }
        speakOnline(call, text, lang, rate, token);
    }

    /** Online Japanese TTS fallback: fetch (or reuse cached) MP3 segments off the main thread, then play them in order. */
    private void speakOnline(PluginCall call, String text, String lang, float rate, int token) {
        final String tl = lang.split("[-_]")[0].toLowerCase(Locale.ROOT);
        executor.execute(() -> {
            List<File> files = new ArrayList<>();
            try {
                File cacheDir = new File(getContext().getCacheDir(), "tts_cache");
                if (!cacheDir.isDirectory() && !cacheDir.mkdirs()) throw new IOException("cannot create " + cacheDir);
                for (String segment : splitForOnlineTts(text)) {
                    if (token != ttsToken.get()) {
                        resolveSuperseded(call);
                        return;
                    }
                    files.add(fetchOnlineTts(cacheDir, segment, tl));
                }
                pruneTtsCache(cacheDir);
            } catch (Exception e) {
                if (call != null) {
                    call.reject("Japanese TTS unavailable: no system voice data and online speech failed (" + e.getMessage() + ")", e);
                }
                return;
            }
            mainHandler.post(() -> {
                if (token != ttsToken.get()) {
                    resolveSuperseded(call);
                    return;
                }
                try {
                    playTtsFiles(files, 0, rate, token);
                    if (call != null) {
                        JSObject out = new JSObject();
                        out.put("ok", true);
                        out.put("engine", "online");
                        call.resolve(out);
                    }
                } catch (Exception e) {
                    stopTtsMediaPlayer();
                    if (call != null) {
                        call.reject("Failed to play online TTS audio: " + e.getMessage(), e);
                    }
                }
            });
        });
    }

    /** Split at sentence / clause punctuation so each request stays under {@link #ONLINE_TTS_MAX_CHARS}. */
    private static List<String> splitForOnlineTts(String text) {
        List<String> out = new ArrayList<>();
        StringBuilder current = new StringBuilder();
        int lastBreak = -1;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            current.append(c);
            if ("。！？!?、，,；;…\n ".indexOf(c) >= 0) lastBreak = current.length();
            if (current.length() >= ONLINE_TTS_MAX_CHARS) {
                int cut = lastBreak > 0 ? lastBreak : current.length();
                String head = current.substring(0, cut).trim();
                if (!head.isEmpty()) out.add(head);
                String rest = current.substring(cut);
                current.setLength(0);
                current.append(rest);
                lastBreak = -1;
            }
        }
        String tail = current.toString().trim();
        if (!tail.isEmpty()) out.add(tail);
        return out;
    }

    /** Cached MP3 for one segment (SHA-256 of language + text); downloads on a cache miss. */
    private static File fetchOnlineTts(File cacheDir, String segment, String tl) throws Exception {
        String key = bytesToHex(MessageDigest.getInstance("SHA-256").digest((tl + "\u0000" + segment).getBytes(StandardCharsets.UTF_8)));
        File mp3 = new File(cacheDir, key + ".mp3");
        if (mp3.isFile() && mp3.length() > 0) {
            //noinspection ResultOfMethodCallIgnored
            mp3.setLastModified(System.currentTimeMillis());
            return mp3;
        }
        String url = ONLINE_TTS_URL + URLEncoder.encode(tl, "UTF-8") + "&q=" + URLEncoder.encode(segment, "UTF-8");
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        File tmp = new File(cacheDir, key + ".part");
        try {
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(10_000);
            conn.setReadTimeout(15_000);
            conn.setRequestProperty("User-Agent", "Mozilla/5.0");
            conn.setRequestProperty("Accept", "audio/mpeg,audio/*;q=0.9,*/*;q=0.5");
            int status = conn.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK) throw new IOException("HTTP " + status);
            long written = 0;
            try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(tmp)) {
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    written += n;
                }
            }
            if (written == 0) throw new IOException("empty audio response");
            if (!tmp.renameTo(mp3)) throw new IOException("cannot write " + mp3);
            return mp3;
        } finally {
            conn.disconnect();
            if (tmp.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        }
    }

    /** Keep the cache bounded (oldest files first). */
    private static void pruneTtsCache(File cacheDir) {
        File[] files = cacheDir.listFiles((dir, name) -> name.endsWith(".mp3"));
        if (files == null || files.length <= TTS_CACHE_MAX_FILES) return;
        Arrays.sort(files, (a, b) -> Long.compare(a.lastModified(), b.lastModified()));
        for (int i = 0; i < files.length - TTS_CACHE_MAX_FILES; i++) {
            //noinspection ResultOfMethodCallIgnored
            files[i].delete();
        }
    }

    /** Main thread: play `files[index..]` back to back using a fresh MediaPlayer per segment. */
    private void playTtsFiles(List<File> files, int index, float rate, int token) throws IOException {
        if (index >= files.size() || token != ttsToken.get()) {
            stopTtsMediaPlayer();
            return;
        }
        stopTtsMediaPlayer();
        MediaPlayer mp = new MediaPlayer();
        ttsMediaPlayer = mp;
        mp.setAudioAttributes(
            new AudioAttributes.Builder()
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .build()
        );
        try (FileInputStream fis = new FileInputStream(files.get(index))) {
            mp.setDataSource(fis.getFD());
        }
        mp.prepare();
        mp.setOnCompletionListener(completed -> {
            if (index + 1 >= files.size() || token != ttsToken.get()) {
                stopTtsMediaPlayer();
                return;
            }
            try {
                playTtsFiles(files, index + 1, rate, token);
            } catch (Exception ignored) {
                stopTtsMediaPlayer();
            }
        });
        mp.setOnErrorListener((errored, what, extra) -> {
            stopTtsMediaPlayer();
            return true;
        });
        mp.start();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && Math.abs(rate - 1.0f) > 0.06f) {
            try {
                mp.setPlaybackParams(mp.getPlaybackParams().setSpeed(rate));
            } catch (Exception ignored) {
                // some decoders reject speed changes; play at 1.0×
            }
        }
    }

    /** Main thread: stop, reset, release and null out the current MediaPlayer. */
    private void stopTtsMediaPlayer() {
        MediaPlayer mp = ttsMediaPlayer;
        ttsMediaPlayer = null;
        if (mp == null) return;
        try {
            mp.setOnCompletionListener(null);
            mp.setOnErrorListener(null);
            if (mp.isPlaying()) mp.stop();
        } catch (Exception ignored) {
            // ignore illegal state
        }
        try {
            mp.reset();
        } catch (Exception ignored) {
            // ignore
        }
        try {
            mp.release();
        } catch (Exception ignored) {
            // ignore
        }
    }

    @Override
    protected void handleOnDestroy() {
        ttsToken.incrementAndGet();
        pendingSpeech = null;
        activeSystemSpeech = null;
        if (tts != null) {
            try {
                tts.stop();
                tts.shutdown();
            } catch (Exception ignored) {
                // ignore
            }
            tts = null;
        }
        stopTtsMediaPlayer();
        ttsInitDone = false;
        ttsInitFailed = false;
        ttsJapaneseSupported = false;
        ttsCurrentLang = null;
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.handleOnDestroy();
    }

    /**
     * Streams a GitHub Release APK into {@code <cacheDir>/updates/kotori-<version>.apk} via
     * atomic unique-{@code .tmp} rename under a single-flight guard, following up to 5 HTTPS
     * redirects on allowlisted GitHub hosts, emitting thread-safe {@code apkDownloadProgress}
     * events, verifying ZIP/APK structure + optional {@code SHA256SUMS.txt} + packageName /
     * versionCode + installed signing certificate match, and launching the system installer on the
     * main thread (or persisting pending resume across backgrounding / Android 11+ permission
     * process death).
     */
    @PluginMethod
    public void downloadAndInstallApk(PluginCall call) {
        final String rawUrl = call.getString("url", "");
        final String version = call.getString("version", "latest");
        final long expectedSize = safeLong(call, "expectedSize", -1L);
        final String sha256SumsUrl = call.getString("sha256SumsUrl");
        final String apkName = call.getString("apkName");
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            call.reject("Missing APK download URL", "invalid-argument");
            return;
        }
        if (!APK_DOWNLOAD_IN_FLIGHT.compareAndSet(false, true)) {
            call.reject("An APK update download is already in progress", "in-progress");
            return;
        }

        final Context appCtx = getContext().getApplicationContext();
        executor.execute(() -> {
            try {
                KotoriDiagLog.shared().record("UPDATE", "downloading APK v=" + version);
                File updatesDir = new File(appCtx.getCacheDir(), "updates");
                ApkUpdaterSupport support = new ApkUpdaterSupport();
                ApkUpdaterSupport.DownloadResult res = support.downloadAndVerifyApk(
                    updatesDir,
                    rawUrl.trim(),
                    version,
                    expectedSize,
                    null,
                    sha256SumsUrl,
                    apkName,
                    tmpFile -> ApkSignatureValidator.validate(appCtx, tmpFile),
                    (downloadedBytes, totalBytes, percent) -> {
                        JSObject progress = new JSObject();
                        progress.put("downloadedBytes", downloadedBytes);
                        progress.put("totalBytes", totalBytes);
                        progress.put("percent", percent);
                        notifyListenersSafe("apkDownloadProgress", progress);
                    }
                );

                mainHandler.post(() -> {
                    try {
                        InstallLaunchOutcome outcome =
                            launchApkInstallerOnMainThread(appCtx, getActivity(), res.apkFile);
                        KotoriDiagLog.shared().record(
                            "UPDATE",
                            "verified APK bytes=" + res.sizeBytes
                                + " launched=" + outcome.installerLaunched
                                + " needsPermission=" + outcome.needsPermission
                                + " pendingResume=" + outcome.pendingResume
                        );
                        JSObject ret = new JSObject();
                        ret.put("filePath", res.apkFile.getAbsolutePath());
                        ret.put("sizeBytes", res.sizeBytes);
                        ret.put("sha256", res.sha256Hex);
                        ret.put("installerLaunched", outcome.installerLaunched);
                        ret.put("installed", outcome.installerLaunched);
                        ret.put("needsPermission", outcome.needsPermission);
                        ret.put("pendingResume", outcome.pendingResume);
                        call.resolve(ret);
                    } catch (Exception e) {
                        KotoriDiagLog.shared().record("UPDATE", "installer launch failed: " + e.getMessage());
                        call.reject("Failed to launch APK installer: " + e.getMessage(), "update-failed", e);
                    }
                });
            } catch (Exception e) {
                KotoriDiagLog.shared().record("UPDATE", "downloadAndInstallApk failed: " + e.getMessage());
                call.reject("APK download failed: " + e.getMessage(), "update-failed", e);
            } finally {
                APK_DOWNLOAD_IN_FLIGHT.set(false);
            }
        });
    }

    /**
     * Re-triggers the Android package installer for an already-downloaded cached APK inside
     * {@code <cacheDir>/updates/}, re-verifying canonical path confinement and signing certs.
     */
    @PluginMethod
    public void installApkFile(PluginCall call) {
        final String filePath = call.getString("filePath", "");
        if (filePath == null || filePath.trim().isEmpty()) {
            call.reject("Missing filePath", "invalid-argument");
            return;
        }
        final Context appCtx = getContext().getApplicationContext();
        executor.execute(() -> {
            try {
                File updatesDir = new File(appCtx.getCacheDir(), "updates");
                File apkFile = ApkUpdaterSupport.resolveSafeCachedApk(updatesDir, filePath);
                if (apkFile == null) {
                    call.reject("APK file not found in updates cache", "not-found");
                    return;
                }
                ApkSignatureValidator.validate(appCtx, apkFile);
                mainHandler.post(() -> {
                    try {
                        InstallLaunchOutcome outcome =
                            launchApkInstallerOnMainThread(appCtx, getActivity(), apkFile);
                        JSObject ret = new JSObject();
                        ret.put("filePath", apkFile.getAbsolutePath());
                        ret.put("sizeBytes", apkFile.length());
                        ret.put("installerLaunched", outcome.installerLaunched);
                        ret.put("installed", outcome.installerLaunched);
                        ret.put("needsPermission", outcome.needsPermission);
                        ret.put("pendingResume", outcome.pendingResume);
                        call.resolve(ret);
                    } catch (Exception e) {
                        KotoriDiagLog.shared().record("UPDATE", "installApkFile launch failed: " + e.getMessage());
                        call.reject("Failed to launch APK installer: " + e.getMessage(), "update-failed", e);
                    }
                });
            } catch (Exception e) {
                KotoriDiagLog.shared().record("UPDATE", "installApkFile failed: " + e.getMessage());
                call.reject("Failed to launch APK installer: " + e.getMessage(), "update-failed", e);
            }
        });
    }

    /**
     * Called from {@code MainActivity.onResume()} so returning from the "Install unknown apps"
     * settings screen (even after Android 11+ permission-change process restart) or returning to
     * foreground after a backgrounded download automatically launches the system installer without
     * blocking the UI thread.
     */
    public static void resumePendingApkInstall(Activity activity) {
        final Context appCtx = activity.getApplicationContext();
        if (!DIRECT_INSTALL.hasPending()) {
            String persisted = readFreshPersistedPendingApk(appCtx);
            if (persisted != null) {
                DIRECT_INSTALL.restorePendingIfEmpty(persisted);
            }
        }
        if (!DIRECT_INSTALL.hasPending()) {
            return;
        }
        boolean canInstall;
        try {
            canInstall = canRequestPackageInstallsCompat(appCtx);
        } catch (Exception e) {
            return;
        }
        final String consumedPath = DIRECT_INSTALL.consumePendingIfReady(
            canInstall,
            path -> new File(path).isFile()
        );
        if (consumedPath == null) {
            if (canInstall) {
                clearPersistedPendingApk(appCtx);
            }
            return;
        }
        clearPersistedPendingApk(appCtx);

        STATIC_IO.execute(() -> {
            try {
                File updatesDir = new File(appCtx.getCacheDir(), "updates");
                File safeFile = ApkUpdaterSupport.resolveSafeCachedApk(updatesDir, consumedPath);
                if (safeFile == null) {
                    emitApkInstallResumed(consumedPath, false, "APK file not found in updates cache");
                    return;
                }
                ApkSignatureValidator.validate(appCtx, safeFile);
                new Handler(Looper.getMainLooper()).post(() -> {
                    if (activity.isFinishing() || activity.isDestroyed()
                        || (activity instanceof MainActivity && !((MainActivity) activity).isActivityResumed())) {
                        // Activity backgrounded again before validation finished: re-queue cleanly
                        DIRECT_INSTALL.queuePending(safeFile.getAbsolutePath());
                        persistPendingApk(appCtx, safeFile.getAbsolutePath());
                        return;
                    }
                    try {
                        startApkInstallerIntent(activity, safeFile);
                        KotoriDiagLog.shared().record("UPDATE", "auto-resumed APK installer on foreground");
                        emitApkInstallResumed(safeFile.getAbsolutePath(), true, null);
                    } catch (Exception e) {
                        KotoriDiagLog.shared().record(
                            "UPDATE",
                            "resumePendingApkInstall start failed: " + e.getMessage()
                        );
                        String err = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                        emitApkInstallResumed(safeFile.getAbsolutePath(), false, err);
                    }
                });
            } catch (Exception e) {
                KotoriDiagLog.shared().record(
                    "UPDATE",
                    "resumePendingApkInstall verify failed: " + e.getMessage()
                );
                String err = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                emitApkInstallResumed(consumedPath, false, err);
            }
        });
    }

    /**
     * Background startup cleanup of orphaned {@code .apk.tmp} files and already-installed cached
     * APKs ({@code versionCode <= installedVersionCode}) while preserving any active pending APK.
     */
    public static void cleanupStaleUpdateFiles(Context context) {
        final Context appCtx = context.getApplicationContext();
        STATIC_IO.execute(() -> {
            if (APK_DOWNLOAD_IN_FLIGHT.get()) {
                return;
            }
            File updatesDir = new File(appCtx.getCacheDir(), "updates");
            if (!updatesDir.isDirectory()) {
                return;
            }
            String pendingInMem = DIRECT_INSTALL.getPendingApkPath();
            String pendingOnDisk = readFreshPersistedPendingApk(appCtx);
            long installedVersionCode = -1L;
            try {
                PackageInfo pi = appCtx.getPackageManager().getPackageInfo(appCtx.getPackageName(), 0);
                installedVersionCode = PackageInfoCompat.getLongVersionCode(pi);
            } catch (Exception ignored) {}

            synchronized (ApkUpdaterSupport.UPDATES_DIR_LOCK) {
                if (APK_DOWNLOAD_IN_FLIGHT.get()) {
                    return;
                }
                File[] files = updatesDir.listFiles();
                if (files == null) return;
                for (File f : files) {
                    if (f == null || !f.isFile()) continue;
                    String path = f.getAbsolutePath();
                    if (path.equals(pendingInMem) || path.equals(pendingOnDisk)) {
                        continue;
                    }
                    String name = f.getName().toLowerCase(Locale.ROOT);
                    if (name.endsWith(".apk.tmp")) {
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                        continue;
                    }
                    if (name.endsWith(".apk") && installedVersionCode > 0) {
                        try {
                            PackageInfo arch = appCtx.getPackageManager().getPackageArchiveInfo(path, 0);
                            if (arch == null
                                || PackageInfoCompat.getLongVersionCode(arch) <= installedVersionCode) {
                                //noinspection ResultOfMethodCallIgnored
                                f.delete();
                            }
                        } catch (Exception ignored) {}
                    }
                }
            }
        });
    }

    private static final class InstallLaunchOutcome {
        final boolean installerLaunched;
        final boolean needsPermission;
        final boolean pendingResume;

        InstallLaunchOutcome(boolean installerLaunched, boolean needsPermission, boolean pendingResume) {
            this.installerLaunched = installerLaunched;
            this.needsPermission = needsPermission;
            this.pendingResume = pendingResume;
        }
    }

    private static InstallLaunchOutcome launchApkInstallerOnMainThread(
        Context appCtx,
        @Nullable Activity activity,
        File apkFile
    ) {
        boolean foregrounded = activity != null
            && !activity.isFinishing()
            && !activity.isDestroyed()
            && (!(activity instanceof MainActivity) || ((MainActivity) activity).isActivityResumed());

        boolean canInstall = canRequestPackageInstallsCompat(appCtx);
        if (!foregrounded) {
            // Avoid silent Android 10+ Background Activity Launch (BAL) drops: queue for onResume.
            DIRECT_INSTALL.queuePending(apkFile.getAbsolutePath());
            persistPendingApk(appCtx, apkFile.getAbsolutePath());
            return new InstallLaunchOutcome(false, !canInstall, true);
        }

        DirectInstallCoordinator.Action action =
            DIRECT_INSTALL.onApkReady(apkFile.getAbsolutePath(), canInstall);
        if (action == DirectInstallCoordinator.Action.REQUEST_PERMISSION) {
            persistPendingApk(appCtx, apkFile.getAbsolutePath());
            try {
                Intent permIntent = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + appCtx.getPackageName())
                );
                try {
                    activity.startActivity(permIntent);
                } catch (ActivityNotFoundException fallbackErr) {
                    Intent fallback = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                    activity.startActivity(fallback);
                }
            } catch (RuntimeException e) {
                DIRECT_INSTALL.clearPending();
                clearPersistedPendingApk(appCtx);
                throw e;
            }
            return new InstallLaunchOutcome(false, true, false);
        }
        clearPersistedPendingApk(appCtx);
        startApkInstallerIntent(activity, apkFile);
        return new InstallLaunchOutcome(true, false, false);
    }

    private static boolean canRequestPackageInstallsCompat(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return true;
        }
        return context.getPackageManager().canRequestPackageInstalls();
    }

    private static void startApkInstallerIntent(Context launchContext, File apkFile) {
        Uri apkUri = FileProvider.getUriForFile(
            launchContext,
            launchContext.getPackageName() + ".fileprovider",
            apkFile
        );
        Intent installIntent = new Intent(Intent.ACTION_VIEW);
        installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
        int flags = Intent.FLAG_GRANT_READ_URI_PERMISSION;
        if (!(launchContext instanceof Activity)) {
            flags |= Intent.FLAG_ACTIVITY_NEW_TASK;
        }
        installIntent.addFlags(flags);
        launchContext.startActivity(installIntent);
    }

    private void notifyListenersSafe(String eventName, JSObject payload) {
        if (getBridge() != null) {
            getBridge().execute(() -> {
                try {
                    notifyListeners(eventName, payload);
                } catch (Throwable ignored) {}
            });
        }
    }

    private static void emitApkInstallResumed(
        String filePath,
        boolean installerLaunched,
        @Nullable String error
    ) {
        KotoriTorrentPlugin plugin = activeInstance;
        if (plugin == null) return;
        JSObject ev = new JSObject();
        ev.put("filePath", filePath);
        ev.put("installerLaunched", installerLaunched);
        ev.put("installed", installerLaunched);
        if (error != null && !error.isEmpty()) {
            ev.put("error", error);
        }
        plugin.notifyListenersSafe("apkInstallResumed", ev);
    }

    private static void persistPendingApk(Context appCtx, String apkPath) {
        appCtx.getSharedPreferences(UPDATER_PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_PENDING_APK_PATH, apkPath)
            .putLong(KEY_PENDING_APK_SAVED_AT, System.currentTimeMillis())
            .apply();
    }

    @Nullable
    private static String readFreshPersistedPendingApk(Context appCtx) {
        SharedPreferences prefs = appCtx.getSharedPreferences(UPDATER_PREFS, Context.MODE_PRIVATE);
        String path = prefs.getString(KEY_PENDING_APK_PATH, null);
        long savedAt = prefs.getLong(KEY_PENDING_APK_SAVED_AT, 0L);
        if (path == null || path.trim().isEmpty()) {
            return null;
        }
        long age = System.currentTimeMillis() - savedAt;
        if (age < 0L || age > PENDING_APK_TTL_MS) {
            clearPersistedPendingApk(appCtx);
            return null;
        }
        return path;
    }

    private static void clearPersistedPendingApk(Context appCtx) {
        appCtx.getSharedPreferences(UPDATER_PREFS, Context.MODE_PRIVATE)
            .edit()
            .remove(KEY_PENDING_APK_PATH)
            .remove(KEY_PENDING_APK_SAVED_AT)
            .apply();
    }

    private static long safeLong(PluginCall call, String key, long fallback) {
        JSONObject data = call.getData();
        if (data == null || !data.has(key) || data.isNull(key)) return fallback;
        Object raw = data.opt(key);
        if (raw instanceof Number) {
            return ((Number) raw).longValue();
        }
        if (raw instanceof String) {
            try {
                return Math.round(Double.parseDouble(((String) raw).trim()));
            } catch (NumberFormatException ignored) {
                return fallback;
            }
        }
        try {
            return data.getLong(key);
        } catch (JSONException e) {
            return fallback;
        }
    }

    @PluginMethod
    public void startTorrent(PluginCall call) {
        String taskId = call.getString("taskId");
        if (taskId == null || taskId.isEmpty()) {
            call.reject("taskId is required");
            return;
        }
        String infoHashHex = call.getString("infoHash", "");
        String magnet = call.getString("magnet", "");
        String torrentUrl = call.getString("torrentUrl", "");
        String rawTargetDir = call.getString("targetDir", "");
        File filesDir = getContext().getFilesDir();
        File safeTargetDir = KotoriFileAccessGuard.resolveStrictChild(filesDir, rawTargetDir);
        if (safeTargetDir == null) {
            call.reject("targetDir must be a subdirectory inside Kotori data root");
            return;
        }
        String targetDir = safeTargetDir.getAbsolutePath();
        int maxPeers = Math.max(4, Math.min(60, call.getInt("maxPeers", 30)));
        JSArray fileIndexesArr = call.getArray("fileIndexes");
        Set<Integer> selectedIndexes = parseIndexArray(fileIndexesArr);

        TorrentSession existing = sessions.remove(taskId);
        if (existing != null) {
            existing.stop("restart");
        }

        TorrentSession session = new TorrentSession(
            taskId,
            infoHashHex,
            magnet,
            torrentUrl,
            filesDir,
            targetDir,
            maxPeers,
            selectedIndexes
        );
        sessions.put(taskId, session);
        KotoriDiagLog.shared().record("TORRENT", "start taskId=" + taskId + " maxPeers=" + maxPeers);
        session.start();
        call.resolve();
    }

    @PluginMethod
    public void pauseTorrent(PluginCall call) {
        String taskId = call.getString("taskId");
        TorrentSession session = taskId != null ? sessions.remove(taskId) : null;
        if (session != null) {
            KotoriDiagLog.shared().record("TORRENT", "pause taskId=" + taskId);
            session.stop("pause");
        }
        call.resolve();
    }

    @PluginMethod
    public void cancelTorrent(PluginCall call) {
        String taskId = call.getString("taskId");
        boolean deleteFiles = Boolean.TRUE.equals(call.getBoolean("deleteFiles", true));
        TorrentSession session = taskId != null ? sessions.remove(taskId) : null;
        if (session != null) {
            KotoriDiagLog.shared().record("TORRENT", "cancel taskId=" + taskId + " deleteFiles=" + deleteFiles);
            session.stop("cancel");
            if (deleteFiles) {
                KotoriFileAccessGuard.deleteRecursiveSymlinkSafe(
                    session.filesDir,
                    new File(session.targetDir)
                );
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void selectFiles(PluginCall call) {
        String taskId = call.getString("taskId");
        JSArray arr = call.getArray("fileIndexes");
        TorrentSession session = taskId != null ? sessions.get(taskId) : null;
        if (session == null) {
            call.reject("Torrent session not active: " + taskId);
            return;
        }
        Set<Integer> indices = parseIndexArray(arr);
        JSObject out = session.updateSelectedFiles(indices);
        call.resolve(out);
    }

    private static Set<Integer> parseIndexArray(JSArray arr) {
        if (arr == null) return null;
        Set<Integer> set = new LinkedHashSet<>();
        for (int i = 0; i < arr.length(); i++) {
            try {
                set.add(arr.getInt(i));
            } catch (JSONException ignored) {}
        }
        return set;
    }

    private final class TorrentSession {
        final String taskId;
        String infoHashHex;
        byte[] infoHashBytes;
        final String magnet;
        final String torrentUrl;
        final File filesDir;
        final String targetDir;
        final int maxPeers;
        volatile Set<Integer> selectedFiles;

        final AtomicBoolean stopped = new AtomicBoolean(false);
        volatile String stopReason = "";
        final Set<String> trackers = Collections.synchronizedSet(new LinkedHashSet<>());
        final Set<String> activePeers = ConcurrentHashMap.newKeySet();
        final Set<Socket> openSockets = ConcurrentHashMap.newKeySet();

        volatile TorrentMeta meta;
        final AtomicLong downloadedBytes = new AtomicLong(0);
        final AtomicLong windowBytes = new AtomicLong(0);

        TorrentSession(
            String taskId,
            String infoHashHex,
            String magnet,
            String torrentUrl,
            File filesDir,
            String targetDir,
            int maxPeers,
            Set<Integer> selectedFiles
        ) {
            this.taskId = taskId;
            this.infoHashHex = infoHashHex != null ? infoHashHex.toLowerCase(Locale.ROOT) : "";
            this.magnet = magnet != null ? magnet : "";
            this.torrentUrl = torrentUrl != null ? torrentUrl : "";
            this.filesDir = filesDir;
            this.targetDir = targetDir;
            this.maxPeers = maxPeers;
            this.selectedFiles = selectedFiles;
            Collections.addAll(this.trackers, DEFAULT_TRACKERS);
            parseMagnetInto(this.magnet);
            if (this.infoHashHex.length() == 40) {
                this.infoHashBytes = hexToBytes(this.infoHashHex);
            }
        }

        void parseMagnetInto(String uri) {
            if (uri == null || !uri.startsWith("magnet:?")) return;
            String query = uri.substring("magnet:?".length());
            for (String part : query.split("&")) {
                int eq = part.indexOf('=');
                if (eq <= 0) continue;
                String k = part.substring(0, eq);
                String v;
                try {
                    v = URLDecoder.decode(part.substring(eq + 1), StandardCharsets.UTF_8.name());
                } catch (Exception ignored) {
                    continue;
                }
                if ("xt".equals(k) && v.startsWith("urn:btih:")) {
                    String hash = v.substring("urn:btih:".length()).trim();
                    if (hash.length() == 40) {
                        this.infoHashHex = hash.toLowerCase(Locale.ROOT);
                    }
                } else if ("tr".equals(k) && !v.isEmpty()) {
                    this.trackers.add(v);
                }
            }
        }

        void start() {
            executor.submit(this::runLoop);
        }

        void stop(String reason) {
            stopReason = reason;
            if (stopped.compareAndSet(false, true)) {
                for (Socket s : openSockets) {
                    try {
                        s.close();
                    } catch (IOException ignored) {}
                }
                openSockets.clear();
            }
        }

        synchronized JSObject updateSelectedFiles(Set<Integer> indices) {
            this.selectedFiles = indices;
            TorrentMeta m = this.meta;
            if (m != null) {
                m.applySelection(indices);
            }
            return buildEvent("downloading", null);
        }

        private void runLoop() {
            try {
                emitStatus("resolving", null);
                TorrentMeta resolved = resolveMeta();
                if (stopped.get()) return;
                if (resolved == null) {
                    emitStatus("failed", "Could not resolve torrent metadata (no peers or .torrent unavailable)");
                    return;
                }
                this.meta = resolved;
                if (this.selectedFiles != null) {
                    resolved.applySelection(this.selectedFiles);
                }
                resolved.prepareFiles(filesDir, new File(targetDir), downloadedBytes);
                if (resolved.isComplete()) {
                    emitStatus("completed", null);
                    sessions.remove(taskId);
                    return;
                }
                emitStatus("downloading", null);

                // Launch periodic progress reporter & tracker announcer
                long[] lastReportTime = new long[] { System.currentTimeMillis() };
                long[] currentSpeed = new long[] { 0 };

                while (!stopped.get() && !resolved.isComplete()) {
                    List<InetSocketAddress> peers = announceAllTrackers(resolved.totalSelectedBytes() - downloadedBytes.get());
                    if (stopped.get()) break;
                    for (InetSocketAddress addr : peers) {
                        if (stopped.get() || resolved.isComplete()) break;
                        String key = addr.getHostString() + ":" + addr.getPort();
                        if (activePeers.size() >= maxPeers || !activePeers.add(key)) continue;
                        executor.submit(() -> {
                            try {
                                runPeer(addr, resolved);
                            } finally {
                                activePeers.remove(key);
                            }
                        });
                    }

                    // Wait up to 15s before next tracker cycle, emitting progress every 500ms
                    for (int tick = 0; tick < 30 && !stopped.get() && !resolved.isComplete(); tick++) {
                        Thread.sleep(500);
                        long now = System.currentTimeMillis();
                        long elapsed = now - lastReportTime[0];
                        if (elapsed >= 1000) {
                            long bytes = windowBytes.getAndSet(0);
                            currentSpeed[0] = (bytes * 1000L) / elapsed;
                            lastReportTime[0] = now;
                        }
                        notifyListeners("torrentProgress", buildEvent("downloading", null, currentSpeed[0]));
                    }
                }

                if (!stopped.get() && resolved.isComplete()) {
                    emitStatus("completed", null);
                    sessions.remove(taskId);
                }
            } catch (Exception e) {
                if (!stopped.get()) {
                    emitStatus("failed", e.getMessage() != null ? e.getMessage() : e.toString());
                    sessions.remove(taskId);
                }
            }
        }

        private TorrentMeta resolveMeta() throws Exception {
            if (!torrentUrl.isEmpty() && (torrentUrl.startsWith("http://") || torrentUrl.startsWith("https://"))) {
                try {
                    byte[] bytes = httpGetBytes(torrentUrl, 25000);
                    TorrentMeta parsed = TorrentMeta.fromTorrentFile(bytes, trackers);
                    this.infoHashBytes = parsed.infoHash;
                    this.infoHashHex = bytesToHex(parsed.infoHash);
                    return parsed;
                } catch (Exception e) {
                    if (infoHashBytes == null) throw e;
                }
            }
            if (infoHashBytes == null) {
                throw new IOException("Missing valid torrentUrl or 40-char hex infoHash");
            }
            // Resolve metadata via BEP 9 ut_metadata from peers
            for (int round = 0; round < 4 && !stopped.get(); round++) {
                List<InetSocketAddress> peers = announceAllTrackers(16384);
                AtomicInteger idx = new AtomicInteger(0);
                List<TorrentMeta> found = Collections.synchronizedList(new ArrayList<>());
                int workers = Math.min(12, peers.size());
                Thread[] threads = new Thread[workers];
                for (int w = 0; w < workers; w++) {
                    threads[w] = new Thread(() -> {
                        while (!stopped.get() && found.isEmpty()) {
                            int i = idx.getAndIncrement();
                            if (i >= peers.size()) break;
                            TorrentMeta m = tryFetchMetadataFromPeer(peers.get(i));
                            if (m != null) {
                                found.add(m);
                                break;
                            }
                        }
                    });
                    threads[w].start();
                }
                for (Thread t : threads) {
                    t.join(12000);
                }
                if (!found.isEmpty()) return found.get(0);
            }
            return null;
        }

        private TorrentMeta tryFetchMetadataFromPeer(InetSocketAddress addr) {
            try (Socket socket = new Socket()) {
                openSockets.add(socket);
                socket.connect(addr, 6000);
                socket.setSoTimeout(10000);
                socket.setTcpNoDelay(true);
                DataOutputStream out = new DataOutputStream(socket.getOutputStream());
                DataInputStream in = new DataInputStream(socket.getInputStream());

                // Send handshake with BEP 10 extension bit (reserved[5] |= 0x10)
                out.writeByte(19);
                out.write("BitTorrent protocol".getBytes(StandardCharsets.US_ASCII));
                byte[] reserved = new byte[8];
                reserved[5] = 0x10;
                out.write(reserved);
                out.write(infoHashBytes);
                out.write(peerId);
                out.flush();

                int pstrlen = in.readUnsignedByte();
                if (pstrlen != 19) return null;
                byte[] pstr = new byte[19];
                in.readFully(pstr);
                byte[] peerRes = new byte[8];
                in.readFully(peerRes);
                byte[] peerHash = new byte[20];
                in.readFully(peerHash);
                if (!Arrays.equals(peerHash, infoHashBytes)) return null;
                byte[] remotePeerId = new byte[20];
                in.readFully(remotePeerId);
                if ((peerRes[5] & 0x10) == 0) return null;

                // Send extended handshake: d1:md11:ut_metadatai1eee
                byte[] extHandshake = "d1:md11:ut_metadatai1eee".getBytes(StandardCharsets.US_ASCII);
                sendExtended(out, 0, extHandshake);

                int peerUtMetadataId = -1;
                int metadataSize = -1;
                byte[][] metaPieces = null;
                int receivedPieces = 0;

                long deadline = System.currentTimeMillis() + 12000;
                while (System.currentTimeMillis() < deadline && !stopped.get()) {
                    int len = in.readInt();
                    if (len == 0) continue;
                    if (len < 0 || len > 2 * 1024 * 1024) return null;
                    int id = in.readUnsignedByte();
                    byte[] payload = new byte[len - 1];
                    in.readFully(payload);
                    if (id != 20 || payload.length < 1) continue;
                    int extId = payload[0] & 0xFF;
                    byte[] body = Arrays.copyOfRange(payload, 1, payload.length);
                    if (extId == 0) {
                        Bencode.Result dec = Bencode.decode(body, 0);
                        Map<String, Object> dict = Bencode.asMap(dec.value);
                        Map<String, Object> m = Bencode.asMap(dict.get("m"));
                        if (m != null && m.get("ut_metadata") instanceof Number) {
                            peerUtMetadataId = ((Number) m.get("ut_metadata")).intValue();
                        }
                        if (dict.get("metadata_size") instanceof Number) {
                            metadataSize = ((Number) dict.get("metadata_size")).intValue();
                        }
                        if (peerUtMetadataId > 0 && metadataSize > 0 && metadataSize <= 8 * 1024 * 1024) {
                            int numPieces = (metadataSize + BLOCK_SIZE - 1) / BLOCK_SIZE;
                            metaPieces = new byte[numPieces][];
                            for (int p = 0; p < numPieces; p++) {
                                String req = "d8:msg_typei0e5:piecei" + p + "ee";
                                sendExtended(out, peerUtMetadataId, req.getBytes(StandardCharsets.US_ASCII));
                            }
                        }
                    } else if (extId == 1 && metaPieces != null) {
                        Bencode.Result header = Bencode.decode(body, 0);
                        Map<String, Object> hmap = Bencode.asMap(header.value);
                        int msgType = hmap.get("msg_type") instanceof Number ? ((Number) hmap.get("msg_type")).intValue() : -1;
                        int piece = hmap.get("piece") instanceof Number ? ((Number) hmap.get("piece")).intValue() : -1;
                        if (msgType == 1 && piece >= 0 && piece < metaPieces.length && metaPieces[piece] == null) {
                            metaPieces[piece] = Arrays.copyOfRange(body, header.nextIndex, body.length);
                            receivedPieces++;
                            if (receivedPieces == metaPieces.length) {
                                ByteArrayOutputStream bos = new ByteArrayOutputStream(metadataSize);
                                for (byte[] mp : metaPieces) bos.write(mp);
                                byte[] rawInfo = bos.toByteArray();
                                byte[] sha = sha1(rawInfo);
                                if (Arrays.equals(sha, infoHashBytes)) {
                                    return TorrentMeta.fromInfoBytes(rawInfo, infoHashBytes);
                                }
                                return null;
                            }
                        }
                    }
                }
            } catch (Exception ignored) {
            }
            return null;
        }

        private void sendExtended(DataOutputStream out, int extId, byte[] body) throws IOException {
            out.writeInt(2 + body.length);
            out.writeByte(20);
            out.writeByte(extId);
            out.write(body);
            out.flush();
        }

        private void runPeer(InetSocketAddress addr, TorrentMeta m) {
            int currentPiece = -1;
            try (Socket socket = new Socket()) {
                openSockets.add(socket);
                socket.connect(addr, 7000);
                socket.setSoTimeout(25000);
                socket.setTcpNoDelay(true);
                DataOutputStream out = new DataOutputStream(socket.getOutputStream());
                DataInputStream in = new DataInputStream(socket.getInputStream());

                out.writeByte(19);
                out.write("BitTorrent protocol".getBytes(StandardCharsets.US_ASCII));
                out.write(new byte[8]);
                out.write(infoHashBytes);
                out.write(peerId);
                out.flush();

                int pstrlen = in.readUnsignedByte();
                if (pstrlen != 19) return;
                byte[] pstr = new byte[19];
                in.readFully(pstr);
                in.skipBytes(8);
                byte[] peerHash = new byte[20];
                in.readFully(peerHash);
                if (!Arrays.equals(peerHash, infoHashBytes)) return;
                byte[] remoteId = new byte[20];
                in.readFully(remoteId);

                // Send interested (id = 2)
                out.writeInt(1);
                out.writeByte(2);
                out.flush();

                BitSet peerHas = new BitSet(m.numPieces);
                boolean choked = true;
                byte[] pieceBuf = null;
                int pieceLen = 0;
                int nextOffset = 0;
                int receivedBytes = 0;
                int inflight = 0;

                while (!stopped.get() && !m.isComplete()) {
                    if (!choked && currentPiece < 0) {
                        currentPiece = m.claimNextPiece(peerHas);
                        if (currentPiece >= 0) {
                            pieceLen = m.pieceSize(currentPiece);
                            pieceBuf = new byte[pieceLen];
                            nextOffset = 0;
                            receivedBytes = 0;
                            inflight = 0;
                        }
                    }
                    while (!choked && currentPiece >= 0 && inflight < MAX_INFLIGHT && nextOffset < pieceLen) {
                        int reqLen = Math.min(BLOCK_SIZE, pieceLen - nextOffset);
                        out.writeInt(13);
                        out.writeByte(6);
                        out.writeInt(currentPiece);
                        out.writeInt(nextOffset);
                        out.writeInt(reqLen);
                        nextOffset += reqLen;
                        inflight++;
                    }
                    out.flush();

                    int msgLen = in.readInt();
                    if (msgLen == 0) continue;
                    if (msgLen < 0 || msgLen > 4 * 1024 * 1024) break;
                    int msgId = in.readUnsignedByte();
                    if (msgId == 0) {
                        choked = true;
                        if (currentPiece >= 0) {
                            m.releasePiece(currentPiece);
                            currentPiece = -1;
                        }
                    } else if (msgId == 1) {
                        choked = false;
                    } else if (msgId == 4) {
                        int pieceIdx = in.readInt();
                        if (pieceIdx >= 0 && pieceIdx < m.numPieces) peerHas.set(pieceIdx);
                    } else if (msgId == 5) {
                        byte[] bf = new byte[msgLen - 1];
                        in.readFully(bf);
                        for (int i = 0; i < m.numPieces; i++) {
                            int byteIdx = i >> 3;
                            int bitIdx = 7 - (i & 7);
                            if (byteIdx < bf.length && ((bf[byteIdx] >> bitIdx) & 1) != 0) {
                                peerHas.set(i);
                            }
                        }
                    } else if (msgId == 7) {
                        int idx = in.readInt();
                        int begin = in.readInt();
                        int blockLen = msgLen - 9;
                        if (idx == currentPiece && pieceBuf != null && begin >= 0 && begin + blockLen <= pieceBuf.length) {
                            in.readFully(pieceBuf, begin, blockLen);
                            receivedBytes += blockLen;
                            if (inflight > 0) inflight--;
                            if (receivedBytes >= pieceLen) {
                                if (m.verifyAndWritePiece(currentPiece, pieceBuf, downloadedBytes, windowBytes)) {
                                    currentPiece = -1;
                                    pieceBuf = null;
                                } else {
                                    m.releasePiece(currentPiece);
                                    currentPiece = -1;
                                    break;
                                }
                            }
                        } else {
                            skipFully(in, blockLen);
                        }
                    } else {
                        skipFully(in, msgLen - 1);
                    }
                }
            } catch (EOFException ignored) {
            } catch (Exception ignored) {
            } finally {
                if (currentPiece >= 0) {
                    m.releasePiece(currentPiece);
                }
            }
        }

        private List<InetSocketAddress> announceAllTrackers(long left) {
            Set<InetSocketAddress> found = ConcurrentHashMap.newKeySet();
            List<String> list;
            synchronized (trackers) {
                list = new ArrayList<>(trackers);
            }
            List<Thread> threads = new ArrayList<>();
            for (String tr : list) {
                Thread t = new Thread(() -> {
                    try {
                        if (tr.startsWith("http://") || tr.startsWith("https://")) {
                            found.addAll(announceHttp(tr, left));
                        } else if (tr.startsWith("udp://")) {
                            found.addAll(announceUdp(tr, left));
                        }
                    } catch (Exception ignored) {}
                });
                t.start();
                threads.add(t);
            }
            for (Thread t : threads) {
                try {
                    t.join(5000);
                } catch (InterruptedException ignored) {}
            }
            return new ArrayList<>(found);
        }

        private List<InetSocketAddress> announceHttp(String trackerUrl, long left) throws Exception {
            String sep = trackerUrl.contains("?") ? "&" : "?";
            String fullUrl = trackerUrl + sep
                + "info_hash=" + urlEncodeBytes(infoHashBytes)
                + "&peer_id=" + urlEncodeBytes(peerId)
                + "&port=6881&uploaded=0&downloaded=" + downloadedBytes.get()
                + "&left=" + Math.max(0L, left)
                + "&compact=1&numwant=50";
            byte[] resp = httpGetBytes(fullUrl, 6000);
            Bencode.Result dec = Bencode.decode(resp, 0);
            Map<String, Object> dict = Bencode.asMap(dec.value);
            if (dict == null) return Collections.emptyList();
            Object peersObj = dict.get("peers");
            if (peersObj instanceof byte[]) {
                return parseCompactPeers((byte[]) peersObj, 0);
            }
            return Collections.emptyList();
        }

        private List<InetSocketAddress> announceUdp(String trackerUrl, long left) throws Exception {
            URI uri = new URI(trackerUrl);
            String host = uri.getHost();
            int port = uri.getPort();
            if (host == null || port <= 0) return Collections.emptyList();
            try (DatagramSocket sock = new DatagramSocket()) {
                sock.setSoTimeout(4000);
                InetAddress addr = InetAddress.getByName(host);
                SecureRandom rng = new SecureRandom();
                int tid = rng.nextInt();

                ByteBuffer connectReq = ByteBuffer.allocate(16);
                connectReq.putLong(0x41727101980L);
                connectReq.putInt(0);
                connectReq.putInt(tid);
                byte[] reqBytes = connectReq.array();
                sock.send(new DatagramPacket(reqBytes, reqBytes.length, addr, port));

                byte[] connectResp = new byte[16];
                DatagramPacket respPkt = new DatagramPacket(connectResp, connectResp.length);
                sock.receive(respPkt);
                if (respPkt.getLength() < 16) return Collections.emptyList();
                ByteBuffer cb = ByteBuffer.wrap(connectResp);
                if (cb.getInt() != 0 || cb.getInt() != tid) return Collections.emptyList();
                long connId = cb.getLong();

                int annTid = rng.nextInt();
                ByteBuffer annReq = ByteBuffer.allocate(98);
                annReq.putLong(connId);
                annReq.putInt(1);
                annReq.putInt(annTid);
                annReq.put(infoHashBytes);
                annReq.put(peerId);
                annReq.putLong(downloadedBytes.get());
                annReq.putLong(Math.max(0L, left));
                annReq.putLong(0L);
                annReq.putInt(0);
                annReq.putInt(0);
                annReq.putInt(rng.nextInt());
                annReq.putInt(50);
                annReq.putShort((short) 6881);
                byte[] annBytes = annReq.array();
                sock.send(new DatagramPacket(annBytes, annBytes.length, addr, port));

                byte[] annResp = new byte[1024];
                DatagramPacket annPkt = new DatagramPacket(annResp, annResp.length);
                sock.receive(annPkt);
                if (annPkt.getLength() < 20) return Collections.emptyList();
                ByteBuffer ab = ByteBuffer.wrap(annResp, 0, annPkt.getLength());
                if (ab.getInt() != 1 || ab.getInt() != annTid) return Collections.emptyList();
                return parseCompactPeers(Arrays.copyOfRange(annResp, 20, annPkt.getLength()), 0);
            }
        }

        private void emitStatus(String status, String error) {
            notifyListeners("torrentProgress", buildEvent(status, error, 0));
        }

        private JSObject buildEvent(String status, String error) {
            return buildEvent(status, error, 0);
        }

        private JSObject buildEvent(String status, String error, long speedBps) {
            JSObject obj = new JSObject();
            obj.put("taskId", taskId);
            obj.put("status", status);
            long dl = downloadedBytes.get();
            TorrentMeta m = this.meta;
            long total = m != null ? m.totalSelectedBytes() : 0L;
            obj.put("downloadedBytes", dl);
            if (total > 0) {
                obj.put("totalBytes", total);
                obj.put("progress", Math.min(1.0, (double) dl / (double) total));
                if (speedBps > 0 && dl < total) {
                    obj.put("etaMs", ((total - dl) * 1000L) / speedBps);
                }
            } else {
                obj.put("progress", "completed".equals(status) ? 1.0 : 0.0);
            }
            obj.put("speedBps", speedBps);
            obj.put("peers", activePeers.size());
            if (error != null) {
                obj.put("error", error);
            }
            if (m != null) {
                JSArray filesArr = new JSArray();
                for (TorrentFileEntry f : m.files) {
                    JSObject fo = new JSObject();
                    fo.put("index", f.index);
                    fo.put("path", new File(targetDir, f.relativePath).getAbsolutePath());
                    fo.put("sizeBytes", f.length);
                    fo.put("downloadedBytes", f.downloaded.get());
                    fo.put("selected", f.selected);
                    filesArr.put(fo);
                }
                obj.put("files", filesArr);
            }
            return obj;
        }
    }

    private static final class TorrentFileEntry {
        final int index;
        final String relativePath;
        final long offset;
        final long length;
        volatile boolean selected = true;
        final AtomicLong downloaded = new AtomicLong(0);
        File diskFile;

        TorrentFileEntry(int index, String relativePath, long offset, long length) {
            this.index = index;
            this.relativePath = relativePath;
            this.offset = offset;
            this.length = length;
        }
    }

    private static final class TorrentMeta {
        final byte[] infoHash;
        final String name;
        final int pieceLength;
        final int numPieces;
        final byte[] piecesHashes;
        final long totalLength;
        final List<TorrentFileEntry> files;
        final BitSet completedPieces;
        final BitSet inflightPieces;
        final BitSet wantedPieces;
        final List<Integer> priorityOrder;
        private File confinementFilesDir;
        private File confinementBaseDir;

        private TorrentMeta(
            byte[] infoHash,
            String name,
            int pieceLength,
            byte[] piecesHashes,
            long totalLength,
            List<TorrentFileEntry> files
        ) {
            this.infoHash = infoHash;
            this.name = name;
            this.pieceLength = pieceLength;
            this.piecesHashes = piecesHashes;
            this.numPieces = piecesHashes.length / 20;
            this.totalLength = totalLength;
            this.files = files;
            this.completedPieces = new BitSet(this.numPieces);
            this.inflightPieces = new BitSet(this.numPieces);
            this.wantedPieces = new BitSet(this.numPieces);
            this.wantedPieces.set(0, this.numPieces);
            this.priorityOrder = new ArrayList<>(this.numPieces);
            if (this.numPieces > 0) {
                this.priorityOrder.add(0);
                if (this.numPieces > 1) this.priorityOrder.add(this.numPieces - 1);
                for (int i = 1; i < this.numPieces - 1; i++) this.priorityOrder.add(i);
            }
        }

        static TorrentMeta fromTorrentFile(byte[] torrentBytes, Set<String> trackersOut) throws IOException {
            Bencode.Result res = Bencode.decode(torrentBytes, 0);
            Map<String, Object> root = Bencode.asMap(res.value);
            if (root == null) throw new IOException("Invalid .torrent file");
            String announce = Bencode.asString(root.get("announce"));
            if (announce != null && !announce.isEmpty()) trackersOut.add(announce);
            Object annList = root.get("announce-list");
            if (annList instanceof List) {
                for (Object tier : (List<?>) annList) {
                    if (tier instanceof List) {
                        for (Object u : (List<?>) tier) {
                            String s = Bencode.asString(u);
                            if (s != null && !s.isEmpty()) trackersOut.add(s);
                        }
                    }
                }
            }
            int[] span = Bencode.findInfoSpan(torrentBytes);
            if (span == null) throw new IOException("Missing info dictionary in .torrent");
            byte[] rawInfo = Arrays.copyOfRange(torrentBytes, span[0], span[1]);
            byte[] infoHash = sha1(rawInfo);
            return fromInfoBytes(rawInfo, infoHash);
        }

        static TorrentMeta fromInfoBytes(byte[] rawInfo, byte[] infoHash) throws IOException {
            Bencode.Result res = Bencode.decode(rawInfo, 0);
            Map<String, Object> info = Bencode.asMap(res.value);
            if (info == null) throw new IOException("Invalid info dictionary");
            String name = Bencode.asString(info.get("name.utf-8"));
            if (name == null || name.isEmpty()) name = Bencode.asString(info.get("name"));
            if (name == null || name.isEmpty()) name = "download";
            name = sanitizeSegment(name);
            int pieceLen = info.get("piece length") instanceof Number ? ((Number) info.get("piece length")).intValue() : 0;
            byte[] pieces = info.get("pieces") instanceof byte[] ? (byte[]) info.get("pieces") : null;
            if (pieceLen <= 0 || pieces == null || pieces.length % 20 != 0) {
                throw new IOException("Invalid piece length or pieces hash table");
            }
            List<TorrentFileEntry> files = new ArrayList<>();
            long offset = 0;
            Object filesObj = info.get("files");
            if (filesObj instanceof List) {
                int idx = 0;
                for (Object item : (List<?>) filesObj) {
                    Map<String, Object> fm = Bencode.asMap(item);
                    if (fm == null) continue;
                    long len = fm.get("length") instanceof Number ? ((Number) fm.get("length")).longValue() : 0L;
                    Object rawPath = fm.get("path.utf-8") instanceof List ? fm.get("path.utf-8") : fm.get("path");
                    List<?> pathList = rawPath instanceof List ? (List<?>) rawPath : Collections.emptyList();
                    StringBuilder sb = new StringBuilder(name);
                    for (Object seg : pathList) {
                        String s = Bencode.asString(seg);
                        if (s != null && !s.isEmpty()) {
                            sb.append('/').append(sanitizeSegment(s));
                        }
                    }
                    files.add(new TorrentFileEntry(idx++, sb.toString(), offset, len));
                    offset += len;
                }
            } else {
                long len = info.get("length") instanceof Number ? ((Number) info.get("length")).longValue() : 0L;
                files.add(new TorrentFileEntry(0, name, 0L, len));
                offset = len;
            }
            return new TorrentMeta(infoHash, name, pieceLen, pieces, offset, files);
        }

        private static String sanitizeSegment(String s) {
            String cleaned = s.replaceAll("[\\\\/:*?\"<>|\\x00-\\x1F]", "_").trim();
            return cleaned.isEmpty() || ".".equals(cleaned) || "..".equals(cleaned) ? "_" : cleaned;
        }

        synchronized void applySelection(Set<Integer> indices) {
            if (indices == null) return;
            wantedPieces.clear();
            for (TorrentFileEntry f : files) {
                f.selected = indices.contains(f.index);
                if (f.selected && f.length > 0) {
                    int firstPiece = (int) (f.offset / pieceLength);
                    int lastPiece = (int) ((f.offset + f.length - 1) / pieceLength);
                    wantedPieces.set(firstPiece, Math.min(numPieces, lastPiece + 1));
                }
            }
        }

        synchronized long totalSelectedBytes() {
            long sum = 0;
            for (TorrentFileEntry f : files) {
                if (f.selected) sum += f.length;
            }
            return sum;
        }

        synchronized boolean isComplete() {
            for (int i = wantedPieces.nextSetBit(0); i >= 0; i = wantedPieces.nextSetBit(i + 1)) {
                if (!completedPieces.get(i)) return false;
            }
            return true;
        }

        int pieceSize(int index) {
            if (index < numPieces - 1) return pieceLength;
            long rem = totalLength - ((long) index * pieceLength);
            return (int) rem;
        }

        void prepareFiles(File filesDir, File baseDir, AtomicLong totalDownloaded) throws IOException {
            File safeBaseDir =
                KotoriFileAccessGuard.resolveStrictChild(filesDir, baseDir.getAbsolutePath());
            if (safeBaseDir == null) {
                throw new SecurityException("Torrent targetDir is outside allowed data root");
            }
            this.confinementFilesDir = filesDir;
            this.confinementBaseDir = safeBaseDir;
            for (TorrentFileEntry f : files) {
                File safeOutput = KotoriFileAccessGuard.resolveTorrentOutputFile(
                    filesDir, safeBaseDir, f.relativePath
                );
                if (safeOutput == null) {
                    throw new SecurityException("Torrent file path escapes allowed root: " + f.relativePath);
                }
                f.diskFile = safeOutput;
                File parent = safeOutput.getParentFile();
                if (parent != null && !parent.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    parent.mkdirs();
                }
            }
            // Verify any already-downloaded pieces on disk for seamless resume
            for (int p = 0; p < numPieces; p++) {
                byte[] existing = readPieceFromDisk(p);
                if (existing != null && verifyPieceHash(p, existing)) {
                    synchronized (this) {
                        completedPieces.set(p);
                    }
                    accountPieceBytes(p, totalDownloaded, null);
                }
            }
        }

        private byte[] readPieceFromDisk(int pieceIdx) {
            int size = pieceSize(pieceIdx);
            byte[] buf = new byte[size];
            long pieceStart = (long) pieceIdx * pieceLength;
            long pieceEnd = pieceStart + size;
            try {
                for (TorrentFileEntry f : files) {
                    long fStart = f.offset;
                    long fEnd = fStart + f.length;
                    if (fEnd <= pieceStart || fStart >= pieceEnd) continue;
                    if (f.diskFile == null || !f.diskFile.exists()) return null;
                    long overlapStart = Math.max(pieceStart, fStart);
                    long overlapEnd = Math.min(pieceEnd, fEnd);
                    int len = (int) (overlapEnd - overlapStart);
                    if (f.diskFile.length() < (overlapStart - fStart) + len) return null;
                    try (RandomAccessFile raf = new RandomAccessFile(f.diskFile, "r")) {
                        raf.seek(overlapStart - fStart);
                        raf.readFully(buf, (int) (overlapStart - pieceStart), len);
                    }
                }
                return buf;
            } catch (Exception e) {
                return null;
            }
        }

        synchronized int claimNextPiece(BitSet peerHas) {
            for (int idx : priorityOrder) {
                if (wantedPieces.get(idx) && !completedPieces.get(idx) && !inflightPieces.get(idx) && peerHas.get(idx)) {
                    inflightPieces.set(idx);
                    return idx;
                }
            }
            // Endgame fallback: allow claiming an in-flight piece if nothing else is free
            for (int idx : priorityOrder) {
                if (wantedPieces.get(idx) && !completedPieces.get(idx) && peerHas.get(idx)) {
                    return idx;
                }
            }
            return -1;
        }

        synchronized void releasePiece(int pieceIdx) {
            inflightPieces.clear(pieceIdx);
        }

        private boolean verifyPieceHash(int pieceIdx, byte[] data) {
            byte[] digest = sha1(data);
            int pos = pieceIdx * 20;
            for (int i = 0; i < 20; i++) {
                if (digest[i] != piecesHashes[pos + i]) return false;
            }
            return true;
        }

        boolean verifyAndWritePiece(int pieceIdx, byte[] data, AtomicLong totalDownloaded, AtomicLong windowBytes) throws IOException {
            if (!verifyPieceHash(pieceIdx, data)) return false;
            synchronized (this) {
                if (completedPieces.get(pieceIdx)) return true;
                long pieceStart = (long) pieceIdx * pieceLength;
                long pieceEnd = pieceStart + data.length;
                for (TorrentFileEntry f : files) {
                    long fStart = f.offset;
                    long fEnd = fStart + f.length;
                    if (fEnd <= pieceStart || fStart >= pieceEnd || !f.selected) continue;
                    long overlapStart = Math.max(pieceStart, fStart);
                    long overlapEnd = Math.min(pieceEnd, fEnd);
                    int len = (int) (overlapEnd - overlapStart);
                    File safeOutput = KotoriFileAccessGuard.resolveTorrentOutputFile(
                        confinementFilesDir, confinementBaseDir, f.relativePath
                    );
                    if (safeOutput == null) {
                        throw new SecurityException("Torrent output path escaped allowed root: " + f.relativePath);
                    }
                    f.diskFile = safeOutput;
                    File parent = safeOutput.getParentFile();
                    if (parent != null && !parent.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        parent.mkdirs();
                    }
                    try (RandomAccessFile raf = new RandomAccessFile(safeOutput, "rw")) {
                        raf.seek(overlapStart - fStart);
                        raf.write(data, (int) (overlapStart - pieceStart), len);
                    }
                }
                completedPieces.set(pieceIdx);
                inflightPieces.clear(pieceIdx);
            }
            accountPieceBytes(pieceIdx, totalDownloaded, windowBytes);
            return true;
        }

        private void accountPieceBytes(int pieceIdx, AtomicLong totalDownloaded, AtomicLong windowBytes) {
            long pieceStart = (long) pieceIdx * pieceLength;
            long pieceEnd = pieceStart + pieceSize(pieceIdx);
            for (TorrentFileEntry f : files) {
                long fStart = f.offset;
                long fEnd = fStart + f.length;
                if (fEnd <= pieceStart || fStart >= pieceEnd || !f.selected) continue;
                long overlap = Math.min(pieceEnd, fEnd) - Math.max(pieceStart, fStart);
                f.downloaded.addAndGet(overlap);
                totalDownloaded.addAndGet(overlap);
                if (windowBytes != null) windowBytes.addAndGet(overlap);
            }
        }
    }

    /** Minimal, zero-dependency Bencode parser & raw `info` span locator. */
    private static final class Bencode {
        static final class Result {
            final Object value;
            final int nextIndex;

            Result(Object value, int nextIndex) {
                this.value = value;
                this.nextIndex = nextIndex;
            }
        }

        static Result decode(byte[] buf, int idx) throws IOException {
            if (idx >= buf.length) throw new EOFException("Unexpected end of bencoded data");
            byte b = buf[idx];
            if (b == 'i') {
                int end = indexOf(buf, (byte) 'e', idx + 1);
                long val = Long.parseLong(new String(buf, idx + 1, end - idx - 1, StandardCharsets.US_ASCII));
                return new Result(val, end + 1);
            } else if (b == 'l') {
                List<Object> list = new ArrayList<>();
                int cur = idx + 1;
                while (cur < buf.length && buf[cur] != 'e') {
                    Result item = decode(buf, cur);
                    list.add(item.value);
                    cur = item.nextIndex;
                }
                return new Result(list, cur + 1);
            } else if (b == 'd') {
                Map<String, Object> map = new LinkedHashMap<>();
                int cur = idx + 1;
                while (cur < buf.length && buf[cur] != 'e') {
                    Result keyRes = decode(buf, cur);
                    String key = asString(keyRes.value);
                    Result valRes = decode(buf, keyRes.nextIndex);
                    if (key != null) map.put(key, valRes.value);
                    cur = valRes.nextIndex;
                }
                return new Result(map, cur + 1);
            } else if (b >= '0' && b <= '9') {
                int colon = indexOf(buf, (byte) ':', idx);
                int len = Integer.parseInt(new String(buf, idx, colon - idx, StandardCharsets.US_ASCII));
                int start = colon + 1;
                byte[] bytes = Arrays.copyOfRange(buf, start, start + len);
                return new Result(bytes, start + len);
            }
            throw new IOException("Invalid bencode token at " + idx);
        }

        static int[] findInfoSpan(byte[] buf) throws IOException {
            if (buf.length == 0 || buf[0] != 'd') return null;
            int cur = 1;
            while (cur < buf.length && buf[cur] != 'e') {
                Result keyRes = decode(buf, cur);
                String key = asString(keyRes.value);
                int valStart = keyRes.nextIndex;
                Result valRes = decode(buf, valStart);
                if ("info".equals(key)) {
                    return new int[] { valStart, valRes.nextIndex };
                }
                cur = valRes.nextIndex;
            }
            return null;
        }

        @SuppressWarnings("unchecked")
        static Map<String, Object> asMap(Object o) {
            return o instanceof Map ? (Map<String, Object>) o : null;
        }

        static String asString(Object o) {
            if (o instanceof byte[]) return new String((byte[]) o, StandardCharsets.UTF_8);
            if (o instanceof String) return (String) o;
            return null;
        }

        private static int indexOf(byte[] buf, byte target, int from) throws IOException {
            for (int i = from; i < buf.length; i++) {
                if (buf[i] == target) return i;
            }
            throw new EOFException("Missing terminator in bencoded stream");
        }
    }

    private static byte[] httpGetBytes(String urlStr, int timeoutMs) throws IOException {
        String current = urlStr;
        for (int redirects = 0; redirects < 5; redirects++) {
            HttpURLConnection conn = (HttpURLConnection) new URL(current).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setRequestProperty("User-Agent", "Kotori/0.1.1");
            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null) throw new IOException("Redirect without Location header");
                current = new URL(new URL(current), loc).toString();
                continue;
            }
            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new IOException("HTTP " + code + " from " + current);
            }
            try (InputStream in = conn.getInputStream(); ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) >= 0) {
                    bos.write(buf, 0, n);
                }
                return bos.toByteArray();
            } finally {
                conn.disconnect();
            }
        }
        throw new IOException("Too many redirects: " + urlStr);
    }

    private static List<InetSocketAddress> parseCompactPeers(byte[] buf, int offset) {
        List<InetSocketAddress> list = new ArrayList<>();
        for (int i = offset; i + 6 <= buf.length; i += 6) {
            int port = ((buf[i + 4] & 0xFF) << 8) | (buf[i + 5] & 0xFF);
            if (port <= 0) continue;
            String host = (buf[i] & 0xFF) + "." + (buf[i + 1] & 0xFF) + "." + (buf[i + 2] & 0xFF) + "." + (buf[i + 3] & 0xFF);
            list.add(InetSocketAddress.createUnresolved(host, port));
        }
        List<InetSocketAddress> resolved = new ArrayList<>(list.size());
        for (InetSocketAddress u : list) {
            resolved.add(new InetSocketAddress(u.getHostString(), u.getPort()));
        }
        return resolved;
    }

    private static void skipFully(DataInputStream in, int len) throws IOException {
        int remaining = len;
        while (remaining > 0) {
            int skipped = in.skipBytes(remaining);
            if (skipped <= 0) {
                if (in.read() < 0) throw new EOFException();
                remaining--;
            } else {
                remaining -= skipped;
            }
        }
    }

    private static byte[] sha1(byte[] input) {
        try {
            return MessageDigest.getInstance("SHA-1").digest(input);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    private static String urlEncodeBytes(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 3);
        for (byte b : bytes) {
            int v = b & 0xFF;
            if ((v >= 'a' && v <= 'z') || (v >= 'A' && v <= 'Z') || (v >= '0' && v <= '9') || v == '.' || v == '-' || v == '_' || v == '~') {
                sb.append((char) v);
            } else {
                sb.append(String.format(Locale.US, "%%%02X", v));
            }
        }
        return sb.toString();
    }

    private static byte[] hexToBytes(String hex) {
        byte[] out = new byte[hex.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    private static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.US, "%02x", b & 0xFF));
        }
        return sb.toString();
    }
}
