package com.cloudgallery.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.MutableContextWrapper;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.ServiceWorkerController;
import android.webkit.ServiceWorkerWebSettings;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Holds the single hardened WebView + AndroidGallery JS bridge using a MutableContextWrapper.
 * - While MainActivity is open, the WebView uses the Activity context (dialogs/pickers/fullscreen work).
 * - If MainActivity is closed WHILE a backup is running, base context swaps back to ApplicationContext
 *   and the WebView keeps uploading inside BackupForegroundService with zero Activity leak.
 * - When idle and MainActivity is destroyed, the WebView is destroyed immediately (zero background run).
 */
final class BackupWebViewHost {
    static final int FILE_CHOOSER_REQUEST = 1001;
    static final int FOLDER_CHOOSER_REQUEST = 1002;
    static final int NOTIF_PERM_REQUEST = 1003;

    private static final String FOLDER_PREFS = "cg_backup_folders";
    private static final String FOLDER_KEY = "folders";
    private static final String RESUME_PREFS = "cg_resume_journal";
    private static final String RESUME_KEY = "progress_v1";
    private static final int MAX_RESUME_JSON_BYTES = 2 * 1024 * 1024;
    private static final int MAX_OPEN_STREAMS = 8;

    private static final class RangeFile {
        final Uri docUri;
        android.os.ParcelFileDescriptor pfd;
        FileInputStream fis;
        FileChannel channel;
        final long size;
        boolean positionalOk = true;
        boolean seekable = true;
        InputStream seqIn;
        long seqOffset = 0L;
        byte[] readBuf;

        RangeFile(Uri docUri, android.os.ParcelFileDescriptor pfd, FileInputStream fis, FileChannel channel, long size) {
            this.docUri = docUri;
            this.pfd = pfd;
            this.fis = fis;
            this.channel = channel;
            this.size = size;
        }

        byte[] ensureBuf(int cap) {
            if (readBuf == null || readBuf.length < cap) {
                readBuf = new byte[cap];
            }
            return readBuf;
        }

        void closeSeqQuietly() {
            if (seqIn != null) {
                try { seqIn.close(); } catch (IOException ignored) { /* ignore */ }
                seqIn = null;
            }
            seqOffset = 0L;
        }

        void closeQuietly() {
            closeSeqQuietly();
            readBuf = null;
            if (channel != null) {
                try { channel.close(); } catch (IOException ignored) { /* ignore */ }
                channel = null;
            }
            if (fis != null) {
                try { fis.close(); } catch (IOException ignored) { /* ignore */ }
                fis = null;
            }
            if (pfd != null) {
                try { pfd.close(); } catch (IOException ignored) { /* ignore */ }
                pfd = null;
            }
        }
    }

    private final Object resumeLock = new Object();
    private final java.util.concurrent.ExecutorService resumeExecutor =
            java.util.concurrent.Executors.newSingleThreadExecutor();
    private boolean resumeLoaded = false;
    private String latestResumeJson = "{}";
    private boolean resumeCleared = false;
    private boolean resumeFlushQueued = false;

    private static final String DOWNLOAD_SHIM =
            "(function(){if(window.__tgDl)return;window.__tgDl=true;" +
            "function b64(u8){var s='',CH=0x8000;for(var i=0;i<u8.length;i+=CH){s+=String.fromCharCode.apply(null,u8.subarray(i,i+CH));}return btoa(s);}" +
            "async function save(a){var G=window.AndroidGallery;var href=a.href||a.getAttribute('href');if(!G||!href)return;" +
            "var name=a.getAttribute('download')||'gallery-file';var id=null;" +
            "try{var u=new URL(href,location.href);if(u.protocol!=='https:'&&u.protocol!=='blob:'&&u.protocol!=='data:')throw new Error('scheme');" +
            "var creds=(u.origin===location.origin)?'include':'omit';" +
            "var res=await fetch(u.href,{credentials:creds});if(!res.ok)throw new Error('HTTP '+res.status);" +
            "var type=(res.headers.get('content-type')||'').split(';')[0];id=G.beginSave(name,type);if(id.indexOf('ERR:')===0){id=null;throw new Error('save');}" +
            "if(res.body&&res.body.getReader){var reader=res.body.getReader();for(;;){var r=await reader.read();if(r.done)break;if(r.value&&r.value.length){var w=G.writeChunk(id,b64(r.value));if(w)throw new Error(w);}}}" +
            "else{var buf=new Uint8Array(await res.arrayBuffer());var w2=G.writeChunk(id,b64(buf));if(w2)throw new Error(w2);}" +
            "var e=G.endSave(id);id=null;if(e)throw new Error(e);" +
            "}catch(err){if(id){try{G.abortSave(id);}catch(x){}}try{G.toast('Could not download the file.');}catch(x){}}}" +
            "document.addEventListener('click',function(ev){var t=ev.target;var a=t&&t.closest?t.closest('a[download]'):null;if(!a)return;ev.preventDefault();ev.stopImmediatePropagation();save(a);},true);" +
            "})();";

    private static BackupWebViewHost instance;

    private final Context appCtx;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private MutableContextWrapper contextWrapper;
    private WebView webView;
    private WeakReference<MainActivity> activityRef = new WeakReference<MainActivity>(null);
    private volatile boolean activityForeground = false;
    private volatile boolean screenOff = false;
    private volatile String currentMainFrameUrl = "";

    private static boolean shouldStayAwake() {
        return BackupForegroundService.isBackupActive() || BackupForegroundService.isRunning();
    }

    /**
     * WebView subclass that keeps Chromium's JS renderer/timers/network active even when the user
     * switches to another app OR locks the phone screen — ONLY while a backup service is running.
     * When idle, visibility/screen/focus signals propagate normally so zero background work runs.
     */
    private static final class BackupWebView extends WebView {
        BackupWebView(Context ctx) {
            super(ctx);
        }

        @Override
        protected void onWindowVisibilityChanged(int visibility) {
            if (visibility != View.VISIBLE && shouldStayAwake()) {
                super.onWindowVisibilityChanged(View.VISIBLE);
                return;
            }
            super.onWindowVisibilityChanged(visibility);
        }

        @Override
        protected void onVisibilityChanged(View changedView, int visibility) {
            if (visibility != View.VISIBLE && shouldStayAwake()) {
                super.onVisibilityChanged(changedView, View.VISIBLE);
                return;
            }
            super.onVisibilityChanged(changedView, visibility);
        }

        @Override
        public void onVisibilityAggregated(boolean isVisible) {
            if (!isVisible && shouldStayAwake()) {
                super.onVisibilityAggregated(true);
                return;
            }
            super.onVisibilityAggregated(isVisible);
        }

        @Override
        public void onWindowFocusChanged(boolean hasWindowFocus) {
            if (!hasWindowFocus && shouldStayAwake()) {
                super.onWindowFocusChanged(true);
                return;
            }
            super.onWindowFocusChanged(hasWindowFocus);
        }

        @Override
        public void onScreenStateChanged(int screenState) {
            if (screenState != View.SCREEN_STATE_ON && shouldStayAwake()) {
                super.onScreenStateChanged(View.SCREEN_STATE_ON);
                return;
            }
            super.onScreenStateChanged(screenState);
        }

        void applyVisibilityRaw(int visibility) {
            super.onWindowVisibilityChanged(visibility);
        }

        void applyViewVisibilityRaw(int visibility) {
            super.onVisibilityChanged(this, visibility);
            super.onVisibilityAggregated(visibility == View.VISIBLE);
        }

        void applyFocusRaw(boolean hasWindowFocus) {
            super.onWindowFocusChanged(hasWindowFocus);
        }

        void applyScreenStateRaw(int screenState) {
            super.onScreenStateChanged(screenState);
        }
    }

    private final Map<String, OutputStream> saveStreams = new HashMap<String, OutputStream>();
    private final Map<String, Uri> saveUris = new HashMap<String, Uri>();
    private int nextSaveId = 0;
    private final Map<String, InputStream> readStreams = new HashMap<String, InputStream>();
    private int nextReadId = 0;
    private final Map<String, RangeFile> rangeFiles = new HashMap<String, RangeFile>();
    private int nextRangeId = 0;
    private final Map<String, OutputStream> nativeVideoStreams = new HashMap<String, OutputStream>();
    private final Map<String, File> nativeVideoFiles = new HashMap<String, File>();
    private int nextNativeVideoId = 0;

    static synchronized BackupWebViewHost get(Context ctx) {
        if (instance == null) {
            instance = new BackupWebViewHost(ctx.getApplicationContext());
        }
        return instance;
    }

    private BackupWebViewHost(Context appCtx) {
        this.appCtx = appCtx;
    }

    @SuppressLint("SetJavaScriptEnabled")
    WebView attachActivity(MainActivity activity, String initialUrl) {
        activityRef = new WeakReference<MainActivity>(activity);
        activityForeground = true;
        boolean created = false;
        if (webView == null) {
            contextWrapper = new MutableContextWrapper(activity);
            webView = createHardenedWebView(contextWrapper);
            created = true;
        } else {
            contextWrapper.setBaseContext(activity);
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) parent.removeView(webView);
            try {
                webView.onResume();
                webView.resumeTimers();
            } catch (Exception ignored) { /* ignore */ }
        }
        if (created && initialUrl != null) {
            currentMainFrameUrl = initialUrl;
            webView.loadUrl(initialUrl);
        } else if (initialUrl != null && initialUrl.contains("view=backup") && !BackupForegroundService.isBackupActive()) {
            currentMainFrameUrl = initialUrl;
            webView.loadUrl(initialUrl);
        }
        return webView;
    }

    private void setRendererBoost(boolean important) {
        if (webView == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                if (important) {
                    webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
                } else {
                    webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_BOUND, true);
                }
            } catch (Exception ignored) { /* ignore */ }
        }
    }

    private boolean isDeviceInteractive() {
        try {
            PowerManager pm = (PowerManager) appCtx.getSystemService(Context.POWER_SERVICE);
            return pm == null || pm.isInteractive();
        } catch (Exception e) {
            return true;
        }
    }

    private void assertWebViewAwakeLocked(BackupWebView bwv) {
        try {
            bwv.applyScreenStateRaw(View.SCREEN_STATE_ON);
            bwv.applyVisibilityRaw(View.VISIBLE);
            bwv.applyViewVisibilityRaw(View.VISIBLE);
            bwv.applyFocusRaw(true);
        } catch (Exception ignored) { /* ignore */ }
    }

    void onScreenPowerChanged(boolean isOff) {
        screenOff = isOff;
        if (isOff) {
            if (shouldStayAwake()) {
                keepWebViewAwake();
            }
        } else if (activityForeground || shouldStayAwake()) {
            keepWebViewAwake();
        }
    }

    void onActivityVisibilityChanged(MainActivity activity, boolean foreground) {
        MainActivity current = activityRef.get();
        if (current != activity) return;
        activityForeground = foreground;
        if (foreground) {
            screenOff = !isDeviceInteractive();
            keepWebViewAwake();
        } else if (shouldStayAwake()) {
            // User switched apps or locked the screen while a backup is running: keep WebView active!
            keepWebViewAwake();
        } else if (webView != null) {
            setRendererBoost(false);
            try { webView.onPause(); } catch (Exception ignored) { /* ignore */ }
        }
    }

    void keepWebViewAwake() {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (webView == null) return;
                boolean boost = shouldStayAwake();
                if (!boost && !activityForeground) {
                    setRendererBoost(false);
                    return;
                }
                setRendererBoost(boost);
                try {
                    webView.onResume();
                    webView.resumeTimers();
                } catch (Exception ignored) { /* ignore */ }
                if (boost && webView instanceof BackupWebView) {
                    assertWebViewAwakeLocked((BackupWebView) webView);
                }
            }
        });
    }

    private void scheduleResumeFlushLocked() {
        if (resumeFlushQueued) return;
        resumeFlushQueued = true;
        resumeExecutor.execute(new Runnable() {
            @Override
            public void run() {
                flushResumeJournalSync();
            }
        });
    }

    void flushResumeJournalSync() {
        final String json;
        final boolean cleared;
        synchronized (resumeLock) {
            if (!resumeLoaded) return;
            resumeFlushQueued = false;
            json = latestResumeJson;
            cleared = resumeCleared;
        }
        try {
            SharedPreferences sp = appCtx.getSharedPreferences(RESUME_PREFS, Context.MODE_PRIVATE);
            if (cleared) {
                sp.edit().remove(RESUME_KEY).commit();
            } else {
                sp.edit().putString(RESUME_KEY, json).commit();
            }
        } catch (Exception ignored) { /* ignore */ }
    }

    void requestResumeFlush() {
        synchronized (resumeLock) {
            if (!resumeLoaded) return;
            scheduleResumeFlushLocked();
        }
    }

    void detachActivity(MainActivity activity) {
        MainActivity current = activityRef.get();
        if (current != activity) return;
        activityRef = new WeakReference<MainActivity>(null);
        activityForeground = false;
        requestResumeFlush();
        if (webView != null) {
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) parent.removeView(webView);
            if (contextWrapper != null) {
                contextWrapper.setBaseContext(appCtx);
            }
        }
        if (shouldStayAwake()) {
            keepWebViewAwake();
        } else {
            destroyWebView();
        }
    }

    void startHeadlessScheduledRun() {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                String url = AppSecurity.APP_URL + "?view=backup&autostart=1";
                if (webView == null) {
                    contextWrapper = new MutableContextWrapper(appCtx);
                    webView = createHardenedWebView(contextWrapper);
                }
                setRendererBoost(true);
                try {
                    webView.onResume();
                    webView.resumeTimers();
                } catch (Exception ignored) { /* ignore */ }
                if (webView instanceof BackupWebView) {
                    assertWebViewAwakeLocked((BackupWebView) webView);
                }
                currentMainFrameUrl = url;
                webView.loadUrl(url);
            }
        });
    }

    void onBackupStopped() {
        requestResumeFlush();
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                setRendererBoost(false);
                boolean interactive = !screenOff && isDeviceInteractive();
                screenOff = !interactive;
                if (activityRef.get() == null) {
                    destroyWebView();
                } else if ((!activityForeground || !interactive) && webView != null) {
                    if (webView instanceof BackupWebView) {
                        BackupWebView bwv = (BackupWebView) webView;
                        try {
                            if (!interactive) bwv.applyScreenStateRaw(View.SCREEN_STATE_OFF);
                            bwv.applyVisibilityRaw(View.GONE);
                            bwv.applyViewVisibilityRaw(View.GONE);
                            bwv.applyFocusRaw(false);
                        } catch (Exception ignored) { /* ignore */ }
                    }
                    try { webView.onPause(); } catch (Exception ignored) { /* ignore */ }
                }
            }
        });
    }

    void requestCancelFromNative() {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (webView != null && AppSecurity.isAppUrl(currentMainFrameUrl)) {
                    webView.evaluateJavascript("window.__cgCancelBackup && window.__cgCancelBackup();", null);
                }
            }
        });
    }

    void notifyFolderPicked(final String json) {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (webView == null || !AppSecurity.isAppUrl(currentMainFrameUrl)) return;
                webView.evaluateJavascript(
                        "window.__cgFolderPicked && window.__cgFolderPicked(" + JSONObject.quote(json) + ");",
                        null);
            }
        });
    }

    boolean handleFolderPickedResult(Uri uri) {
        if (uri == null) return false;
        ContentResolver resolver = appCtx.getContentResolver();
        int modeFlags = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
        try {
            resolver.takePersistableUriPermission(uri, modeFlags);
        } catch (Exception e) {
            try {
                resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (Exception ignored) {
                /* temporary grant only */
            }
        }
        String picked = addFolderToPrefs(uri.toString(), treeDisplayName(uri));
        notifyFolderPicked(picked);
        return !picked.isEmpty();
    }

    private void destroyWebView() {
        closeAllStreams();
        if (webView != null) {
            try {
                ViewGroup parent = (ViewGroup) webView.getParent();
                if (parent != null) parent.removeView(webView);
                webView.removeJavascriptInterface("AndroidGallery");
                webView.stopLoading();
                webView.destroy();
            } catch (Exception ignored) { /* ignore */ }
            webView = null;
        }
        contextWrapper = null;
        currentMainFrameUrl = "";
    }

    private void closeAllStreams() {
        synchronized (this) {
            for (OutputStream out : saveStreams.values()) {
                try { out.close(); } catch (IOException ignored) { /* ignore */ }
            }
            saveStreams.clear();
            saveUris.clear();
            for (InputStream in : readStreams.values()) {
                try { in.close(); } catch (IOException ignored) { /* ignore */ }
            }
            readStreams.clear();
            for (RangeFile rf : rangeFiles.values()) {
                rf.closeQuietly();
            }
            rangeFiles.clear();
            for (OutputStream out : nativeVideoStreams.values()) {
                try { out.close(); } catch (IOException ignored) { /* ignore */ }
            }
            nativeVideoStreams.clear();
            for (File f : nativeVideoFiles.values()) {
                try { f.delete(); } catch (Exception ignored) { /* ignore */ }
            }
            nativeVideoFiles.clear();
            for (FolderScanJob job : scanJobs.values()) {
                job.cancelled = true;
            }
            scanJobs.clear();
        }
    }

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    private WebView createHardenedWebView(Context ctx) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
            WebView.setWebContentsDebuggingEnabled(false);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                ServiceWorkerWebSettings swSettings = ServiceWorkerController.getInstance().getServiceWorkerWebSettings();
                swSettings.setAllowFileAccess(false);
                swSettings.setAllowContentAccess(false);
                swSettings.setBlockNetworkLoads(false);
                swSettings.setCacheMode(WebSettings.LOAD_DEFAULT);
            } catch (Exception ignored) { /* ServiceWorkerController unavailable on some OEM WebViews */ }
        }
        WebView wv = new BackupWebView(ctx);
        wv.setBackgroundColor(0xFFFFFFFF);
        WebSettings settings = wv.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setGeolocationEnabled(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        wv.addJavascriptInterface(new Bridge(), "AndroidGallery");
        wv.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (AppSecurity.isAppUrl(uri)) return false;
                if (request.isForMainFrame()) {
                    openExternal(uri);
                }
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                currentMainFrameUrl = url == null ? "" : url;
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                if (url != null) currentMainFrameUrl = url;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (url != null) currentMainFrameUrl = url;
                if (AppSecurity.isAppUrl(url)) {
                    view.evaluateJavascript(DOWNLOAD_SHIM, null);
                }
            }
        });

        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                MainActivity a = activityRef.get();
                if (a != null) a.onShowCustomView(view, callback);
                else callback.onCustomViewHidden();
            }

            @Override
            public void onHideCustomView() {
                MainActivity a = activityRef.get();
                if (a != null) a.exitFullscreen();
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                MainActivity a = activityRef.get();
                if (a == null) return false;
                return a.showFileChooser(callback);
            }

            @Override
            public boolean onConsoleMessage(android.webkit.ConsoleMessage msg) {
                if (msg != null && msg.messageLevel() == android.webkit.ConsoleMessage.MessageLevel.ERROR) {
                    String m = msg.message() == null ? "JS error" : msg.message();
                    if (m.length() > 120) m = m.substring(0, 120);
                    BackupAlarmReceiver.setLastStatus(appCtx, "JS error: " + m);
                }
                return super.onConsoleMessage(msg);
            }
        });
        return wv;
    }

    private void openExternal(Uri uri) {
        if (!AppSecurity.isSafeExternalUrl(uri)) return;
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, uri);
            MainActivity a = activityRef.get();
            if (a != null) {
                a.startActivity(i);
            } else {
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                appCtx.startActivity(i);
            }
        } catch (ActivityNotFoundException e) {
            showToast("No app can open this link.");
        }
    }

    private void showToast(final String message) {
        if (message == null) return;
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                Toast.makeText(appCtx, message, Toast.LENGTH_SHORT).show();
            }
        });
    }

    private boolean isTrustedOrigin() {
        return AppSecurity.isAppUrl(currentMainFrameUrl);
    }

    /* ---------------- persistent SAF folder management ---------------- */

    private String treeDisplayName(Uri treeUri) {
        Cursor c = null;
        try {
            String docId = DocumentsContract.getTreeDocumentId(treeUri);
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
            c = appCtx.getContentResolver().query(docUri,
                    new String[] { DocumentsContract.Document.COLUMN_DISPLAY_NAME }, null, null, null);
            if (c != null && c.moveToFirst()) {
                String name = c.getString(0);
                if (name != null && !name.isEmpty()) return name;
            }
        } catch (Exception ignored) {
            /* fallback below */
        } finally {
            if (c != null) {
                try { c.close(); } catch (Exception ignored) { /* ignore */ }
            }
        }
        String seg = treeUri.getLastPathSegment();
        if (seg != null) {
            int colon = seg.lastIndexOf(':');
            String tail = colon >= 0 ? seg.substring(colon + 1) : seg;
            if (!tail.isEmpty()) return tail;
        }
        return "Folder";
    }

    private JSONArray loadFoldersRaw() {
        try {
            SharedPreferences sp = appCtx.getSharedPreferences(FOLDER_PREFS, Context.MODE_PRIVATE);
            return new JSONArray(sp.getString(FOLDER_KEY, "[]"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    private JSONArray loadFoldersWithPermissionStatus() {
        JSONArray raw = loadFoldersRaw();
        JSONArray out = new JSONArray();
        List<UriPermission> persisted = null;
        try {
            persisted = appCtx.getContentResolver().getPersistedUriPermissions();
        } catch (Exception ignored) { /* ignore */ }
        for (int i = 0; i < raw.length(); i++) {
            JSONObject o = raw.optJSONObject(i);
            if (o == null) continue;
            String id = o.optString("id");
            boolean hasRead = false;
            boolean hasWrite = false;
            if (persisted != null) {
                for (UriPermission p : persisted) {
                    if (p != null && p.getUri() != null && id.equals(p.getUri().toString())) {
                        hasRead = p.isReadPermission();
                        hasWrite = p.isWritePermission();
                        break;
                    }
                }
            }
            try {
                JSONObject copy = new JSONObject();
                copy.put("id", id);
                copy.put("name", o.optString("name", "Folder"));
                copy.put("hasRead", hasRead);
                copy.put("hasWrite", hasWrite);
                out.put(copy);
            } catch (Exception ignored) { /* ignore */ }
        }
        return out;
    }

    private boolean hasPersistedPermission(String id, boolean needWrite) {
        if (id == null || id.isEmpty()) return false;
        try {
            for (UriPermission p : appCtx.getContentResolver().getPersistedUriPermissions()) {
                if (p != null && p.getUri() != null && id.equals(p.getUri().toString())) {
                    return p.isReadPermission() && (!needWrite || p.isWritePermission());
                }
            }
        } catch (Exception ignored) { /* ignore */ }
        return false;
    }

    private void saveFolders(JSONArray arr) {
        try {
            appCtx.getSharedPreferences(FOLDER_PREFS, Context.MODE_PRIVATE).edit()
                    .putString(FOLDER_KEY, arr.toString()).apply();
        } catch (Exception ignored) { /* ignore */ }
    }

    private String addFolderToPrefs(String id, String name) {
        JSONArray arr = loadFoldersRaw();
        try {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o != null && id.equals(o.optString("id"))) {
                    o.put("name", name);
                    saveFolders(arr);
                    o.put("hasRead", hasPersistedPermission(id, false));
                    o.put("hasWrite", hasPersistedPermission(id, true));
                    return o.toString();
                }
            }
            JSONObject o = new JSONObject();
            o.put("id", id);
            o.put("name", name);
            arr.put(o);
            saveFolders(arr);
            o.put("hasRead", hasPersistedPermission(id, false));
            o.put("hasWrite", hasPersistedPermission(id, true));
            return o.toString();
        } catch (Exception e) {
            return "";
        }
    }

    private static final int MAX_SCAN_DEPTH = 16;
    private static final int MAX_SCAN_FILES = 10000;

    private static final class FolderScanJob {
        volatile boolean done = false;
        volatile boolean cancelled = false;
        volatile int count = 0;
        volatile String error = "";
        final JSONArray files = new JSONArray();
    }

    private final Map<String, FolderScanJob> scanJobs = new HashMap<String, FolderScanJob>();
    private int nextScanId = 0;

    private void collectDocs(
            Uri treeUri,
            String parentDocId,
            String prefix,
            int depth,
            java.util.Set<String> visited,
            FolderScanJob job,
            JSONArray out
    ) {
        if (depth > MAX_SCAN_DEPTH || out.length() >= MAX_SCAN_FILES) return;
        if (job != null && job.cancelled) return;
        if (parentDocId == null || !visited.add(parentDocId)) return;

        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] cols = new String[] {
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED
        };
        Cursor c = null;
        try {
            c = appCtx.getContentResolver().query(children, cols, null, null, null);
            if (c == null) return;
            while (c.moveToNext()) {
                if (out.length() >= MAX_SCAN_FILES) break;
                if (job != null && job.cancelled) break;
                String docId = c.getString(0);
                if (docId == null) continue;
                String name = c.getString(1);
                if (name == null || name.isEmpty()) name = "file";
                String mime = c.getString(2);
                long size = c.isNull(3) ? -1 : c.getLong(3);
                long modified = c.isNull(4) ? 0 : c.getLong(4);
                String rel = prefix.isEmpty() ? name : prefix + "/" + name;
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    collectDocs(treeUri, docId, rel, depth + 1, visited, job, out);
                } else {
                    try {
                        JSONObject o = new JSONObject();
                        o.put("docId", docId);
                        o.put("name", name);
                        o.put("relPath", rel);
                        o.put("size", size);
                        o.put("mtime", modified);
                        o.put("mime", mime == null ? "" : mime);
                        synchronized (out) {
                            out.put(o);
                            if (job != null) job.count = out.length();
                        }
                    } catch (Exception ignored) { /* skip */ }
                }
            }
        } catch (Exception ignored) {
            /* skip unreadable subfolder */
        } finally {
            if (c != null) {
                try { c.close(); } catch (Exception ignored) { /* ignore */ }
            }
        }
    }

    private void abortSaveInternal(String id) {
        OutputStream out;
        Uri uri;
        synchronized (this) {
            out = saveStreams.remove(id);
            uri = saveUris.remove(id);
        }
        if (out != null) {
            try { out.close(); } catch (IOException ignored) { /* ignore */ }
        }
        if (uri != null) {
            try { appCtx.getContentResolver().delete(uri, null, null); } catch (Exception ignored) { /* ignore */ }
        }
    }

    /** Hardened JS bridge exposed exclusively to https://moneshteja.github.io/telegram-cloud-gallery/. */
    private final class Bridge {
        @JavascriptInterface
        public String beginSave(String name, String mime) {
            if (!isTrustedOrigin()) return "ERR:Untrusted origin.";
            synchronized (BackupWebViewHost.this) {
                if (saveStreams.size() >= MAX_OPEN_STREAMS) return "ERR:Too many open downloads.";
            }
            try {
                String safeName = AppSecurity.safeFileName(name);
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                values.put(MediaStore.Downloads.MIME_TYPE, AppSecurity.safeMime(mime));
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                values.put(MediaStore.Downloads.IS_PENDING, 1);
                ContentResolver resolver = appCtx.getContentResolver();
                Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) return "ERR:Could not create the file in Downloads.";
                OutputStream out = resolver.openOutputStream(uri);
                if (out == null) {
                    resolver.delete(uri, null, null);
                    return "ERR:Could not open the file in Downloads.";
                }
                String id;
                synchronized (BackupWebViewHost.this) {
                    id = String.valueOf(++nextSaveId);
                    saveStreams.put(id, out);
                    saveUris.put(id, uri);
                }
                return id;
            } catch (Exception e) {
                return "ERR:Could not save the file.";
            }
        }

        @JavascriptInterface
        public String writeChunk(String id, String base64) {
            if (!isTrustedOrigin()) return "Untrusted origin.";
            OutputStream out;
            synchronized (BackupWebViewHost.this) { out = saveStreams.get(id); }
            if (out == null) return "Could not save the file.";
            try {
                if (base64 == null || base64.length() > 4 * 1024 * 1024) return "Chunk too large.";
                out.write(Base64.decode(base64, Base64.DEFAULT));
                return "";
            } catch (Exception e) {
                abortSaveInternal(id);
                return "Could not write the file.";
            }
        }

        @JavascriptInterface
        public String endSave(String id) {
            if (!isTrustedOrigin()) return "Untrusted origin.";
            OutputStream out;
            Uri uri;
            synchronized (BackupWebViewHost.this) {
                out = saveStreams.remove(id);
                uri = saveUris.remove(id);
            }
            if (out == null || uri == null) return "Could not save the file.";
            try {
                out.flush();
                out.close();
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.IS_PENDING, 0);
                appCtx.getContentResolver().update(uri, values, null, null);
            } catch (Exception e) {
                try { appCtx.getContentResolver().delete(uri, null, null); } catch (Exception ignored) { /* ignore */ }
                return "Could not save the file.";
            }
            showToast("Saved to Downloads");
            return "";
        }

        @JavascriptInterface
        public void abortSave(String id) {
            if (!isTrustedOrigin()) return;
            abortSaveInternal(id);
        }

        @JavascriptInterface
        public void pickBackupFolder() {
            if (!isTrustedOrigin()) return;
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    MainActivity a = activityRef.get();
                    if (a == null) {
                        notifyFolderPicked("");
                        return;
                    }
                    try {
                        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                                | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
                                | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
                        a.startActivityForResult(intent, FOLDER_CHOOSER_REQUEST);
                    } catch (Exception e) {
                        notifyFolderPicked("");
                    }
                }
            });
        }

        @JavascriptInterface
        public String listBackupFolders() {
            if (!isTrustedOrigin()) return "[]";
            return loadFoldersWithPermissionStatus().toString();
        }

        @JavascriptInterface
        public boolean hasBackupFolderPermission(String id, boolean needWrite) {
            if (!isTrustedOrigin()) return false;
            return isApprovedFolder(id) && hasPersistedPermission(id, needWrite);
        }

        @JavascriptInterface
        public void removeBackupFolder(String id) {
            if (!isTrustedOrigin()) return;
            JSONArray arr = loadFoldersRaw();
            JSONArray next = new JSONArray();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                if (id != null && id.equals(o.optString("id"))) {
                    try {
                        appCtx.getContentResolver().releasePersistableUriPermission(Uri.parse(id),
                                Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                    } catch (Exception ignored) { /* ignore */ }
                    continue;
                }
                next.put(o);
            }
            saveFolders(next);
        }

        @JavascriptInterface
        public void removeAllBackupFolders() {
            if (!isTrustedOrigin()) return;
            JSONArray arr = loadFoldersRaw();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                try {
                    appCtx.getContentResolver().releasePersistableUriPermission(Uri.parse(o.optString("id")),
                            Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                } catch (Exception ignored) { /* ignore */ }
            }
            saveFolders(new JSONArray());
        }

        private boolean isApprovedFolder(String id) {
            if (id == null || id.isEmpty()) return false;
            JSONArray arr = loadFoldersRaw();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o != null && id.equals(o.optString("id"))) return true;
            }
            return false;
        }

        @JavascriptInterface
        public String listBackupFolderFiles(String id) {
            if (!isTrustedOrigin()) return "[]";
            JSONArray out = new JSONArray();
            if (!isApprovedFolder(id)) return out.toString();
            try {
                Uri treeUri = Uri.parse(id);
                String rootDoc = DocumentsContract.getTreeDocumentId(treeUri);
                collectDocs(treeUri, rootDoc, "", 0, new java.util.HashSet<String>(), null, out);
            } catch (Exception ignored) { /* ignore */ }
            return out.toString();
        }

        @JavascriptInterface
        public String startFolderScan(final String id) {
            if (!isTrustedOrigin()) return "ERR:Untrusted origin.";
            if (!isApprovedFolder(id)) return "ERR:Folder is not approved.";
            final String scanId;
            final FolderScanJob job = new FolderScanJob();
            synchronized (BackupWebViewHost.this) {
                if (scanJobs.size() >= MAX_OPEN_STREAMS) {
                    return "ERR:Too many scans running.";
                }
                scanId = "SC" + (++nextScanId);
                scanJobs.put(scanId, job);
            }
            Thread t = new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        Uri treeUri = Uri.parse(id);
                        String rootDoc = DocumentsContract.getTreeDocumentId(treeUri);
                        collectDocs(treeUri, rootDoc, "", 0, new java.util.HashSet<String>(), job, job.files);
                    } catch (Exception e) {
                        job.error = e.getMessage() == null ? "Could not scan folder." : e.getMessage();
                    } finally {
                        job.done = true;
                    }
                }
            }, "cg-scan-" + scanId);
            t.setDaemon(true);
            t.start();
            return scanId;
        }

        @JavascriptInterface
        public String pollFolderScan(String scanId) {
            if (!isTrustedOrigin()) return "{\"done\":true,\"error\":\"Untrusted origin.\",\"count\":0,\"files\":[]}";
            FolderScanJob job;
            synchronized (BackupWebViewHost.this) {
                job = scanJobs.get(scanId);
            }
            if (job == null) return "{\"done\":true,\"error\":\"Scan not found.\",\"count\":0,\"files\":[]}";
            JSONObject res = new JSONObject();
            try {
                res.put("done", job.done);
                res.put("count", job.count);
                res.put("error", job.error == null ? "" : job.error);
                if (job.done) {
                    synchronized (job.files) {
                        res.put("files", job.files);
                    }
                    synchronized (BackupWebViewHost.this) {
                        scanJobs.remove(scanId);
                    }
                }
            } catch (Exception e) {
                return "{\"done\":true,\"error\":\"Scan failed.\",\"count\":0,\"files\":[]}";
            }
            return res.toString();
        }

        @JavascriptInterface
        public void cancelFolderScan(String scanId) {
            if (!isTrustedOrigin()) return;
            FolderScanJob job;
            synchronized (BackupWebViewHost.this) {
                job = scanJobs.remove(scanId);
            }
            if (job != null) job.cancelled = true;
        }

        @JavascriptInterface
        public String beginBackupRead(String folderId, String docId) {
            if (!isTrustedOrigin()) return "ERR:Untrusted origin.";
            if (!isApprovedFolder(folderId)) return "ERR:Folder is not approved.";
            synchronized (BackupWebViewHost.this) {
                if (readStreams.size() >= MAX_OPEN_STREAMS) return "ERR:Too many open files.";
            }
            try {
                Uri treeUri = Uri.parse(folderId);
                ContentResolver resolver = appCtx.getContentResolver();
                if (!AppSecurity.isValidDocIdForTree(resolver, treeUri, docId)) {
                    return "ERR:Invalid document path.";
                }
                Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                InputStream in = resolver.openInputStream(docUri);
                if (in == null) return "ERR:Could not open the file.";
                String rid;
                synchronized (BackupWebViewHost.this) {
                    rid = String.valueOf(++nextReadId);
                    readStreams.put(rid, in);
                }
                return rid;
            } catch (Exception e) {
                return "ERR:Could not open the file.";
            }
        }

        @JavascriptInterface
        public String readBackupChunk(String readId, int maxBytes) {
            if (!isTrustedOrigin()) return "ERR:Untrusted origin.";
            InputStream in;
            synchronized (BackupWebViewHost.this) { in = readStreams.get(readId); }
            if (in == null) return "ERR:Could not read the file.";
            try {
                int cap = Math.max(1024, Math.min(maxBytes, 256 * 1024));
                byte[] buf = new byte[cap];
                int total = 0;
                while (total < cap) {
                    int n = in.read(buf, total, cap - total);
                    if (n < 0) break;
                    total += n;
                }
                if (total <= 0) return "";
                return Base64.encodeToString(buf, 0, total, Base64.NO_WRAP);
            } catch (Exception e) {
                endBackupRead(readId);
                return "ERR:Could not read the file.";
            }
        }

        @JavascriptInterface
        public void endBackupRead(String readId) {
            if (!isTrustedOrigin()) return;
            InputStream in;
            synchronized (BackupWebViewHost.this) { in = readStreams.remove(readId); }
            if (in != null) {
                try { in.close(); } catch (IOException ignored) { /* ignore */ }
            }
        }

        @JavascriptInterface
        public String beginBackupRange(String folderId, String docId) {
            if (!isTrustedOrigin()) return "ERR:Untrusted origin.";
            if (!isApprovedFolder(folderId)) return "ERR:Folder is not approved.";
            synchronized (BackupWebViewHost.this) {
                if (rangeFiles.size() >= MAX_OPEN_STREAMS) return "ERR:Too many open files.";
            }
            android.os.ParcelFileDescriptor pfd = null;
            FileInputStream fis = null;
            try {
                Uri treeUri = Uri.parse(folderId);
                ContentResolver resolver = appCtx.getContentResolver();
                if (!AppSecurity.isValidDocIdForTree(resolver, treeUri, docId)) {
                    return "ERR:Invalid document path.";
                }
                Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                pfd = resolver.openFileDescriptor(docUri, "r");
                if (pfd == null) return "ERR:Could not open the file.";
                long size = pfd.getStatSize();
                fis = new FileInputStream(pfd.getFileDescriptor());
                FileChannel ch = fis.getChannel();
                if (size < 0 && ch != null) {
                    try { size = ch.size(); } catch (IOException ignored) { /* leave -1 */ }
                }
                RangeFile rf = new RangeFile(docUri, pfd, fis, ch, size);
                String rid;
                synchronized (BackupWebViewHost.this) {
                    rid = "RG" + (++nextRangeId);
                    rangeFiles.put(rid, rf);
                }
                JSONObject res = new JSONObject();
                res.put("id", rid);
                res.put("size", size);
                return res.toString();
            } catch (Exception e) {
                if (fis != null) {
                    try { fis.close(); } catch (IOException ignored) { /* ignore */ }
                }
                if (pfd != null) {
                    try { pfd.close(); } catch (IOException ignored) { /* ignore */ }
                }
                return "ERR:Could not open the file.";
            }
        }

        @JavascriptInterface
        public String readBackupRangeAt(String rangeId, double offsetDouble, int length) {
            if (!isTrustedOrigin()) return "ERR:Untrusted origin.";
            RangeFile rf;
            synchronized (BackupWebViewHost.this) { rf = rangeFiles.get(rangeId); }
            if (rf == null) return "ERR:File handle closed.";
            if (Double.isNaN(offsetDouble) || Double.isInfinite(offsetDouble) || offsetDouble < 0) {
                return "ERR:Invalid offset.";
            }
            long offset = (long) Math.floor(offsetDouble);
            int cap = Math.max(1024, Math.min(length, 512 * 1024));
            int total = 0;
            synchronized (rf) {
                byte[] buf = rf.ensureBuf(cap);
                // Fast path 1: pread64 positional read (zero syscall seek overhead).
                if (rf.positionalOk && rf.channel != null) {
                    try {
                        ByteBuffer bb = ByteBuffer.wrap(buf, 0, cap);
                        while (total < cap) {
                            int n = rf.channel.read(bb, offset + total);
                            if (n < 0) break;
                            if (n == 0) continue;
                            total += n;
                        }
                        if (total <= 0) return "";
                        return Base64.encodeToString(buf, 0, total, Base64.NO_WRAP);
                    } catch (Exception ignored) {
                        rf.positionalOk = false;
                        total = 0;
                    }
                }
                // Fast path 2: lseek + read (works on some Android FUSE providers where pread fails).
                if (rf.seekable && rf.channel != null) {
                    try {
                        rf.channel.position(offset);
                        ByteBuffer bb = ByteBuffer.wrap(buf, 0, cap);
                        while (total < cap) {
                            int n = rf.channel.read(bb);
                            if (n < 0) break;
                            if (n == 0) continue;
                            total += n;
                        }
                        if (total <= 0) return "";
                        return Base64.encodeToString(buf, 0, total, Base64.NO_WRAP);
                    } catch (Exception ignored) {
                        rf.seekable = false;
                        total = 0;
                    }
                }
                // O(N) fallback for non-seekable providers: keep sequential InputStream cursor open
                // instead of reopening and skipping from byte 0 on every chunk!
                try {
                    if (rf.seqIn == null || offset < rf.seqOffset) {
                        rf.closeSeqQuietly();
                        rf.seqIn = appCtx.getContentResolver().openInputStream(rf.docUri);
                        rf.seqOffset = 0L;
                    }
                    if (rf.seqIn == null) return "ERR:Could not read the file.";
                    long remainingSkip = offset - rf.seqOffset;
                    while (remainingSkip > 0) {
                        long skipped = rf.seqIn.skip(remainingSkip);
                        if (skipped > 0) {
                            remainingSkip -= skipped;
                            rf.seqOffset += skipped;
                        } else {
                            int b = rf.seqIn.read();
                            if (b < 0) return "";
                            remainingSkip -= 1;
                            rf.seqOffset += 1;
                        }
                    }
                    while (total < cap) {
                        int n = rf.seqIn.read(buf, total, cap - total);
                        if (n < 0) break;
                        total += n;
                        rf.seqOffset += n;
                    }
                    if (total <= 0) return "";
                    return Base64.encodeToString(buf, 0, total, Base64.NO_WRAP);
                } catch (Exception e) {
                    rf.closeSeqQuietly();
                    return "ERR:Could not read the file.";
                }
            }
        }

        @JavascriptInterface
        public void endBackupRange(String rangeId) {
            if (!isTrustedOrigin()) return;
            RangeFile rf;
            synchronized (BackupWebViewHost.this) { rf = rangeFiles.remove(rangeId); }
            if (rf != null) {
                synchronized (rf) {
                    rf.closeQuietly();
                }
            }
        }

        @JavascriptInterface
        public String getResumeJournal() {
            if (!isTrustedOrigin()) return "{}";
            synchronized (resumeLock) {
                if (!resumeLoaded) {
                    try {
                        SharedPreferences sp = appCtx.getSharedPreferences(RESUME_PREFS, Context.MODE_PRIVATE);
                        String raw = sp.getString(RESUME_KEY, "{}");
                        latestResumeJson = (raw == null || raw.isEmpty()) ? "{}" : raw;
                    } catch (Exception e) {
                        latestResumeJson = "{}";
                    }
                    resumeLoaded = true;
                }
                return latestResumeJson;
            }
        }

        @JavascriptInterface
        public boolean setResumeJournal(String json) {
            if (!isTrustedOrigin()) return false;
            if (json == null || json.length() > MAX_RESUME_JSON_BYTES) return false;
            // Update in-memory immediately and commit asynchronously on a dedicated writer thread
            // so flash fsync never stalls the WebView JS thread or parallel upload sockets.
            synchronized (resumeLock) {
                latestResumeJson = json;
                resumeCleared = false;
                resumeLoaded = true;
                scheduleResumeFlushLocked();
            }
            return true;
        }

        @JavascriptInterface
        public void clearResumeJournal() {
            if (!isTrustedOrigin()) return;
            synchronized (resumeLock) {
                latestResumeJson = "{}";
                resumeCleared = true;
                resumeLoaded = true;
                scheduleResumeFlushLocked();
            }
        }

        @JavascriptInterface
        public String deleteBackupFile(String folderId, String docId) {
            if (!isTrustedOrigin()) return "Untrusted origin.";
            if (!isApprovedFolder(folderId)) return "Folder is not approved.";
            try {
                Uri treeUri = Uri.parse(folderId);
                ContentResolver resolver = appCtx.getContentResolver();
                if (!AppSecurity.isValidDocIdForTree(resolver, treeUri, docId)) {
                    return "Invalid document path.";
                }
                Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                boolean ok = DocumentsContract.deleteDocument(resolver, docUri);
                return ok ? "" : "Could not delete the file.";
            } catch (Exception e) {
                return "Could not delete the file.";
            }
        }

        @JavascriptInterface
        public String beginNativeVideo(String name, String mime) {
            if (!isTrustedOrigin()) return "ERR:Untrusted origin.";
            synchronized (BackupWebViewHost.this) {
                if (nativeVideoStreams.size() >= MAX_OPEN_STREAMS) return "ERR:Too many open videos.";
            }
            try {
                String safeName = AppSecurity.safeFileName(name == null || name.trim().isEmpty() ? "video.mp4" : name);
                File dir = appCtx.getCacheDir();
                if (dir == null) return "ERR:Could not create the video file.";
                int idNum;
                synchronized (BackupWebViewHost.this) { idNum = ++nextNativeVideoId; }
                File f = new File(dir, "nativevideo_" + idNum + "_" + safeName);
                FileOutputStream out = new FileOutputStream(f);
                String id = "NV" + idNum;
                synchronized (BackupWebViewHost.this) {
                    nativeVideoStreams.put(id, out);
                    nativeVideoFiles.put(id, f);
                }
                return id;
            } catch (Exception e) {
                return "ERR:Could not create the video file.";
            }
        }

        @JavascriptInterface
        public String writeNativeVideoChunk(String id, String base64) {
            if (!isTrustedOrigin()) return "Untrusted origin.";
            OutputStream out;
            synchronized (BackupWebViewHost.this) { out = nativeVideoStreams.get(id); }
            if (out == null) return "Could not write the video.";
            try {
                if (base64 == null || base64.length() > 4 * 1024 * 1024) return "Chunk too large.";
                out.write(Base64.decode(base64, Base64.DEFAULT));
                return "";
            } catch (Exception e) {
                abortNativeVideo(id);
                return "Could not write the video.";
            }
        }

        @JavascriptInterface
        public String endNativeVideo(String id) {
            if (!isTrustedOrigin()) return "Untrusted origin.";
            OutputStream out;
            File f;
            synchronized (BackupWebViewHost.this) {
                out = nativeVideoStreams.remove(id);
                f = nativeVideoFiles.remove(id);
            }
            if (out == null || f == null) return "Could not play the video.";
            try {
                out.flush();
                out.close();
            } catch (IOException ignored) { /* ignore */ }
            final File file = f;
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent i = new Intent(appCtx, VideoPlayerActivity.class);
                        i.putExtra(VideoPlayerActivity.EXTRA_PATH, file.getAbsolutePath());
                        MainActivity a = activityRef.get();
                        if (a != null) {
                            a.startActivity(i);
                        } else {
                            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            appCtx.startActivity(i);
                        }
                    } catch (Exception e) {
                        showToast("Could not open the video player.");
                    }
                }
            });
            return "";
        }

        @JavascriptInterface
        public void abortNativeVideo(String id) {
            if (!isTrustedOrigin()) return;
            OutputStream out;
            File f;
            synchronized (BackupWebViewHost.this) {
                out = nativeVideoStreams.remove(id);
                f = nativeVideoFiles.remove(id);
            }
            if (out != null) {
                try { out.close(); } catch (IOException ignored) { /* ignore */ }
            }
            if (f != null) {
                try { f.delete(); } catch (Exception ignored) { /* ignore */ }
            }
        }

        @JavascriptInterface
        public void startBackupService(int total, String current) {
            if (!isTrustedOrigin()) return;
            BackupForegroundService.startActive(appCtx, total, current);
        }

        @JavascriptInterface
        public void showBackupProgress(int done, int total, String current) {
            if (!isTrustedOrigin()) return;
            BackupForegroundService.updateProgress(appCtx, done, total, current);
        }

        @JavascriptInterface
        public void showBackupProgressPct(int done, int total, int filePct, String current) {
            if (!isTrustedOrigin()) return;
            BackupForegroundService.updateProgressPct(appCtx, done, total, filePct, current);
        }

        @JavascriptInterface
        public void showBackupResult(int okCount, int failCount, String details) {
            if (!isTrustedOrigin()) return;
            BackupForegroundService.finish(appCtx, true, okCount, failCount, details);
        }

        @JavascriptInterface
        public void clearBackupNotification() {
            if (!isTrustedOrigin()) return;
            NotificationManager nm = (NotificationManager) appCtx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.cancel(BackupForegroundService.BACKUP_NOTIF_ID);
                nm.cancel(BackupForegroundService.RESULT_NOTIF_ID);
                nm.cancel(BackupAlarmReceiver.NOTIF_ID);
            }
        }

        @JavascriptInterface
        public void backupCompleted() {
            if (!isTrustedOrigin()) return;
            BackupAlarmReceiver.scheduleAfterToday(appCtx);
            BackupForegroundService.finish(appCtx, false, 0, 0, null);
        }

        @JavascriptInterface
        public void notifyBackupIdle() {
            if (!isTrustedOrigin()) return;
            // Do not kill a headless scheduled run during its initial hydration window while React loads folders/accounts.
            if (BackupForegroundService.isInScheduledGraceWindow()) return;
            if (BackupForegroundService.isRunning() && !BackupForegroundService.isBackupActive()) {
                BackupForegroundService.finish(appCtx, false, 0, 0, null);
            }
        }

        @JavascriptInterface
        public void reportScheduledSkip(String reason) {
            if (!isTrustedOrigin()) return;
            String msg = (reason == null || reason.trim().isEmpty()) ? "Skipped" : reason.trim();
            BackupForegroundService.finish(appCtx, false, 0, 0, msg);
        }

        @JavascriptInterface
        public String getScheduleDebugInfo() {
            if (!isTrustedOrigin()) return "{}";
            return BackupAlarmReceiver.getScheduleDebugJson(appCtx);
        }

        @JavascriptInterface
        public void testScheduledBackupNow() {
            if (!isTrustedOrigin()) return;
            BackupAlarmReceiver.setLastStatus(appCtx, "Test trigger started");
            BackupForegroundService.startScheduled(appCtx);
        }

        @JavascriptInterface
        public boolean isBackupServiceRunning() {
            if (!isTrustedOrigin()) return false;
            return BackupForegroundService.isRunning();
        }

        @JavascriptInterface
        public boolean canScheduleExactAlarms() {
            if (!isTrustedOrigin()) return false;
            return BackupAlarmReceiver.canScheduleExactAlarms(appCtx);
        }

        @JavascriptInterface
        public void openExactAlarmSettings() {
            if (!isTrustedOrigin()) return;
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        try {
                            Intent i = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
                                    Uri.parse("package:" + appCtx.getPackageName()));
                            MainActivity a = activityRef.get();
                            if (a != null) a.startActivity(i);
                            else {
                                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                appCtx.startActivity(i);
                            }
                            return;
                        } catch (Exception ignored) { /* fallback below */ }
                    }
                    openAppDetails();
                }
            });
        }

        private void openAppDetails() {
            try {
                Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + appCtx.getPackageName()));
                MainActivity a = activityRef.get();
                if (a != null) a.startActivity(i);
                else {
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    appCtx.startActivity(i);
                }
            } catch (Exception ignored) { /* ignore */ }
        }

        @JavascriptInterface
        public String getNotificationPermission() {
            if (!isTrustedOrigin()) return "denied";
            try {
                if (Build.VERSION.SDK_INT >= 33) {
                    return appCtx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
                            ? "granted" : "denied";
                }
                NotificationManager nm = (NotificationManager) appCtx.getSystemService(Context.NOTIFICATION_SERVICE);
                return (nm == null || nm.areNotificationsEnabled()) ? "granted" : "denied";
            } catch (Exception e) {
                return "granted";
            }
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            if (!isTrustedOrigin()) return;
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    MainActivity a = activityRef.get();
                    if (a != null && Build.VERSION.SDK_INT >= 33) {
                        try {
                            a.requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, NOTIF_PERM_REQUEST);
                            return;
                        } catch (Exception ignored) { /* fallback below */ }
                    }
                    openNotificationSettings();
                }
            });
        }

        @JavascriptInterface
        public void openNotificationSettings() {
            if (!isTrustedOrigin()) return;
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                        i.putExtra(Settings.EXTRA_APP_PACKAGE, appCtx.getPackageName());
                        MainActivity a = activityRef.get();
                        if (a != null) a.startActivity(i);
                        else {
                            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            appCtx.startActivity(i);
                        }
                    } catch (Exception e) {
                        openAppDetails();
                    }
                }
            });
        }

        @JavascriptInterface
        public void setScreenOrientation(final String mode) {
            if (!isTrustedOrigin()) return;
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    MainActivity a = activityRef.get();
                    if (a == null) return;
                    try {
                        if ("portrait".equals(mode)) {
                            a.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT);
                        } else if ("landscape".equals(mode)) {
                            a.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                        } else {
                            a.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                        }
                    } catch (Exception ignored) { /* ignore */ }
                }
            });
        }

        @JavascriptInterface
        public void setAutoBackupEnabled(boolean enabled) {
            if (!isTrustedOrigin()) return;
            BackupAlarmReceiver.setEnabled(appCtx, enabled);
        }

        @JavascriptInterface
        public void setAutoBackupTime(String time) {
            if (!isTrustedOrigin()) return;
            BackupAlarmReceiver.setTime(appCtx, time);
        }

        @JavascriptInterface
        public boolean isBatteryOptimizationIgnored() {
            if (!isTrustedOrigin()) return true;
            try {
                PowerManager pm = (PowerManager) appCtx.getSystemService(Context.POWER_SERVICE);
                return pm == null || pm.isIgnoringBatteryOptimizations(appCtx.getPackageName());
            } catch (Exception e) {
                return true;
            }
        }

        @JavascriptInterface
        public void requestIgnoreBatteryOptimizations() {
            if (!isTrustedOrigin()) return;
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                Uri.parse("package:" + appCtx.getPackageName()));
                        MainActivity a = activityRef.get();
                        if (a != null) a.startActivity(i);
                        else {
                            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            appCtx.startActivity(i);
                        }
                        return;
                    } catch (Exception ignored) { /* fallback below */ }
                    try {
                        Intent i = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                        MainActivity a = activityRef.get();
                        if (a != null) a.startActivity(i);
                        else {
                            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            appCtx.startActivity(i);
                        }
                        return;
                    } catch (Exception ignored) { /* fallback below */ }
                    openAppDetails();
                }
            });
        }

        @JavascriptInterface
        public void toast(String text) {
            if (!isTrustedOrigin() || text == null) return;
            showToast(text);
        }
    }
}
