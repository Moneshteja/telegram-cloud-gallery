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

public class BackupAlarmReceiver extends BroadcastReceiver {
    private static final String CHANNEL_ID = "cg_backup_alarm";
    static final int NOTIF_ID = 7001;
    private static final String PREFS = "cg_backup_alarm";
    private static final String KEY_TIME = "time";
    private static final String KEY_ENABLED = "enabled";
    private static final String ACTION_ALARM = "com.cloudgallery.app.BACKUP_ALARM";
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
        String clean = (time == null || time.trim().isEmpty()) ? "01:00" : time.trim();
        sp.edit().putString(KEY_TIME, clean).apply();
        // If the schedule is on, move the pending alarm to the new time.
        if (sp.getBoolean(KEY_ENABLED, false)) {
            scheduleNext(ctx);
        }
    }

    public static boolean isEnabled(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, false);
    }

    private static long nextTriggerMillis(String time, boolean skipToday) {
        int h = 1;
        int m = 0;
        try {
            String[] parts = (time == null ? "01:00" : time).split(":");
            h = Integer.parseInt(parts[0].trim());
            if (parts.length > 1) m = Integer.parseInt(parts[1].trim());
        } catch (Exception ignored) {
            h = 1;
            m = 0;
        }
        if (h < 0 || h > 23) h = 1;
        if (m < 0 || m > 59) m = 0;
        Calendar cal = Calendar.getInstance();
        cal.set(Calendar.HOUR_OF_DAY, h);
        cal.set(Calendar.MINUTE, m);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        if (skipToday || cal.getTimeInMillis() <= System.currentTimeMillis()) {
            cal.add(Calendar.DAY_OF_YEAR, 1);
        }
        return cal.getTimeInMillis();
    }

    private static PendingIntent pendingIntent(Context ctx) {
        Intent i = new Intent(ctx, BackupAlarmReceiver.class);
        i.setAction(ACTION_ALARM);
        return PendingIntent.getBroadcast(ctx, REQUEST_CODE, i,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    public static void scheduleNext(Context ctx) {
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String time = sp.getString(KEY_TIME, "01:00");
            long at = nextTriggerMillis(time, false);
            setAlarm(am, at, pendingIntent(ctx));
        } catch (Exception ignored) { /* ignore */ }
    }

    // The backup already ran today. Move the reminder to tomorrow's time.
    public static void scheduleAfterToday(Context ctx) {
        if (!isEnabled(ctx)) return;
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String time = sp.getString(KEY_TIME, "01:00");
            long at = nextTriggerMillis(time, true);
            setAlarm(am, at, pendingIntent(ctx));
        } catch (Exception ignored) { /* ignore */ }
    }

    private static void setAlarm(AlarmManager am, long at, PendingIntent pi) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && am.canScheduleExactAlarms()) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            } else {
                // Inexact alarm: no exact-alarm permission needed, and it still fires in Doze.
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            }
        } catch (Exception e) {
            try {
                am.set(AlarmManager.RTC_WAKEUP, at, pi);
            } catch (Exception ignored) { /* ignore */ }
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
        // Show the reminder notification.
        try {
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    NotificationChannel ch = nm.getNotificationChannel(CHANNEL_ID);
                    if (ch == null) {
                        ch = new NotificationChannel(CHANNEL_ID, "Backup reminder", NotificationManager.IMPORTANCE_DEFAULT);
                        ch.setDescription("Reminds you to run the daily backup.");
                        nm.createNotificationChannel(ch);
                    }
                }
                Intent open = new Intent(context, MainActivity.class);
                open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                open.putExtra("backup", true);
                PendingIntent pi = PendingIntent.getActivity(context, 0, open,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                Notification.Builder b;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    b = new Notification.Builder(context, CHANNEL_ID);
                } else {
                    b = new Notification.Builder(context);
                }
                b.setContentTitle("Telegram Cloud Gallery")
                 .setContentText("Daily backup is pending. Tap to start it now.")
                 .setSmallIcon(android.R.drawable.stat_sys_upload)
                 .setContentIntent(pi)
                 .setAutoCancel(true);
                nm.notify(NOTIF_ID, b.build());
            }
        } catch (Exception ignored) { /* ignore */ }

        // An alarm fires only once, so schedule the next day now.
        if (isEnabled(context)) {
            scheduleNext(context);
        }
    }
}
