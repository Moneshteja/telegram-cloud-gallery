package com.cloudgallery.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Separate receiver strictly for protected OS broadcasts that re-arm the scheduled alarm
 * after device reboot, app update, clock/timezone change, or exact-alarm permission grant.
 * Never starts a backup directly — only re-schedules the alarm.
 */
public class BootReceiver extends BroadcastReceiver {
    private static final String ACTION_EXACT_ALARM_CHANGED =
            "android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || intent.getAction() == null) return;
        String action = intent.getAction();
        boolean supported =
                Intent.ACTION_BOOT_COMPLETED.equals(action)
                || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
                || Intent.ACTION_TIME_CHANGED.equals(action)
                || Intent.ACTION_TIMEZONE_CHANGED.equals(action)
                || ACTION_EXACT_ALARM_CHANGED.equals(action);
        if (!supported) return;
        if (BackupAlarmReceiver.isEnabled(context)) {
            BackupAlarmReceiver.scheduleNext(context);
        }
    }
}
