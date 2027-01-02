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

import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Calendar;
import java.util.Date;
import java.util.Locale;

/**
 * Internal (exported=false) BroadcastReceiver triggered by AlarmManager at the scheduled time.
 * Uses setExactAndAllowWhileIdle when SCHEDULE_EXACT_ALARM is granted, and falls back to
 * setAlarmClock (no special permission needed on Android 12–16, exact even in Doze, and
 * grants background Foreground Service launch exemption) when exact-alarm permission is off.
 */
public class BackupAlarmReceiver extends BroadcastReceiver {
    static final String CHANNEL_ID = "cg_backup_alarm";
    static final int NOTIF_ID = 7001;
    private static final String PREFS = "cg_backup_alarm";
    private static final String KEY_TIME = "time";
    private static final String KEY_ENABLED = "enabled";
    private static final String KEY_NEXT_AT = "next_at";
    private static final String KEY_MODE = "mode";
    private static final String KEY_LAST_FIRED = "last_fired";
    private static final String KEY_LAST_STATUS = "last_status";
    static final String ACTION_ALARM = "com.cloudgallery.app.BACKUP_ALARM";
    private static final int REQUEST_CODE = 0;

    public static void setEnabled(Context ctx, boolean enabled) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().putBoolean(KEY_ENABLED, enabled).apply();
        if (enabled) {
            scheduleNext(ctx);
        } else {
            cancel(ctx);
            sp.edit().putLong(KEY_NEXT_AT, 0L).putString(KEY_MODE, "off").apply();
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

    static void setLastStatus(Context ctx, String status) {
        try {
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putString(KEY_LAST_STATUS, status == null ? "" : status)
                    .apply();
        } catch (Exception ignored) { /* ignore */ }
    }

    private static void setLastFired(Context ctx, long whenMs) {
        try {
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putLong(KEY_LAST_FIRED, whenMs)
                    .apply();
        } catch (Exception ignored) { /* ignore */ }
    }

    public static String getScheduleDebugJson(Context ctx) {
        JSONObject o = new JSONObject();
        try {
            SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            boolean enabled = sp.getBoolean(KEY_ENABLED, false);
            long nextAt = sp.getLong(KEY_NEXT_AT, 0L);
            long lastFired = sp.getLong(KEY_LAST_FIRED, 0L);
            String mode = sp.getString(KEY_MODE, enabled ? "unknown" : "off");
            String status = sp.getString(KEY_LAST_STATUS, "");
            SimpleDateFormat fmt = new SimpleDateFormat("EEE MMM d, HH:mm", Locale.getDefault());
            o.put("enabled", enabled);
            o.put("time", sp.getString(KEY_TIME, "01:00"));
            o.put("nextAt", nextAt);
            o.put("nextText", nextAt > 0 ? fmt.format(new Date(nextAt)) : "");
            o.put("mode", mode);
            o.put("exactAllowed", canScheduleExactAlarms(ctx));
            o.put("lastFiredText", lastFired > 0 ? fmt.format(new Date(lastFired)) : "");
            o.put("lastStatus", status);
        } catch (Exception ignored) { /* ignore */ }
        return o.toString();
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
        return String.format(Locale.US, "%02d:%02d", h, m);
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

    private static PendingIntent showIntent(Context ctx) {
        Intent open = new Intent(ctx, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        open.putExtra("backup", true);
        return PendingIntent.getActivity(
                ctx,
                10,
                open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    public static void scheduleNext(Context ctx) {
        if (!isEnabled(ctx)) return;
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            long at = nextTriggerMillis(getTime(ctx), false);
            String mode = setAlarm(ctx, am, at, pendingIntent(ctx));
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putLong(KEY_NEXT_AT, at)
                    .putString(KEY_MODE, mode)
                    .apply();
        } catch (Exception e) {
            setLastStatus(ctx, "Schedule error: " + (e.getMessage() == null ? "unknown" : e.getMessage()));
        }
    }

    /** Called when today's backup finishes so the next trigger moves to tomorrow. */
    public static void scheduleAfterToday(Context ctx) {
        if (!isEnabled(ctx)) return;
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            long at = nextTriggerMillis(getTime(ctx), true);
            String mode = setAlarm(ctx, am, at, pendingIntent(ctx));
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putLong(KEY_NEXT_AT, at)
                    .putString(KEY_MODE, mode)
                    .apply();
        } catch (Exception e) {
            setLastStatus(ctx, "Reschedule error: " + (e.getMessage() == null ? "unknown" : e.getMessage()));
        }
    }

    private static String setAlarm(Context ctx, AlarmManager am, long at, PendingIntent pi) {
        // 1. Best mode: exact alarm when user has granted SCHEDULE_EXACT_ALARM (no alarm clock icon).
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am.canScheduleExactAlarms()) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
                } else {
                    am.setExact(AlarmManager.RTC_WAKEUP, at, pi);
                }
                return "exact";
            } catch (Exception ignored) { /* try alarm clock below */ }
        }
        // 2. Reliable exact fallback when SCHEDULE_EXACT_ALARM is off on Android 12–16+:
        //    setAlarmClock() needs NO special permission, wakes at the exact minute in Doze,
        //    and grants Foreground Service background launch exemption.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            try {
                AlarmManager.AlarmClockInfo info = new AlarmManager.AlarmClockInfo(at, showIntent(ctx));
                am.setAlarmClock(info, pi);
                return "alarm-clock";
            } catch (Exception ignored) { /* fall back to inexact */ }
        }
        // 3. Last-resort fallback.
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            } else {
                am.set(AlarmManager.RTC_WAKEUP, at, pi);
            }
            return "inexact";
        } catch (Exception ignored) {
            return "failed";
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
            setLastStatus(context, "Ignored: schedule disabled");
            return;
        }

        long now = System.currentTimeMillis();
        setLastFired(context, now);
        setLastStatus(context, "Alarm fired — starting backup service");

        // Reschedule tomorrow's trigger immediately so a crash or failure never drops future backups.
        scheduleAfterToday(context);

        try {
            BackupForegroundService.startScheduled(context);
        } catch (Exception e) {
            String msg = e.getClass().getSimpleName() + (e.getMessage() != null ? ": " + e.getMessage() : "");
            setLastStatus(context, "Service blocked (" + msg + ")");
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
