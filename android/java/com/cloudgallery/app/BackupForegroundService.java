package com.cloudgallery.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

/**
 * Foreground Service (type=dataSync) that runs ONLY while a backup is actively running.
 * - Idle / browsing gallery: service is NOT running at all.
 * - Manual backup started and user switches apps, locks the screen, or closes/swipes app: service
 *   keeps the shared backup WebView alive (unpaused timers, renderer priority IMPORTANT, spoofed
 *   screen/visibility/focus state, partial WakeLock, WifiLock) with live progress notification
 *   until all files finish or cancel.
 * - Scheduled alarm fires with app closed: BackupAlarmReceiver starts this service headless,
 *   which loads ?view=backup&autostart=1 in BackupWebViewHost, runs the backup, then stops itself.
 */
public class BackupForegroundService extends Service {
    static final String BACKUP_CHANNEL_ID = "cg_backup_progress";
    static final int BACKUP_NOTIF_ID = 8001;
    static final int RESULT_NOTIF_ID = 8002;

    static final String ACTION_START_ACTIVE = "com.cloudgallery.app.FGS_START_ACTIVE";
    static final String ACTION_START_SCHEDULED = "com.cloudgallery.app.FGS_START_SCHEDULED";
    static final String ACTION_UPDATE_PROGRESS = "com.cloudgallery.app.FGS_UPDATE_PROGRESS";
    static final String ACTION_FINISH = "com.cloudgallery.app.FGS_FINISH";
    static final String ACTION_CANCEL = "com.cloudgallery.app.FGS_CANCEL";

    private static final String EXTRA_DONE = "done";
    private static final String EXTRA_TOTAL = "total";
    private static final String EXTRA_CURRENT = "current";
    private static final String EXTRA_SHOW_RESULT = "show_result";
    private static final String EXTRA_OK = "ok";
    private static final String EXTRA_FAIL = "fail";
    private static final String EXTRA_DETAILS = "details";

    private static final long WAKELOCK_MAX_MS = 30L * 60L * 1000L; // 30 min rolling safety cap
    private static final long WAKELOCK_RENEW_MS = 10L * 60L * 1000L; // renew every 10 min while uploading
    private static final long SCHEDULED_STARTUP_WATCHDOG_MS = 90L * 1000L; // 90s to start uploading
    private static final long SCHEDULED_HYDRATION_GRACE_MS = 20L * 1000L; // 20s grace for WebView/React hydration
    private static final long STALL_WATCHDOG_MS = 10L * 60L * 1000L; // 10 min without progress
    private static final long CANCEL_HARD_STOP_MS = 5L * 1000L; // 5s grace period for JS cancel
    private static final long BG_KEEPALIVE_TICK_MS = 2000L; // keep WebView timers & priority alive while uploading

    private static volatile boolean running = false;
    private static volatile boolean backupActive = false;
    private static volatile long scheduledStartedAt = 0L;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private PowerManager.WakeLock wakeLock;
    private long wakeLockAcquiredAt = 0L;
    private WifiManager.WifiLock wifiLock;
    private boolean foregroundStarted = false;
    private boolean scheduledLaunch = false;
    private boolean screenReceiverRegistered = false;

    private final Runnable screenOffReassert = new Runnable() {
        @Override
        public void run() {
            if (!running || (!backupActive && !scheduledLaunch)) return;
            acquireWakeLock();
            BackupWebViewHost.get(getApplicationContext()).keepWebViewAwake();
        }
    };

    private final BroadcastReceiver screenStateReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null || !running || (!backupActive && !scheduledLaunch)) return;
            String action = intent.getAction();
            if (Intent.ACTION_SCREEN_OFF.equals(action)) {
                acquireWakeLock();
                BackupWebViewHost.get(getApplicationContext()).onScreenPowerChanged(true);
                handler.removeCallbacks(screenOffReassert);
                handler.postDelayed(screenOffReassert, 300L);
                handler.postDelayed(screenOffReassert, 1000L);
            } else if (Intent.ACTION_SCREEN_ON.equals(action)) {
                handler.removeCallbacks(screenOffReassert);
                BackupWebViewHost.get(getApplicationContext()).onScreenPowerChanged(false);
            }
        }
    };

    private final Runnable bgKeepAliveTick = new Runnable() {
        @Override
        public void run() {
            if (!running || (!backupActive && !scheduledLaunch)) return;
            acquireWakeLock();
            BackupWebViewHost.get(getApplicationContext()).keepWebViewAwake();
            handler.postDelayed(this, BG_KEEPALIVE_TICK_MS);
        }
    };

    private final Runnable startupWatchdog = new Runnable() {
        @Override
        public void run() {
            // Scheduled run never began uploading (e.g. offline, signed out, or no new files).
            if (!backupActive) {
                finishAndStop(false, 0, 0, "Scheduled run stopped: no backup started within 90s");
            }
        }
    };

    private final Runnable stallWatchdog = new Runnable() {
        @Override
        public void run() {
            finishAndStop(true, 0, 1, "Backup timed out while waiting for progress.");
        }
    };

    private final Runnable cancelHardStop = new Runnable() {
        @Override
        public void run() {
            finishAndStop(false, 0, 0, "Cancelled");
        }
    };

    public static boolean isRunning() {
        return running;
    }

    public static boolean isBackupActive() {
        return backupActive;
    }

    public static boolean isInScheduledGraceWindow() {
        long t = scheduledStartedAt;
        return t > 0L && (System.currentTimeMillis() - t) < SCHEDULED_HYDRATION_GRACE_MS;
    }

    private static volatile java.lang.ref.WeakReference<BackupForegroundService> activeRef =
            new java.lang.ref.WeakReference<BackupForegroundService>(null);
    private static volatile long lastNotifUpdateMs = 0L;
    private static volatile int lastNotifDone = -1;

    public static void startActive(Context ctx, int total, String current) {
        Intent i = new Intent(ctx, BackupForegroundService.class);
        i.setAction(ACTION_START_ACTIVE);
        i.putExtra(EXTRA_TOTAL, total);
        i.putExtra(EXTRA_CURRENT, current == null ? "" : current);
        startCompat(ctx, i);
    }

    public static void startScheduled(Context ctx) {
        Intent i = new Intent(ctx, BackupForegroundService.class);
        i.setAction(ACTION_START_SCHEDULED);
        startCompat(ctx, i);
    }

    public static void updateProgress(Context ctx, int done, int total, String current) {
        updateProgressPct(ctx, done, total, -1, current);
    }

    public static void updateProgressPct(Context ctx, int done, int total, int filePct, String current) {
        long now = System.currentTimeMillis();
        BackupForegroundService svc = activeRef.get();
        if (svc != null && running) {
            final int fDone = done;
            final int fTotal = total;
            final int fPct = filePct;
            final String fCurrent = current == null ? "" : current;
            backupActive = true;
            boolean importantEdge = (fPct == 0) || (fPct == 100) || (fDone != lastNotifDone) || (fTotal > 0 && fDone >= fTotal);
            if (!importantEdge && now - lastNotifUpdateMs < 150L) {
                svc.handler.post(new Runnable() {
                    @Override
                    public void run() {
                        BackupForegroundService s = activeRef.get();
                        if (s != null) s.resetStallWatchdog();
                    }
                });
                return;
            }
            lastNotifUpdateMs = now;
            lastNotifDone = fDone;
            svc.handler.post(new Runnable() {
                @Override
                public void run() {
                    BackupForegroundService s = activeRef.get();
                    if (s == null || !running) return;
                    s.handler.removeCallbacks(s.startupWatchdog);
                    s.handler.removeCallbacks(s.cancelHardStop);
                    s.resetStallWatchdog();
                    int progressVal = 0;
                    int progressMax = 0;
                    String title = "Backing up to Telegram";
                    String text = !fCurrent.isEmpty() ? fCurrent : "Backing up…";
                    if (fTotal > 0 && fPct >= 0) {
                        // Match the in-app progress bar 1-to-1: show the active file's exact % and fill.
                        int clampedPct = Math.max(0, Math.min(100, fPct));
                        progressMax = 100;
                        progressVal = clampedPct;
                        if (fTotal == 1) {
                            title = "Backing up · " + clampedPct + "%";
                        } else {
                            int fileIdx = Math.min(fTotal, Math.max(1, fDone + (clampedPct < 100 ? 1 : 0)));
                            title = "Backing up " + fileIdx + "/" + fTotal + " · " + clampedPct + "%";
                        }
                    } else if (fTotal > 0) {
                        progressMax = fTotal;
                        progressVal = Math.max(0, Math.min(fDone, fTotal));
                        if (fTotal == 100) {
                            title = "Backing up · " + progressVal + "%";
                        } else {
                            title = "Backing up " + progressVal + "/" + fTotal;
                        }
                    }
                    Notification n = s.buildProgressNotification(title, text, progressVal, progressMax);
                    if (!s.foregroundStarted) {
                        s.promoteForeground(n);
                    } else {
                        NotificationManager nm = (NotificationManager) s.getSystemService(Context.NOTIFICATION_SERVICE);
                        if (nm != null) nm.notify(BACKUP_NOTIF_ID, n);
                    }
                }
            });
            return;
        }
        Intent i = new Intent(ctx, BackupForegroundService.class);
        i.setAction(ACTION_UPDATE_PROGRESS);
        i.putExtra(EXTRA_DONE, done);
        i.putExtra(EXTRA_TOTAL, total);
        i.putExtra(EXTRA_CURRENT, current == null ? "" : current);
        startCompat(ctx, i);
    }

    public static void finish(Context ctx, boolean showResult, int okCount, int failCount, String details) {
        if (!running && !showResult) {
            backupActive = false;
            return;
        }
        if (!running && showResult) {
            postResultNotification(ctx, okCount, failCount, details);
            return;
        }
        Intent i = new Intent(ctx, BackupForegroundService.class);
        i.setAction(ACTION_FINISH);
        i.putExtra(EXTRA_SHOW_RESULT, showResult);
        i.putExtra(EXTRA_OK, okCount);
        i.putExtra(EXTRA_FAIL, failCount);
        i.putExtra(EXTRA_DETAILS, details == null ? "" : details);
        try {
            ctx.startService(i);
        } catch (Exception e) {
            backupActive = false;
            if (showResult) postResultNotification(ctx, okCount, failCount, details);
        }
    }

    private static void startCompat(Context ctx, Intent i) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
        } catch (Exception e) {
            BackupAlarmReceiver.setLastStatus(ctx, "FGS blocked: " + e.getClass().getSimpleName());
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        running = true;
        activeRef = new java.lang.ref.WeakReference<BackupForegroundService>(this);
        registerScreenReceiver();
    }

    private void registerScreenReceiver() {
        if (screenReceiverRegistered) return;
        try {
            IntentFilter filter = new IntentFilter();
            filter.addAction(Intent.ACTION_SCREEN_OFF);
            filter.addAction(Intent.ACTION_SCREEN_ON);
            if (Build.VERSION.SDK_INT >= 33) {
                registerReceiver(screenStateReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(screenStateReceiver, filter);
            }
            screenReceiverRegistered = true;
        } catch (Exception ignored) { /* ignore */ }
    }

    private void unregisterScreenReceiver() {
        if (!screenReceiverRegistered) return;
        try {
            unregisterReceiver(screenStateReceiver);
        } catch (Exception ignored) { /* ignore */ }
        screenReceiverRegistered = false;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_START_ACTIVE.equals(action)) {
            int total = intent.getIntExtra(EXTRA_TOTAL, 0);
            String current = intent.getStringExtra(EXTRA_CURRENT);
            scheduledLaunch = false;
            backupActive = true;
            BackupAlarmReceiver.setLastStatus(this, "Uploading " + total + " file(s)");
            handler.removeCallbacks(startupWatchdog);
            handler.removeCallbacks(cancelHardStop);
            resetStallWatchdog();
            acquireWakeLock();
            startBgKeepAliveTick();
            String text = total > 0
                    ? ("0/" + total + (current != null && !current.isEmpty() ? "  ·  " + current : ""))
                    : "Backing up…";
            promoteForeground(buildProgressNotification("Backing up to Telegram", text, 0, total));
        } else if (ACTION_START_SCHEDULED.equals(action)) {
            scheduledLaunch = true;
            scheduledStartedAt = System.currentTimeMillis();
            BackupAlarmReceiver.setLastStatus(this, "Checking scheduled backup in background");
            acquireWakeLock();
            startBgKeepAliveTick();
            promoteForeground(buildProgressNotification("Scheduled backup", "Checking for new files…", 0, 0));
            handler.removeCallbacks(startupWatchdog);
            handler.postDelayed(startupWatchdog, SCHEDULED_STARTUP_WATCHDOG_MS);
            BackupWebViewHost.get(getApplicationContext()).startHeadlessScheduledRun();
        } else if (ACTION_UPDATE_PROGRESS.equals(action)) {
            int done = intent.getIntExtra(EXTRA_DONE, 0);
            int total = intent.getIntExtra(EXTRA_TOTAL, 0);
            String current = intent.getStringExtra(EXTRA_CURRENT);
            backupActive = true;
            handler.removeCallbacks(startupWatchdog);
            handler.removeCallbacks(cancelHardStop);
            resetStallWatchdog();
            acquireWakeLock();
            startBgKeepAliveTick();
            String text = total > 0
                    ? (done + "/" + total + (current != null && !current.isEmpty() ? "  ·  " + current : ""))
                    : "Backing up…";
            Notification n = buildProgressNotification("Backing up to Telegram", text, done, total);
            if (!foregroundStarted) {
                promoteForeground(n);
            } else {
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(BACKUP_NOTIF_ID, n);
            }
        } else if (ACTION_CANCEL.equals(action)) {
            BackupAlarmReceiver.setLastStatus(this, "Cancelled from notification");
            handler.removeCallbacks(startupWatchdog);
            handler.removeCallbacks(stallWatchdog);
            handler.removeCallbacks(bgKeepAliveTick);
            handler.removeCallbacks(screenOffReassert);
            BackupWebViewHost.get(getApplicationContext()).requestCancelFromNative();
            Notification n = buildProgressNotification("Cancelling backup…", "Stopping active upload", 0, 0);
            if (foregroundStarted) {
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(BACKUP_NOTIF_ID, n);
            }
            handler.removeCallbacks(cancelHardStop);
            handler.postDelayed(cancelHardStop, CANCEL_HARD_STOP_MS);
        } else if (ACTION_FINISH.equals(action)) {
            boolean showResult = intent.getBooleanExtra(EXTRA_SHOW_RESULT, false);
            int ok = intent.getIntExtra(EXTRA_OK, 0);
            int fail = intent.getIntExtra(EXTRA_FAIL, 0);
            String details = intent.getStringExtra(EXTRA_DETAILS);
            if (showResult) {
                BackupAlarmReceiver.setLastStatus(this, "Finished: " + ok + " sent, " + fail + " failed"
                        + (details != null && !details.isEmpty() ? " (" + details + ")" : ""));
            } else if (details != null && !details.isEmpty()) {
                BackupAlarmReceiver.setLastStatus(this, details);
            }
            finishAndStop(showResult, ok, fail, details);
        } else {
            // Unexpected/null intent: never linger idle.
            if (!backupActive) {
                promoteForeground(buildProgressNotification("Telegram Cloud Gallery", "Closing idle service…", 0, 0));
                finishAndStop(false, 0, 0, null);
            }
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // Keep running if a backup is actively in progress; stop immediately if idle.
        if (!backupActive && !scheduledLaunch) {
            finishAndStop(false, 0, 0, null);
        }
        super.onTaskRemoved(rootIntent);
    }

    // Called on Android 15+ (API 35) when dataSync foreground service runtime quota is reached.
    public void onTimeout(int startId, int fgsType) {
        BackupAlarmReceiver.setLastStatus(this, "Paused by Android dataSync timeout");
        finishAndStop(true, 0, 1, "Backup paused by system limit. Open app to resume.");
    }

    private void startBgKeepAliveTick() {
        handler.removeCallbacks(bgKeepAliveTick);
        handler.post(bgKeepAliveTick);
    }

    private void resetStallWatchdog() {
        handler.removeCallbacks(stallWatchdog);
        handler.postDelayed(stallWatchdog, STALL_WATCHDOG_MS);
    }

    private void finishAndStop(boolean showResult, int okCount, int failCount, String details) {
        handler.removeCallbacks(startupWatchdog);
        handler.removeCallbacks(stallWatchdog);
        handler.removeCallbacks(cancelHardStop);
        handler.removeCallbacks(bgKeepAliveTick);
        handler.removeCallbacks(screenOffReassert);
        unregisterScreenReceiver();
        backupActive = false;
        scheduledLaunch = false;
        scheduledStartedAt = 0L;
        lastNotifDone = -1;
        releaseWakeLock();

        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            nm.cancel(BackupAlarmReceiver.NOTIF_ID);
            if (showResult) {
                postResultNotification(this, okCount, failCount, details);
            }
        }

        if (foregroundStarted) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    stopForeground(STOP_FOREGROUND_REMOVE);
                } else {
                    stopForeground(true);
                }
            } catch (Exception ignored) { /* ignore */ }
            foregroundStarted = false;
        }
        running = false;
        // Destroy the WebView if no Activity UI is currently attached (zero idle memory!).
        BackupWebViewHost.get(getApplicationContext()).onBackupStopped();
        stopSelf();
    }

    private void promoteForeground(Notification n) {
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(BACKUP_NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(BACKUP_NOTIF_ID, n);
            }
            foregroundStarted = true;
        } catch (Exception e) {
            foregroundStarted = false;
        }
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CloudGallery:BackupWakeLock");
                    wakeLock.setReferenceCounted(false);
                }
            }
            long now = System.currentTimeMillis();
            if (wakeLock != null && (!wakeLock.isHeld() || (now - wakeLockAcquiredAt) >= WAKELOCK_RENEW_MS)) {
                wakeLock.acquire(WAKELOCK_MAX_MS);
                wakeLockAcquiredAt = now;
            }
        } catch (Exception ignored) { /* ignore */ }
        try {
            if (wifiLock == null) {
                WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                if (wm != null) {
                    int mode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                            ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                            : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                    wifiLock = wm.createWifiLock(mode, "CloudGallery:BackupWifiLock");
                    wifiLock.setReferenceCounted(false);
                }
            }
            if (wifiLock != null && !wifiLock.isHeld()) {
                wifiLock.acquire();
            }
        } catch (Exception ignored) { /* ignore */ }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception ignored) { /* ignore */ }
        try {
            if (wifiLock != null && wifiLock.isHeld()) {
                wifiLock.release();
            }
        } catch (Exception ignored) { /* ignore */ }
    }

    static void ensureBackupChannel(NotificationManager nm) {
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = nm.getNotificationChannel(BACKUP_CHANNEL_ID);
            if (ch == null) {
                ch = new NotificationChannel(BACKUP_CHANNEL_ID, "Backup progress", NotificationManager.IMPORTANCE_LOW);
                ch.setDescription("Shows progress only while a backup is actively running.");
                nm.createNotificationChannel(ch);
            }
        }
    }

    private Notification buildProgressNotification(String title, String text, int done, int total) {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        ensureBackupChannel(nm);

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        openIntent.putExtra("backup", true);
        PendingIntent openPi = PendingIntent.getActivity(
                this, 1, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent cancelIntent = new Intent(this, BackupForegroundService.class);
        cancelIntent.setAction(ACTION_CANCEL);
        PendingIntent cancelPi = PendingIntent.getService(
                this, 2, cancelIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, BACKUP_CHANNEL_ID)
                : new Notification.Builder(this);
        b.setContentTitle(title)
         .setContentText(text)
         .setSmallIcon(android.R.drawable.stat_sys_upload)
         .setOngoing(true)
         .setOnlyAlertOnce(true)
         .setContentIntent(openPi);
        if (total > 0) {
            b.setProgress(total, Math.max(0, Math.min(done, total)), false);
        } else {
            b.setProgress(0, 0, true);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT_WATCH) {
            Notification.Action cancelAction = new Notification.Action.Builder(
                    android.R.drawable.ic_menu_close_clear_cancel, "Cancel", cancelPi).build();
            b.addAction(cancelAction);
        }
        return b.build();
    }

    static void postResultNotification(Context ctx, int okCount, int failCount, String details) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            ensureBackupChannel(nm);
            String title = (failCount == 0) ? "Backup complete" : "Backup finished with errors";
            String text = okCount + " sent, " + failCount + " failed.";
            if (details != null && !details.isEmpty()) {
                text = text + "  " + details;
            }
            Intent openIntent = new Intent(ctx, MainActivity.class);
            openIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            openIntent.putExtra("backup", true);
            PendingIntent openPi = PendingIntent.getActivity(
                    ctx, 3, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? new Notification.Builder(ctx, BACKUP_CHANNEL_ID)
                    : new Notification.Builder(ctx);
            b.setContentTitle(title)
             .setContentText(text)
             .setSmallIcon(android.R.drawable.stat_sys_upload_done)
             .setContentIntent(openPi)
             .setAutoCancel(true)
             .setOngoing(false);
            nm.notify(RESULT_NOTIF_ID, b.build());
        } catch (Exception ignored) { /* ignore */ }
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(startupWatchdog);
        handler.removeCallbacks(stallWatchdog);
        handler.removeCallbacks(cancelHardStop);
        handler.removeCallbacks(bgKeepAliveTick);
        handler.removeCallbacks(screenOffReassert);
        unregisterScreenReceiver();
        releaseWakeLock();
        running = false;
        backupActive = false;
        scheduledStartedAt = 0L;
        foregroundStarted = false;
        activeRef = new java.lang.ref.WeakReference<BackupForegroundService>(null);
        super.onDestroy();
    }
}
