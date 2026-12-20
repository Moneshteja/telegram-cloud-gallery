package com.cloudgallery.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

public class BackupAlarmReceiver extends BroadcastReceiver {
    private static final String CHANNEL_ID = "cg_backup_alarm";
    private static final int NOTIF_ID = 7001;

    @Override
    public void onReceive(Context context, Intent intent) {
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Backup reminder", NotificationManager.IMPORTANCE_DEFAULT);
            ch.setDescription("Reminds you to run the daily backup.");
            nm.createNotificationChannel(ch);
        }
        Intent open = new Intent(context, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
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
         .setContentText("Time to back up your folders. Tap to open the app.")
         .setSmallIcon(android.R.drawable.stat_sys_upload)
         .setContentIntent(pi)
         .setAutoCancel(true);
        nm.notify(NOTIF_ID, b.build());
    }
}
