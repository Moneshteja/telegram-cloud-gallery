package com.cloudgallery.app;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import java.util.Calendar;

/**
 * Internal (exported=false) BroadcastReceiver triggered by AlarmManager at the scheduled time.
 * Immediately reschedules the next day and launches BackupForegroundService to run the backup
 * automatically in the background even when the app UI is closed.
 */
public class BackupAlarmReceiver extends BroadcastReceiver {
    static final String CHANNEL_ID = "cg_backup_alarm";
    static final int NOTIF_ID = 7001;
    private static final String PREFS = "cg_backup_alarm";
    private static final String KEY_TIME = "time";
    private static final String KEY_ENABLED = "enabled";
    static final String ACTION_ALARM = "com.cloudgallery.app.BACKUP_ALARM";
    private static final int REQUEST_CODE = 0;

    public static void setEnabled(Context ctx, boolean enabled) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().putBoolean(KEY_ENABLED, enabled).apply();
        if (enabled) {
            scheduleNext(ctx);
        } else {
            cancel(ctx);
        }
    }

    public static void setTime(Context ctx, String time) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String clean = sanitizeTime(time);
        sp.edit().putString(KEY_TIME, clean).apply();
        if (sp.getBoolean(KEY_ENABLED, false)) {
            scheduleNext(ctx);
        }
    }

    public static boolean isEnabled(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, false);
    }

    public static String getTime(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_TIME, "01:00");
    }

    public static boolean canScheduleExactAlarms(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            return am != null && am.canScheduleExactAlarms();
        } catch (Exception e) {
            return false;
        }
    }

    static String sanitizeTime(String time) {
        int h = 1;
        int m = 0;
        if (time != null) {
            try {
                String[] parts = time.trim().split(":");
                h = Integer.parseInt(parts[0].trim());
                if (parts.length > 1) m = Integer.parseInt(parts[1].trim());
            } catch (Exception ignored) {
                h = 1;
                m = 0;
            }
        }
        if (h < 0 || h > 23) h = 1;
        if (m < 0 || m > 59) m = 0;
        return String.format(java.util.Locale.US, "%02d:%02d", h, m);
    }

    static long nextTriggerMillis(String time, boolean skipToday) {
        return nextTriggerMillis(time, skipToday, System.currentTimeMillis());
    }

    /** Package-visible deterministic overload for unit testing. */
    static long nextTriggerMillis(String time, boolean skipToday, long nowMillis) {
        String clean = sanitizeTime(time);
        String[] parts = clean.split(":");
        int h = Integer.parseInt(parts[0]);
        int m = Integer.parseInt(parts[1]);
        Calendar cal = Calendar.getInstance();
        cal.setTimeInMillis(nowMillis);
        cal.set(Calendar.HOUR_OF_DAY, h);
        cal.set(Calendar.MINUTE, m);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        if (skipToday || cal.getTimeInMillis() <= nowMillis) {
            cal.add(Calendar.DAY_OF_YEAR, 1);
        }
        return cal.getTimeInMillis();
    }

    private static PendingIntent pendingIntent(Context ctx) {
        Intent i = new Intent(ctx, BackupAlarmReceiver.class);
        i.setAction(ACTION_ALARM);
        return PendingIntent.getBroadcast(
                ctx,
                REQUEST_CODE,
                i,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    public static void scheduleNext(Context ctx) {
        if (!isEnabled(ctx)) return;
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            long at = nextTriggerMillis(getTime(ctx), false);
            setAlarm(am, at, pendingIntent(ctx));
        } catch (Exception ignored) { /* ignore */ }
    }

    /** Called when today's backup finishes so the next trigger moves to tomorrow. */
    public static void scheduleAfterToday(Context ctx) {
        if (!isEnabled(ctx)) return;
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            long at = nextTriggerMillis(getTime(ctx), true);
            setAlarm(am, at, pendingIntent(ctx));
        } catch (Exception ignored) { /* ignore */ }
    }

    private static void setAlarm(AlarmManager am, long at, PendingIntent pi) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                if (am.canScheduleExactAlarms()) {
                    am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
                } else {
                    am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
                }
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            } else {
                am.setExact(AlarmManager.RTC_WAKEUP, at, pi);
            }
        } catch (Exception e) {
            try {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            } catch (Exception ignored) {
                try {
                    am.set(AlarmManager.RTC_WAKEUP, at, pi);
                } catch (Exception ignored2) { /* ignore */ }
            }
        }
    }

    public static void cancel(Context ctx) {
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            am.cancel(pendingIntent(ctx));
        } catch (Exception ignored) { /* ignore */ }
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION_ALARM.equals(intent.getAction())) {
            return;
        }
        if (!isEnabled(context)) {
            return;
        }

        // Reschedule tomorrow's trigger immediately so a crash or failure never drops future backups.
        scheduleAfterToday(context);

        // Start the foreground service so the backup runs automatically in the background
        // even when the app is completely closed, then stops as soon as the run finishes.
        try {
            BackupForegroundService.startScheduled(context);
        } catch (Exception e) {
            // Fallback notification if an OEM/OS restriction blocks foreground service launch.
            showFallbackReminder(context);
        }
    }

    private static void showFallbackReminder(Context context) {
        try {
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel ch = nm.getNotificationChannel(CHANNEL_ID);
                if (ch == null) {
                    ch = new NotificationChannel(CHANNEL_ID, "Backup reminder", NotificationManager.IMPORTANCE_DEFAULT);
                    ch.setDescription("Fallback reminder when automatic background backup cannot start.");
                    nm.createNotificationChannel(ch);
                }
            }
            Intent open = new Intent(context, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            open.putExtra("backup", true);
            open.putExtra("autostart", true);
            PendingIntent pi = PendingIntent.getActivity(
                    context,
                    0,
                    open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
            Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? new Notification.Builder(context, CHANNEL_ID)
                    : new Notification.Builder(context);
            b.setContentTitle("Telegram Cloud Gallery")
             .setContentText("Scheduled backup is ready. Tap to run now.")
             .setSmallIcon(android.R.drawable.stat_sys_upload)
             .setContentIntent(pi)
             .setAutoCancel(true);
            nm.notify(NOTIF_ID, b.build());
        } catch (Exception ignored) { /* ignore */ }
    }
}
