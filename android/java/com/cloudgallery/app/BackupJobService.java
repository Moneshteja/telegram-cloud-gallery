package com.cloudgallery.app;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.content.Intent;
import android.os.Build;

public class BackupJobService extends JobService {
    @Override
    public boolean onStartJob(JobParameters params) {
        try {
            Intent i = new Intent(this, BackupService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(i);
            } else {
                startService(i);
            }
        } catch (Exception ignored) { /* ignore */ }
        try {
            jobFinished(params, false);
        } catch (Exception ignored) { /* ignore */ }
        return false;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return true;
    }
}