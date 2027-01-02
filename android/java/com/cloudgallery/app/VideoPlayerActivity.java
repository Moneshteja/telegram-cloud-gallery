package com.cloudgallery.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.media.MediaPlayer;
import android.os.Bundle;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

/**
 * Local cached-video player with audio-track switching.
 * Validates that EXTRA_PATH resolves strictly inside getCacheDir() before reading or deleting.
 */
public class VideoPlayerActivity extends Activity implements SurfaceHolder.Callback, MediaPlayer.OnPreparedListener, MediaPlayer.OnErrorListener {
    public static final String EXTRA_PATH = "path";

    private MediaPlayer mediaPlayer;
    private SurfaceView surfaceView;
    private SurfaceHolder surfaceHolder;
    private SeekBar seekBar;
    private TextView trackLabel;
    private Button tracksButton;
    private String path;
    private boolean prepared = false;
    private boolean pathValidated = false;

    private final Runnable progressTick = new Runnable() {
        @Override
        public void run() {
            if (mediaPlayer == null || !prepared || seekBar == null) return;
            try {
                int pos = mediaPlayer.getCurrentPosition();
                int dur = mediaPlayer.getDuration();
                if (dur > 0) seekBar.setProgress((int) ((long) pos * 1000L / dur));
            } catch (Exception ignored) { /* ignore */ }
            seekBar.postDelayed(this, 500);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String rawPath = getIntent() != null ? getIntent().getStringExtra(EXTRA_PATH) : null;
        if (!AppSecurity.isPathInsideDir(getCacheDir(), rawPath)) {
            Toast.makeText(this, "Invalid video file.", Toast.LENGTH_SHORT).show();
            finish();
            return;
        }
        path = rawPath;
        pathValidated = true;

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(0xFF000000);

        surfaceView = new SurfaceView(this);
        LinearLayout.LayoutParams svParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f);
        surfaceView.setLayoutParams(svParams);
        root.addView(surfaceView);

        trackLabel = new TextView(this);
        trackLabel.setTextColor(0xFFFFFFFF);
        trackLabel.setPadding(16, 8, 16, 8);
        trackLabel.setText("Loading...");
        root.addView(trackLabel);

        seekBar = new SeekBar(this);
        seekBar.setMax(1000);
        root.addView(seekBar);

        LinearLayout row = new LinearLayout(this);
        Button playPause = new Button(this);
        playPause.setText("Play / Pause");
        tracksButton = new Button(this);
        tracksButton.setText("Audio track");
        tracksButton.setEnabled(false);
        row.addView(playPause);
        row.addView(tracksButton);
        root.addView(row);

        setContentView(root);

        surfaceHolder = surfaceView.getHolder();
        surfaceHolder.addCallback(this);

        playPause.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (mediaPlayer == null || !prepared) return;
                try {
                    if (mediaPlayer.isPlaying()) mediaPlayer.pause();
                    else mediaPlayer.start();
                } catch (Exception ignored) { /* ignore */ }
            }
        });
        tracksButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                showTrackDialog();
            }
        });

        seekBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                if (fromUser && mediaPlayer != null && prepared) {
                    try {
                        int dur = mediaPlayer.getDuration();
                        if (dur > 0) mediaPlayer.seekTo((int) ((long) progress * dur / 1000L));
                    } catch (Exception ignored) { /* ignore */ }
                }
            }
            @Override public void onStartTrackingTouch(SeekBar bar) { }
            @Override public void onStopTrackingTouch(SeekBar bar) { }
        });
    }

    private void startPlayback() {
        if (surfaceHolder == null || !pathValidated || path == null) return;
        try {
            mediaPlayer = new MediaPlayer();
            mediaPlayer.setDataSource(path);
            mediaPlayer.setDisplay(surfaceHolder);
            mediaPlayer.setOnPreparedListener(this);
            mediaPlayer.setOnErrorListener(this);
            mediaPlayer.prepareAsync();
        } catch (Exception e) {
            Toast.makeText(this, "Could not play this video.", Toast.LENGTH_SHORT).show();
            finish();
        }
    }

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        if (mediaPlayer == null) startPlayback();
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) { }

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        if (mediaPlayer != null) {
            try {
                mediaPlayer.setDisplay(null);
            } catch (Exception ignored) { /* ignore */ }
        }
    }

    @Override
    public void onPrepared(MediaPlayer mp) {
        prepared = true;
        tracksButton.setEnabled(true);
        mp.start();
        trackLabel.setText("Playing");
        if (seekBar != null) {
            seekBar.removeCallbacks(progressTick);
            seekBar.post(progressTick);
        }
    }

    private void showTrackDialog() {
        if (mediaPlayer == null || !prepared) return;
        MediaPlayer.TrackInfo[] infos;
        try { infos = mediaPlayer.getTrackInfo(); }
        catch (Exception e) { infos = null; }
        if (infos == null || infos.length == 0) {
            Toast.makeText(this, "No audio track info available.", Toast.LENGTH_SHORT).show();
            return;
        }
        final List<Integer> audioIndices = new ArrayList<Integer>();
        final List<String> labels = new ArrayList<String>();
        for (int i = 0; i < infos.length; i++) {
            MediaPlayer.TrackInfo ti = infos[i];
            if (ti == null) continue;
            if (ti.getTrackType() == MediaPlayer.TrackInfo.MEDIA_TRACK_TYPE_AUDIO) {
                audioIndices.add(i);
                String label = ti.getLanguage();
                if (label == null || label.isEmpty()) label = "Track " + audioIndices.size();
                labels.add(label);
            }
        }
        if (audioIndices.isEmpty()) {
            Toast.makeText(this, "This file has only one audio track.", Toast.LENGTH_SHORT).show();
            return;
        }
        String[] items = labels.toArray(new String[0]);
        new AlertDialog.Builder(this)
                .setTitle("Choose audio track")
                .setItems(items, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        int idx = audioIndices.get(which);
                        try {
                            mediaPlayer.selectTrack(idx);
                            trackLabel.setText("Audio: " + labels.get(which));
                        } catch (Exception e) {
                            Toast.makeText(VideoPlayerActivity.this, "Could not switch track.", Toast.LENGTH_SHORT).show();
                        }
                    }
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    @Override
    public boolean onError(MediaPlayer mp, int what, int extra) {
        Toast.makeText(this, "Playback error.", Toast.LENGTH_SHORT).show();
        finish();
        return true;
    }

    @Override
    protected void onDestroy() {
        if (seekBar != null) {
            seekBar.removeCallbacks(progressTick);
        }
        if (mediaPlayer != null) {
            try { mediaPlayer.release(); } catch (Exception ignored) { /* ignore */ }
            mediaPlayer = null;
        }
        if (pathValidated && path != null && AppSecurity.isPathInsideDir(getCacheDir(), path)) {
            try { new File(path).delete(); } catch (Exception ignored) { /* ignore */ }
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        super.onBackPressed();
    }
}
