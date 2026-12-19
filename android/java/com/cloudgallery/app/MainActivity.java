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
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.Map;

/**
 * Cloud Gallery phone app.
 *
 * The whole app (login to Telegram, photo index, previews, viewer) runs in this
 * WebView. Nothing is sent to a server of ours and no computer is needed.
 * The web files live in the APK assets and are served from
 * https://appassets.androidplatform.net/ so the page has a secure origin
 * (needed for WebCrypto, WebSocket to Telegram and local storage).
 */
public class MainActivity extends Activity {
    private static final String APP_HOST = "appassets.androidplatform.net";
    private static final String APP_URL = "https://" + APP_HOST + "/";

    private WebView webView;
    private FrameLayout root;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;

    private final Map<String, OutputStream> saveStreams = new HashMap<>();
    private final Map<String, Uri> saveUris = new HashMap<>();
    private int nextSaveId = 0;

    private static final int HTTP_CHUNK_BYTES = 96 * 1024;
    private final Map<String, HttpURLConnection> httpConns = new HashMap<>();
    private final Map<String, InputStream> httpStreams = new HashMap<>();
    private int nextHttpId = 0;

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
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        webView.addJavascriptInterface(new Bridge(), "AndroidGallery");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return serveAsset(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                String host = uri.getHost();
                if ("https".equals(scheme) && APP_HOST.equalsIgnoreCase(host)) return false;
                // Links to other sites (for example my.telegram.org) open in the phone browser.
                openExternal(uri);
                return true;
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
        });

        webView.loadUrl(APP_URL);
    }

    private WebResourceResponse serveAsset(Uri uri) {
        if (!APP_HOST.equalsIgnoreCase(uri.getHost())) return null;
        String path = uri.getPath();
        if (path == null || path.isEmpty() || "/".equals(path)) path = "/index.html";
        if (!"/index.html".equals(path) && !"/app.js".equals(path) && !"/app.css".equals(path)) {
            return notFound();
        }
        try {
            InputStream stream = getAssets().open(path.substring(1));
            String mime = path.endsWith(".html")
                    ? "text/html"
                    : path.endsWith(".js") ? "application/javascript" : "text/css";
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-cache");
            return new WebResourceResponse(mime, "utf-8", 200, "OK", headers, stream);
        } catch (IOException e) {
            return notFound();
        }
    }

    private WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found",
                new HashMap<String, String>(), new ByteArrayInputStream(new byte[0]));
    }

    private void openExternal(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, "No app can open this link.", Toast.LENGTH_SHORT).show();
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
            for (InputStream in : httpStreams.values()) {
                try {
                    in.close();
                } catch (IOException ignored) {
                    /* ignore */
                }
            }
            httpStreams.clear();
            for (HttpURLConnection conn : httpConns.values()) {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {
                    /* ignore */
                }
            }
            httpConns.clear();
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

    /** Methods exposed to the app as window.AndroidGallery: save to Downloads, and native HTTP download. */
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

        /** Starts a GET download with the phone's HTTP client. Returns "OK:<id>:<status>" or "ERR:<reason>". */
        @JavascriptInterface
        public String httpOpen(String url) {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setConnectTimeout(30000);
                conn.setReadTimeout(60000);
                conn.setRequestMethod("GET");
                conn.setRequestProperty("Accept-Encoding", "identity");
                int code = conn.getResponseCode();
                InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
                String id;
                synchronized (MainActivity.this) {
                    id = String.valueOf(++nextHttpId);
                    httpConns.put(id, conn);
                    if (in != null) httpStreams.put(id, in);
                }
                return "OK:" + id + ":" + code;
            } catch (Exception e) {
                if (conn != null) {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                        /* ignore */
                    }
                }
                return "ERR:" + (e.getMessage() == null ? "network error" : e.getMessage());
            }
        }

        /** Reads the next part of a download as base64. Returns "" at the end, or "ERR:<reason>". */
        @JavascriptInterface
        public String httpRead(String id) {
            InputStream in;
            synchronized (MainActivity.this) {
                in = httpStreams.get(id);
            }
            if (in == null) return "";
            try {
                byte[] buf = new byte[HTTP_CHUNK_BYTES];
                int n = in.read(buf);
                if (n <= 0) return "";
                return Base64.encodeToString(buf, 0, n, Base64.NO_WRAP);
            } catch (Exception e) {
                closeHttp(id);
                return "ERR:" + (e.getMessage() == null ? "read error" : e.getMessage());
            }
        }

        @JavascriptInterface
        public void httpClose(String id) {
            closeHttp(id);
        }
    }

    private void closeHttp(String id) {
        InputStream in;
        HttpURLConnection conn;
        synchronized (this) {
            in = httpStreams.remove(id);
            conn = httpConns.remove(id);
        }
        if (in != null) {
            try {
                in.close();
            } catch (IOException ignored) {
                /* ignore */
            }
        }
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
                /* ignore */
            }
        }
    }
}
