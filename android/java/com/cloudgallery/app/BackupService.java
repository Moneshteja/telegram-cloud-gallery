package com.cloudgallery.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;

public class BackupService extends Service {
    private static final String CHANNEL_ID = "cg_backup";
    private static final int NOTIF_ID = 42;

    private static final String APP_HOST = "moneshteja.github.io";
    private static final String APP_PATH = "/telegram-cloud-gallery/";
    private static final String APP_URL = "https://" + APP_HOST + APP_PATH;
    private static final String BACKUP_URL = APP_URL + "?view=backup";

    public static final String PREFS = "cg_backup_service";
    public static final String KEY_AUTO = "auto_backup_enabled";

    private WebView webView;
    private PowerManager.WakeLock wakeLock;
    private Handler keepAliveHandler;
    private Runnable keepAliveRunnable;

    public static void setAutoEnabled(Context ctx, boolean enabled) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_AUTO, enabled).apply();
        Intent i = new Intent(ctx, BackupService.class);
        if (enabled) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
        } else {
            ctx.stopService(i);
        }
    }

    public static boolean isAutoEnabled(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_AUTO, false);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "cg:backup");
            wakeLock.setReferenceCounted(false);
            try { wakeLock.acquire(); } catch (Exception ignored) { /* ignore */ }
        }

        webView = new WebView(getApplicationContext());
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        webView.addJavascriptInterface(new Bridge(getApplicationContext()), "AndroidGallery");
        webView.setWebViewClient(new WebViewClient());
        webView.loadUrl(BACKUP_URL);
        try { webView.onResume(); } catch (Exception ignored) { /* ignore */ }
        try { WebView.resumeTimers(); } catch (Exception ignored) { /* ignore */ }
        keepAliveHandler = new Handler(Looper.getMainLooper());
        keepAliveRunnable = new Runnable() {
            @Override
            public void run() {
                if (webView == null) return;
                try { webView.resumeTimers(); } catch (Exception ignored) { /* ignore */ }
                try { WebView.resumeTimers(); } catch (Exception ignored) { /* ignore */ }
                try { webView.onResume(); } catch (Exception ignored) { /* ignore */ }
                keepAliveHandler.postDelayed(this, 30000);
            }
        };
        keepAliveHandler.postDelayed(keepAliveRunnable, 60000);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Notification n = buildNotification();
        try {
            startForeground(NOTIF_ID, n);
        } catch (Exception ignored) {
            /* permission missing; keep running without foreground if possible */
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        try {
            if (keepAliveHandler != null && keepAliveRunnable != null) {
                keepAliveHandler.removeCallbacks(keepAliveRunnable);
            }
        } catch (Exception ignored) { /* ignore */ }
        try {
            if (webView != null) {
                webView.removeJavascriptInterface("AndroidGallery");
                webView.destroy();
                webView = null;
            }
        } catch (Exception ignored) { /* ignore */ }
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Exception ignored) { /* ignore */ }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Backup", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Keeps scheduled backups running.");
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private Notification buildNotification() {
        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            b = new Notification.Builder(this, CHANNEL_ID);
        } else {
            b = new Notification.Builder(this);
        }
        b.setContentTitle("Telegram Cloud Gallery")
         .setContentText("Scheduled backup is active.")
         .setSmallIcon(android.R.drawable.stat_sys_upload)
         .setOngoing(true);
        return b.build();
    }

    private static class Bridge {
        private final Context ctx;

        Bridge(Context ctx) { this.ctx = ctx; }

        @JavascriptInterface
        public String listBackupFolders() {
            return BackupFiles.loadFolders(ctx).toString();
        }

        @JavascriptInterface
        public void removeBackupFolder(String id) {
            BackupFiles.removeFolder(ctx, id);
        }

        @JavascriptInterface
        public void removeAllBackupFolders() {
            BackupFiles.removeAllFolders(ctx);
        }

        @JavascriptInterface
        public String listBackupFolderFiles(String id) {
            return BackupFiles.listFolderFiles(ctx, id);
        }

        @JavascriptInterface
        public String beginBackupRead(String folderId, String docId) {
            return BackupFiles.beginRead(ctx, folderId, docId);
        }

        @JavascriptInterface
        public String readBackupChunk(String readId, int maxBytes) {
            return BackupFiles.readChunk(readId, maxBytes);
        }

        @JavascriptInterface
        public void endBackupRead(String readId) {
            BackupFiles.endRead(readId);
        }

        @JavascriptInterface
        public String deleteBackupFile(String folderId, String docId) {
            return BackupFiles.deleteFile(ctx, folderId, docId);
        }

        @JavascriptInterface
        public void toast(String text) {
            /* no-op in background */
        }
    }
}