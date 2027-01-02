package com.cloudgallery.app;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebView;
import android.widget.FrameLayout;

/**
 * Thin UI Activity shell backed by BackupWebViewHost.
 * If the user closes/swipes this Activity while a backup is actively running, the WebView
 * stays alive inside BackupForegroundService until the backup finishes or is cancelled.
 * When idle, closing the Activity destroys the WebView and leaves zero background process.
 */
public class MainActivity extends Activity {
    private WebView webView;
    private FrameLayout root;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private ValueCallback<Uri[]> filePathCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        root = new FrameLayout(this);
        setContentView(root);

        webView = BackupWebViewHost.get(this).attachActivity(this, startUrl(getIntent()));
        root.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // Android 13+ requires POST_NOTIFICATIONS before progress or result notifications can show.
        if (Build.VERSION.SDK_INT >= 33) {
            try {
                if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, BackupWebViewHost.NOTIF_PERM_REQUEST);
                }
            } catch (Exception ignored) { /* ignore */ }
        }
    }

    private String startUrl(Intent intent) {
        boolean backup = intent != null && intent.getBooleanExtra("backup", false);
        boolean autostart = intent != null && intent.getBooleanExtra("autostart", false);
        if (backup && autostart) return AppSecurity.APP_URL + "?view=backup&autostart=1";
        return backup ? AppSecurity.APP_URL + "?view=backup" : AppSecurity.APP_URL;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null && intent.getBooleanExtra("backup", false) && webView != null && !BackupForegroundService.isBackupActive()) {
            webView.loadUrl(startUrl(intent));
        }
    }

    void onShowCustomView(View view, WebChromeClient.CustomViewCallback callback) {
        if (fullscreenView != null) {
            callback.onCustomViewHidden();
            return;
        }
        fullscreenView = view;
        fullscreenCallback = callback;
        root.addView(view, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        if (webView != null) webView.setVisibility(View.GONE);
        setFullscreenMode(true);
    }

    void exitFullscreen() {
        if (fullscreenView == null) return;
        root.removeView(fullscreenView);
        fullscreenView = null;
        if (webView != null) webView.setVisibility(View.VISIBLE);
        setFullscreenMode(false);
        if (fullscreenCallback != null) {
            fullscreenCallback.onCustomViewHidden();
            fullscreenCallback = null;
        }
    }

    boolean showFileChooser(ValueCallback<Uri[]> callback) {
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
        }
        filePathCallback = callback;
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            startActivityForResult(Intent.createChooser(intent, "Choose files"), BackupWebViewHost.FILE_CHOOSER_REQUEST);
        } catch (Exception e) {
            filePathCallback = null;
            return false;
        }
        return true;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == BackupWebViewHost.FOLDER_CHOOSER_REQUEST) {
            Uri uri = (resultCode == RESULT_OK && data != null) ? data.getData() : null;
            if (uri != null) {
                BackupWebViewHost.get(this).handleFolderPickedResult(uri);
            } else {
                BackupWebViewHost.get(this).notifyFolderPicked("");
            }
            return;
        }
        if (requestCode != BackupWebViewHost.FILE_CHOOSER_REQUEST) {
            super.onActivityResult(requestCode, resultCode, data);
            return;
        }
        Uri[] result = null;
        if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                int count = data.getClipData().getItemCount();
                Uri[] uris = new Uri[count];
                for (int i = 0; i < count; i++) {
                    uris[i] = data.getClipData().getItemAt(i).getUri();
                }
                result = uris;
            } else if (data.getData() != null) {
                result = new Uri[] { data.getData() };
            }
        }
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(result);
            filePathCallback = null;
        }
    }

    @SuppressWarnings("deprecation")
    private void setFullscreenMode(boolean on) {
        View decor = getWindow().getDecorView();
        if (on) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
            decor.setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
        } else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
            decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
        }
    }

    @Override
    public void onBackPressed() {
        if (fullscreenView != null) {
            exitFullscreen();
            return;
        }
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onResume() {
        super.onResume();
        BackupWebViewHost.get(this).onActivityVisibilityChanged(this, true);
    }

    @Override
    protected void onPause() {
        BackupWebViewHost.get(this).onActivityVisibilityChanged(this, false);
        super.onPause();
    }

    @Override
    protected void onStop() {
        BackupWebViewHost.get(this).onActivityVisibilityChanged(this, false);
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        if (root != null && fullscreenView != null) {
            root.removeView(fullscreenView);
            fullscreenView = null;
        }
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
        // Detaches gracefully: keeps uploading in BackupForegroundService if backup is active,
        // destroys the WebView immediately if idle.
        BackupWebViewHost.get(this).detachActivity(this);
        webView = null;
        super.onDestroy();
    }
}
