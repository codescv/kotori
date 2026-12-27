package dev.kotori.app;

import androidx.annotation.Nullable;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.HttpURLConnection;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Confined in-app replacement for upstream {@code @capacitor/filesystem} registered under
 * {@code "Filesystem"} so JS / OTA v1 bundles keep 100% wire parity while every filesystem and
 * download operation is strictly jailed inside canonical {@code filesDir} minus {@code vibe_ota}.
 */
@CapacitorPlugin(name = "Filesystem")
public class KotoriFilesystemPlugin extends Plugin {
    private static final class ActiveDownload {
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        final AtomicReference<HttpURLConnection> connection = new AtomicReference<>();

        void cancel() {
            cancelled.set(true);
            HttpURLConnection conn = connection.getAndSet(null);
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Throwable ignored) {}
            }
        }
    }

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final ConcurrentHashMap<String, ActiveDownload> activeDownloads =
        new ConcurrentHashMap<>();

    private KotoriFilesystemOps ops() {
        return new KotoriFilesystemOps(getContext().getFilesDir());
    }

    @PluginMethod
    public void getUri(PluginCall call) {
        String path = call.getString("path", "");
        String directory = call.getString("directory");
        executor.execute(() -> {
            try {
                JSObject out = new JSObject();
                out.put("uri", ops().getUri(path, directory));
                call.resolve(out);
            } catch (Exception e) {
                reject(call, e);
            }
        });
    }

    @PluginMethod
    public void stat(PluginCall call) {
        String path = call.getString("path");
        String directory = call.getString("directory");
        executor.execute(() -> {
            try {
                call.resolve(toJsObject(ops().stat(path, directory)));
            } catch (Exception e) {
                reject(call, e);
            }
        });
    }

    @PluginMethod
    public void readFile(PluginCall call) {
        String path = call.getString("path");
        String directory = call.getString("directory");
        String encoding = call.getString("encoding");
        executor.execute(() -> {
            try {
                JSObject out = new JSObject();
                out.put("data", ops().readFile(path, directory, encoding));
                call.resolve(out);
            } catch (Exception e) {
                reject(call, e);
            }
        });
    }

    @PluginMethod
    public void writeFile(PluginCall call) {
        String path = call.getString("path");
        String directory = call.getString("directory");
        String data = call.getString("data");
        String encoding = call.getString("encoding");
        boolean recursive = Boolean.TRUE.equals(call.getBoolean("recursive", false));
        executor.execute(() -> {
            try {
                JSObject out = new JSObject();
                out.put("uri", ops().writeFile(path, directory, data, encoding, recursive));
                call.resolve(out);
            } catch (Exception e) {
                reject(call, e);
            }
        });
    }

    @PluginMethod
    public void appendFile(PluginCall call) {
        String path = call.getString("path");
        String directory = call.getString("directory");
        String data = call.getString("data");
        String encoding = call.getString("encoding");
        executor.execute(() -> {
            try {
                ops().appendFile(path, directory, data, encoding);
                call.resolve();
            } catch (Exception e) {
                reject(call, e);
            }
        });
    }

    @PluginMethod
    public void readdir(PluginCall call) {
        String path = call.getString("path", "");
        String directory = call.getString("directory");
        executor.execute(() -> {
            try {
                List<KotoriFilesystemOps.FileEntry> entries = ops().readdir(path, directory);
                JSArray arr = new JSArray();
                for (KotoriFilesystemOps.FileEntry entry : entries) {
                    arr.put(toJsObject(entry));
                }
                JSObject out = new JSObject();
                out.put("files", arr);
                call.resolve(out);
            } catch (Exception e) {
                reject(call, e);
            }
        });
    }

    @PluginMethod
    public void mkdir(PluginCall call) {
        String path = call.getString("path");
        String directory = call.getString("directory");
        boolean recursive = Boolean.TRUE.equals(call.getBoolean("recursive", false));
        executor.execute(() -> {
            try {
                ops().mkdir(path, directory, recursive);
                call.resolve();
            } catch (Exception e) {
                reject(call, e);
            }
        });
    }

    @PluginMethod
    public void rmdir(PluginCall call) {
        String path = call.getString("path");
        String directory = call.getString("directory");
        boolean recursive = Boolean.TRUE.equals(call.getBoolean("recursive", false));
        executor.execute(() -> {
            try {
                ops().rmdir(path, directory, recursive);
                call.resolve();
            } catch (Exception e) {
                reject(call, e);
            }
        });
    }

    @PluginMethod
    public void deleteFile(PluginCall call) {
        String path = call.getString("path");
        String directory = call.getString("directory");
        executor.execute(() -> {
            try {
                ops().deleteFile(path, directory);
                call.resolve();
            } catch (Exception e) {
                reject(call, e);
            }
        });
    }

    @PluginMethod
    public void rename(PluginCall call) {
        String from = call.getString("from");
        String to = call.getString("to");
        String directory = call.getString("directory");
        String toDirectory = call.getString("toDirectory");
        executor.execute(() -> {
            try {
                ops().rename(from, to, directory, toDirectory);
                call.resolve();
            } catch (Exception e) {
                reject(call, e);
            }
        });
    }

    @PluginMethod
    public void copy(PluginCall call) {
        String from = call.getString("from");
        String to = call.getString("to");
        String directory = call.getString("directory");
        String toDirectory = call.getString("toDirectory");
        executor.execute(() -> {
            try {
                JSObject out = new JSObject();
                out.put("uri", ops().copy(from, to, directory, toDirectory));
                call.resolve(out);
            } catch (Exception e) {
                reject(call, e);
            }
        });
    }

    @PluginMethod
    public void downloadFile(PluginCall call) {
        final String rawUrl = call.getString("url");
        final String path = call.getString("path");
        final String directory = call.getString("directory");
        final boolean recursive = Boolean.TRUE.equals(call.getBoolean("recursive", false));
        final boolean emitProgress = Boolean.TRUE.equals(call.getBoolean("progress", false));
        final String rawTransferId = call.getString("transferId");
        final String transferId =
            (rawTransferId != null && !rawTransferId.trim().isEmpty()) ? rawTransferId.trim() : null;
        final Map<String, String> headers = parseHeaders(call.getObject("headers"));

        final ActiveDownload handle = new ActiveDownload();
        if (transferId != null) {
            ActiveDownload previous = activeDownloads.put(transferId, handle);
            if (previous != null) {
                previous.cancel();
            }
        }

        executor.execute(() -> {
            try {
                KotoriFilesystemOps.ProgressCallback progressCb = emitProgress
                    ? (bytes, contentLength) -> {
                        JSObject ev = new JSObject();
                        ev.put("url", rawUrl != null ? rawUrl : "");
                        ev.put("bytes", bytes);
                        ev.put("contentLength", contentLength);
                        if (transferId != null) {
                            ev.put("transferId", transferId);
                        }
                        notifyListenersSafe("progress", ev);
                    }
                    : null;

                KotoriFilesystemOps.DownloadResult res = ops().downloadFile(
                    rawUrl,
                    path,
                    directory,
                    recursive,
                    headers,
                    handle.cancelled,
                    handle.connection,
                    progressCb
                );
                JSObject out = new JSObject();
                out.put("path", res.path);
                out.put("uri", res.uri);
                call.resolve(out);
            } catch (Exception e) {
                KotoriDiagLog.shared().record("FS", "downloadFile failed: " + e.getMessage());
                reject(call, e);
            } finally {
                if (transferId != null) {
                    activeDownloads.remove(transferId, handle);
                }
            }
        });
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        String transferId = call.getString("transferId");
        boolean cancelled = false;
        if (transferId != null && !transferId.trim().isEmpty()) {
            ActiveDownload handle = activeDownloads.remove(transferId.trim());
            if (handle != null) {
                handle.cancel();
                cancelled = true;
            }
        }
        JSObject out = new JSObject();
        out.put("cancelled", cancelled);
        call.resolve(out);
    }

    @PluginMethod
    @Override
    public void checkPermissions(PluginCall call) {
        JSObject out = new JSObject();
        out.put("publicStorage", "granted");
        call.resolve(out);
    }

    @PluginMethod
    @Override
    public void requestPermissions(PluginCall call) {
        JSObject out = new JSObject();
        out.put("publicStorage", "granted");
        call.resolve(out);
    }

    @Override
    protected void handleOnDestroy() {
        for (ActiveDownload handle : activeDownloads.values()) {
            handle.cancel();
        }
        activeDownloads.clear();
        super.handleOnDestroy();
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

    @Nullable
    private static Map<String, String> parseHeaders(@Nullable JSObject headersObj) {
        if (headersObj == null) return null;
        Map<String, String> map = new HashMap<>();
        Iterator<String> keys = headersObj.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            String val = headersObj.getString(key);
            if (key != null && !key.isEmpty() && val != null) {
                map.put(key, val);
            }
        }
        return map.isEmpty() ? null : map;
    }

    private static JSObject toJsObject(KotoriFilesystemOps.FileEntry entry) {
        JSObject obj = new JSObject();
        obj.put("name", entry.name);
        obj.put("type", entry.type);
        obj.put("size", entry.size);
        obj.put("ctime", entry.ctime);
        obj.put("mtime", entry.mtime);
        obj.put("uri", entry.uri);
        return obj;
    }

    private static void reject(PluginCall call, Exception e) {
        String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
        if (e instanceof KotoriFilesystemOps.FilesystemException) {
            String code = ((KotoriFilesystemOps.FilesystemException) e).code;
            if (code != null) {
                call.reject(msg, code, e);
                return;
            }
        }
        call.reject(msg, e);
    }
}
