package com.cloudgallery.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import java.io.IOException;
import java.io.OutputStream;
import java.util.HashMap;
import java.util.Map;

/**
 * Telegram Cloud Gallery phone app.
 *
 * The app shows the website https://moneshteja.github.io/telegram-cloud-gallery/
 * in a full-screen WebView. All features (sign-in, Telegram account login, bot
 * login, sync, gallery, video player, backup) come from the website, so the app
 * always matches the site. This shell adds what the page needs on the phone:
 * saving downloaded files to Downloads, the file picker for Backup, and
 * full-screen video.
 */
public class MainActivity extends Activity {
    private static final String APP_HOST = "moneshteja.github.io";
    private static final String APP_PATH = "/telegram-cloud-gallery/";
    private static final String APP_URL = "https://" + APP_HOST + APP_PATH;
    private static final int FILE_CHOOSER_REQUEST = 1001;

    private WebView webView;
    private FrameLayout root;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private ValueCallback<Uri[]> filePathCallback;

    private final Map<String, OutputStream> saveStreams = new HashMap<>();
    private final Map<String, Uri> saveUris = new HashMap<>();
    private int nextSaveId = 0;

    // Added to the page after it loads. Clicks on <a download> links are sent
    // to the AndroidGallery bridge in base64 chunks, because Android WebView
    // does not download blob: links or streamed links on its own.
    private static final String DOWNLOAD_SHIM =
            "(function(){if(window.__tgDl)return;window.__tgDl=true;" +
            "function b64(u8){var s='',CH=0x8000;for(var i=0;i<u8.length;i+=CH){s+=String.fromCharCode.apply(null,u8.subarray(i,i+CH));}return btoa(s);}" +
            "async function save(a){var G=window.AndroidGallery;var href=a.href||a.getAttribute('href');if(!G||!href)return;" +
            "var name=a.getAttribute('download')||'gallery-file';var id=null;" +
            "try{var res=await fetch(href,{credentials:'include'});if(!res.ok)throw new Error('HTTP '+res.status);" +
            "var type=(res.headers.get('content-type')||'').split(';')[0];id=G.beginSave(name,type);if(id.indexOf('ERR:')===0){id=null;throw new Error('save');}" +
            "if(res.body&&res.body.getReader){var reader=res.body.getReader();for(;;){var r=await reader.read();if(r.done)break;if(r.value&&r.value.length){var w=G.writeChunk(id,b64(r.value));if(w)throw new Error(w);}}}" +
            "else{var buf=new Uint8Array(await res.arrayBuffer());var w2=G.writeChunk(id,b64(buf));if(w2)throw new Error(w2);}" +
            "var e=G.endSave(id);id=null;if(e)throw new Error(e);" +
            "}catch(err){if(id){try{G.abortSave(id);}catch(x){}}try{G.toast('Could not download the file.');}catch(x){}}}" +
            "document.addEventListener('click',function(ev){var t=ev.target;var a=t&&t.closest?t.closest('a[download]'):null;if(!a)return;ev.preventDefault();ev.stopImmediatePropagation();save(a);},true);" +
            "})();";

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        root = new FrameLayout(this);
        webView = new WebView(this);
        webView.setBackgroundColor(0xFFFFFFFF);
        root.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        webView.addJavascriptInterface(new Bridge(), "AndroidGallery");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (isAppUrl(uri)) return false;
                // Links to other sites (for example my.telegram.org) open in the phone browser.
                openExternal(uri);
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                view.evaluateJavascript(DOWNLOAD_SHIM, null);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (fullscreenView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                fullscreenView = view;
                fullscreenCallback = callback;
                root.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                webView.setVisibility(View.GONE);
                setFullscreenMode(true);
            }

            @Override
            public void onHideCustomView() {
                exitFullscreen();
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                    FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                try {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("*/*");
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    startActivityForResult(Intent.createChooser(intent, "Choose files"), FILE_CHOOSER_REQUEST);
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
                return true;
            }
        });

        webView.loadUrl(APP_URL);
    }

    private boolean isAppUrl(Uri uri) {
        String scheme = uri.getScheme();
        String host = uri.getHost();
        String path = uri.getPath();
        if (!"https".equalsIgnoreCase(scheme) || !APP_HOST.equalsIgnoreCase(host)) return false;
        if (path == null) return false;
        return path.startsWith(APP_PATH) || path.equals(APP_PATH.substring(0, APP_PATH.length() - 1));
    }

    private void openExternal(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, "No app can open this link.", Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode != FILE_CHOOSER_REQUEST) {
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

    private void exitFullscreen() {
        if (fullscreenView == null) return;
        root.removeView(fullscreenView);
        fullscreenView = null;
        webView.setVisibility(View.VISIBLE);
        setFullscreenMode(false);
        if (fullscreenCallback != null) {
            fullscreenCallback.onCustomViewHidden();
            fullscreenCallback = null;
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
    protected void onDestroy() {
        if (root != null && fullscreenView != null) {
            root.removeView(fullscreenView);
            fullscreenView = null;
        }
        synchronized (this) {
            for (OutputStream out : saveStreams.values()) {
                try {
                    out.close();
                } catch (IOException ignored) {
                    /* ignore */
                }
            }
            saveStreams.clear();
            saveUris.clear();
        }
        if (webView != null) {
            webView.removeJavascriptInterface("AndroidGallery");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private static String safeFileName(String name) {
        if (name == null || name.trim().isEmpty()) return "gallery-file";
        String cleaned = name.trim().replaceAll("[^A-Za-z0-9._-]", "_");
        return cleaned.isEmpty() ? "gallery-file" : cleaned;
    }

    private void abortSave(String id) {
        OutputStream out;
        Uri uri;
        synchronized (this) {
            out = saveStreams.remove(id);
            uri = saveUris.remove(id);
        }
        if (out != null) {
            try {
                out.close();
            } catch (IOException ignored) {
                /* ignore */
            }
        }
        if (uri != null) {
            try {
                getContentResolver().delete(uri, null, null);
            } catch (Exception ignored) {
                /* ignore */
            }
        }
    }

    /** Methods exposed to the page as window.AndroidGallery. */
    private class Bridge {
        @JavascriptInterface
        public String beginSave(String name, String mime) {
            try {
                String safeName = safeFileName(name);
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                values.put(MediaStore.Downloads.MIME_TYPE,
                        mime == null || mime.isEmpty() ? "application/octet-stream" : mime);
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                values.put(MediaStore.Downloads.IS_PENDING, 1);

                ContentResolver resolver = getContentResolver();
                Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) return "ERR:Could not create the file in Downloads.";
                OutputStream out = resolver.openOutputStream(uri);
                if (out == null) {
                    resolver.delete(uri, null, null);
                    return "ERR:Could not open the file in Downloads.";
                }
                String id;
                synchronized (MainActivity.this) {
                    id = String.valueOf(++nextSaveId);
                    saveStreams.put(id, out);
                    saveUris.put(id, uri);
                }
                return id;
            } catch (Exception e) {
                return "ERR:"
                        + (e.getMessage() == null ? "Could not save the file." : e.getMessage());
            }
        }

        @JavascriptInterface
        public String writeChunk(String id, String base64) {
            OutputStream out;
            synchronized (MainActivity.this) {
                out = saveStreams.get(id);
            }
            if (out == null) return "Could not save the file.";
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                out.write(bytes);
                return "";
            } catch (Exception e) {
                abortSave(id);
                return "Could not write the file.";
            }
        }

        @JavascriptInterface
        public String endSave(String id) {
            OutputStream out;
            Uri uri;
            synchronized (MainActivity.this) {
                out = saveStreams.remove(id);
                uri = saveUris.remove(id);
            }
            if (out == null || uri == null) return "Could not save the file.";
            try {
                out.flush();
                out.close();
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.IS_PENDING, 0);
                getContentResolver().update(uri, values, null, null);
            } catch (Exception e) {
                try {
                    getContentResolver().delete(uri, null, null);
                } catch (Exception ignored) {
                    /* ignore */
                }
                return "Could not save the file.";
            }
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    Toast.makeText(MainActivity.this, "Saved to Downloads", Toast.LENGTH_SHORT).show();
                }
            });
            return "";
        }

        @JavascriptInterface
        public void abortSave(String id) {
            MainActivity.this.abortSave(id);
        }

        @JavascriptInterface
        public void toast(String text) {
            if (text == null) return;
            final String message = text;
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    Toast.makeText(MainActivity.this, message, Toast.LENGTH_SHORT).show();
                }
            });
        }
    }
}
