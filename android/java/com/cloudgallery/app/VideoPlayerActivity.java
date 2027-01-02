package com.cloudgallery.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.media.MediaPlayer;
import android.os.Bundle;
import android.view.Gravity;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Local cached-video player with aspect-ratio fitting, surface re-attach on resume,
 * buffering status, time display, and audio-track switching.
 * Validates that EXTRA_PATH resolves strictly inside getCacheDir() before reading or deleting.
 */
public class VideoPlayerActivity extends Activity implements
        SurfaceHolder.Callback,
        MediaPlayer.OnPreparedListener,
        MediaPlayer.OnErrorListener,
        MediaPlayer.OnVideoSizeChangedListener,
        MediaPlayer.OnInfoListener,
        MediaPlayer.OnCompletionListener {
    public static final String EXTRA_PATH = "path";

    private MediaPlayer mediaPlayer;
    private FrameLayout videoFrame;
    private SurfaceView surfaceView;
    private SurfaceHolder surfaceHolder;
    private ProgressBar loadingSpinner;
    private SeekBar seekBar;
    private TextView trackLabel;
    private TextView timeLabel;
    private Button playPauseButton;
    private Button tracksButton;
    private String path;
    private boolean prepared = false;
    private boolean pathValidated = false;
    private boolean completed = false;
    private boolean userSeeking = false;
    private int savedPositionMs = 0;
    private int videoWidth = 0;
    private int videoHeight = 0;

    private final Runnable progressTick = new Runnable() {
        @Override
        public void run() {
            if (mediaPlayer == null || !prepared || seekBar == null) return;
            try {
                int pos = mediaPlayer.getCurrentPosition();
                int dur = mediaPlayer.getDuration();
                if (!userSeeking && dur > 0) {
                    seekBar.setProgress((int) ((long) pos * 1000L / dur));
                }
                if (timeLabel != null) {
                    timeLabel.setText(formatMs(pos) + " / " + formatMs(dur));
                }
                updatePlayButton();
            } catch (Exception ignored) { /* ignore */ }
            seekBar.postDelayed(this, 500);
        }
    };

    private static String formatMs(int ms) {
        if (ms <= 0) return "0:00";
        int totalSec = ms / 1000;
        int sec = totalSec % 60;
        int min = (totalSec / 60) % 60;
        int hr = totalSec / 3600;
        if (hr > 0) return String.format(Locale.US, "%d:%02d:%02d", hr, min, sec);
        return String.format(Locale.US, "%d:%02d", min, sec);
    }

    private void updatePlayButton() {
        if (playPauseButton == null) return;
        if (completed) {
            playPauseButton.setText("Replay");
        } else if (mediaPlayer != null && prepared) {
            try {
                playPauseButton.setText(mediaPlayer.isPlaying() ? "Pause" : "Play");
            } catch (Exception ignored) { /* ignore */ }
        } else {
            playPauseButton.setText("Play");
        }
    }

    private void fitVideoSurface() {
        if (surfaceView == null || videoFrame == null || videoWidth <= 0 || videoHeight <= 0) return;
        int fw = videoFrame.getWidth();
        int fh = videoFrame.getHeight();
        if (fw <= 0 || fh <= 0) return;
        float videoRatio = (float) videoWidth / (float) videoHeight;
        float frameRatio = (float) fw / (float) fh;
        int targetW;
        int targetH;
        if (videoRatio > frameRatio) {
            targetW = fw;
            targetH = Math.round(fw / videoRatio);
        } else {
            targetH = fh;
            targetW = Math.round(fh * videoRatio);
        }
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(targetW, targetH, Gravity.CENTER);
        surfaceView.setLayoutParams(lp);
    }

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

        videoFrame = new FrameLayout(this);
        videoFrame.setBackgroundColor(0xFF000000);
        LinearLayout.LayoutParams vfParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f);
        root.addView(videoFrame, vfParams);

        surfaceView = new SurfaceView(this);
        videoFrame.addView(surfaceView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER));

        loadingSpinner = new ProgressBar(this);
        loadingSpinner.setIndeterminate(true);
        videoFrame.addView(loadingSpinner, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));

        videoFrame.addOnLayoutChangeListener(new View.OnLayoutChangeListener() {
            @Override
            public void onLayoutChange(View v, int l, int t, int r, int b, int ol, int ot, int or, int ob) {
                fitVideoSurface();
            }
        });

        LinearLayout statusRow = new LinearLayout(this);
        statusRow.setOrientation(LinearLayout.HORIZONTAL);
        statusRow.setPadding(24, 8, 24, 4);

        trackLabel = new TextView(this);
        trackLabel.setTextColor(0xFFFFFFFF);
        trackLabel.setText("Loading video…");
        statusRow.addView(trackLabel, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        timeLabel = new TextView(this);
        timeLabel.setTextColor(0xFFCBD5E1);
        timeLabel.setText("0:00 / 0:00");
        statusRow.addView(timeLabel);
        root.addView(statusRow);

        seekBar = new SeekBar(this);
        seekBar.setMax(1000);
        root.addView(seekBar);

        LinearLayout row = new LinearLayout(this);
        row.setPadding(16, 4, 16, 16);
        playPauseButton = new Button(this);
        playPauseButton.setText("Play");
        playPauseButton.setEnabled(false);
        tracksButton = new Button(this);
        tracksButton.setText("Audio track");
        tracksButton.setEnabled(false);
        row.addView(playPauseButton);
        row.addView(tracksButton);
        root.addView(row);

        setContentView(root);

        surfaceHolder = surfaceView.getHolder();
        surfaceHolder.addCallback(this);

        playPauseButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (mediaPlayer == null || !prepared) return;
                try {
                    if (completed) {
                        completed = false;
                        mediaPlayer.seekTo(0);
                        mediaPlayer.start();
                        trackLabel.setText("Playing");
                    } else if (mediaPlayer.isPlaying()) {
                        mediaPlayer.pause();
                        trackLabel.setText("Paused");
                    } else {
                        mediaPlayer.start();
                        trackLabel.setText("Playing");
                    }
                    updatePlayButton();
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
                        if (dur > 0) {
                            int target = (int) ((long) progress * dur / 1000L);
                            if (timeLabel != null) timeLabel.setText(formatMs(target) + " / " + formatMs(dur));
                        }
                    } catch (Exception ignored) { /* ignore */ }
                }
            }
            @Override
            public void onStartTrackingTouch(SeekBar bar) {
                userSeeking = true;
            }
            @Override
            public void onStopTrackingTouch(SeekBar bar) {
                userSeeking = false;
                if (mediaPlayer != null && prepared) {
                    try {
                        int dur = mediaPlayer.getDuration();
                        if (dur > 0) {
                            completed = false;
                            mediaPlayer.seekTo((int) ((long) bar.getProgress() * dur / 1000L));
                        }
                    } catch (Exception ignored) { /* ignore */ }
                }
            }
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
            mediaPlayer.setOnVideoSizeChangedListener(this);
            mediaPlayer.setOnInfoListener(this);
            mediaPlayer.setOnCompletionListener(this);
            mediaPlayer.setScreenOnWhilePlaying(true);
            mediaPlayer.prepareAsync();
        } catch (Exception e) {
            Toast.makeText(this, "Could not open this video file.", Toast.LENGTH_LONG).show();
            finish();
        }
    }

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        surfaceHolder = holder;
        if (mediaPlayer == null) {
            startPlayback();
        } else {
            try {
                mediaPlayer.setDisplay(holder);
                fitVideoSurface();
            } catch (Exception ignored) { /* ignore */ }
        }
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
        fitVideoSurface();
    }

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        if (mediaPlayer != null) {
            try {
                savedPositionMs = mediaPlayer.getCurrentPosition();
                mediaPlayer.setDisplay(null);
            } catch (Exception ignored) { /* ignore */ }
        }
    }

    @Override
    protected void onPause() {
        if (mediaPlayer != null && prepared) {
            try {
                savedPositionMs = mediaPlayer.getCurrentPosition();
                if (mediaPlayer.isPlaying()) {
                    mediaPlayer.pause();
                    trackLabel.setText("Paused");
                    updatePlayButton();
                }
            } catch (Exception ignored) { /* ignore */ }
        }
        super.onPause();
    }

    @Override
    public void onPrepared(MediaPlayer mp) {
        prepared = true;
        completed = false;
        if (loadingSpinner != null) loadingSpinner.setVisibility(View.GONE);
        if (playPauseButton != null) playPauseButton.setEnabled(true);
        if (tracksButton != null) tracksButton.setEnabled(true);
        videoWidth = mp.getVideoWidth();
        videoHeight = mp.getVideoHeight();
        fitVideoSurface();
        if (savedPositionMs > 0) {
            try { mp.seekTo(savedPositionMs); } catch (Exception ignored) { /* ignore */ }
        }
        mp.start();
        trackLabel.setText("Playing");
        updatePlayButton();
        if (seekBar != null) {
            seekBar.removeCallbacks(progressTick);
            seekBar.post(progressTick);
        }
    }

    @Override
    public void onVideoSizeChanged(MediaPlayer mp, int width, int height) {
        if (width > 0 && height > 0) {
            videoWidth = width;
            videoHeight = height;
            fitVideoSurface();
        }
    }

    @Override
    public boolean onInfo(MediaPlayer mp, int what, int extra) {
        if (what == MediaPlayer.MEDIA_INFO_BUFFERING_START) {
            if (loadingSpinner != null) loadingSpinner.setVisibility(View.VISIBLE);
            if (trackLabel != null) trackLabel.setText("Buffering…");
            return true;
        }
        if (what == MediaPlayer.MEDIA_INFO_BUFFERING_END || what == MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START) {
            if (loadingSpinner != null) loadingSpinner.setVisibility(View.GONE);
            if (trackLabel != null) trackLabel.setText("Playing");
            return true;
        }
        return false;
    }

    @Override
    public void onCompletion(MediaPlayer mp) {
        completed = true;
        if (trackLabel != null) trackLabel.setText("Finished");
        updatePlayButton();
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
                if (label == null || label.isEmpty() || "und".equalsIgnoreCase(label)) label = "Track " + audioIndices.size();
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
        if (loadingSpinner != null) loadingSpinner.setVisibility(View.GONE);
        String msg = "Playback error (" + what + "/" + extra + ").";
        if (extra == MediaPlayer.MEDIA_ERROR_UNSUPPORTED) {
            msg = "This video codec is not supported by the system player.";
        } else if (extra == MediaPlayer.MEDIA_ERROR_MALFORMED) {
            msg = "The video file appears incomplete or malformed.";
        }
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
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
