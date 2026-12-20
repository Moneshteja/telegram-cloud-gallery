package com.cloudgallery.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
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
    private static final int JOB_ID = 9001;

    private static final String APP_HOST = "moneshteja.github.io";
    private static final String APP_PATH = "/telegram-cloud-gallery/";
    private static final String APP_URL = "https://" + APP_HOST + APP_PATH;
    private static final String BACKUP_URL = APP_URL + "?view=backup";

    private static final long MAX_RUN_MS = 10 * 60 * 1000L;

    public static final String PREFS = "cg_backup_service";
    public static final String KEY_AUTO = "auto_backup_enabled";

    private WebView webView;
    private PowerManager.WakeLock wakeLock;
    private Handler watchdogHandler;
    private Runnable watchdogRunnable;

    public static void setAutoEnabled(Context ctx, boolean enabled) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_AUTO, enabled).apply();
        if (enabled) {
            scheduleBackupJob(ctx);
            Intent i = new Intent(ctx, BackupService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
        } else {
            cancelBackupJob(ctx);
            try { ctx.stopService(new Intent(ctx, BackupService.class)); } catch (Exception ignored) { /* ignore */ }
        }
    }

    public static boolean isAutoEnabled(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_AUTO, false);
    }

    public static void scheduleBackupJob(Context ctx) {
        JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (js == null) return;
        ComponentName cn = new ComponentName(ctx, BackupJobService.class);
        JobInfo.Builder b = new JobInfo.Builder(JOB_ID, cn);
        b.setPeriodic(15 * 60 * 1000L);
        b.setPersisted(true);
        b.setRequiresCharging(false);
        b.setRequiresDeviceIdle(false);
        b.setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY);
        try { js.schedule(b.build()); } catch (Exception ignored) { /* ignore */ }
    }

    public static void cancelBackupJob(Context ctx) {
        JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (js != null) {
            try { js.cancel(JOB_ID); } catch (Exception ignored) { /* ignore */ }
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "cg:backup");
            wakeLock.setReferenceCounted(false);
            try { wakeLock.acquire(10 * 60 * 1000L); } catch (Exception ignored) { /* ignore */ }
        }

        webView = new WebView(getApplicationContext());
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, android.webkit.WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                String host = uri.getHost();
                String path = uri.getPath();
                if ("https".equalsIgnoreCase(scheme) && APP_HOST.equalsIgnoreCase(host)
                        && path != null && (path.startsWith(APP_PATH)
                        || path.equals(APP_PATH.substring(0, APP_PATH.length() - 1)))) {
                    return false;
                }
                return true;
            }
        });
        webView.addJavascriptInterface(new Bridge(getApplicationContext(), this), "AndroidGallery");
        webView.loadUrl(BACKUP_URL);

        watchdogHandler = new Handler(Looper.getMainLooper());
        watchdogRunnable = new Runnable() {
            @Override
            public void run() {
                stopSelf();
            }
        };
        watchdogHandler.postDelayed(watchdogRunnable, MAX_RUN_MS);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Notification n = buildNotification();
        try {
            startForeground(NOTIF_ID, n);
        } catch (Exception ignored) {
            /* permission missing; keep running without foreground if possible */
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        try {
            if (watchdogHandler != null && watchdogRunnable != null) {
                watchdogHandler.removeCallbacks(watchdogRunnable);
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
        private final Service service;

        Bridge(Context ctx, Service service) { this.ctx = ctx; this.service = service; }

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
        public void notifyBackupIdle() {
            new Handler(Looper.getMainLooper()).post(new Runnable() {
                @Override
                public void run() {
                    try { service.stopSelf(); } catch (Exception ignored) { /* ignore */ }
                }
            });
        }

        @JavascriptInterface
        public void toast(String text) {
            /* no-op in background */
        }
    }
}