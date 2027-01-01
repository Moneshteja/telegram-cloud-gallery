package com.cloudgallery.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.ContentResolver;
import android.content.Context;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;

import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.Settings;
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

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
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
 * saving downloaded files to Downloads, the file picker for Backup, backup
 * folder access, and full-screen video.
 */
public class MainActivity extends Activity {
    private static final String APP_HOST = "moneshteja.github.io";
    private static final String APP_PATH = "/telegram-cloud-gallery/";
    private static final String APP_URL = "https://" + APP_HOST + APP_PATH;
    private static final int FILE_CHOOSER_REQUEST = 1001;
    private static final int FOLDER_CHOOSER_REQUEST = 1002;
    private static final String BACKUP_CHANNEL_ID = "cg_backup_progress";
    private static final int BACKUP_NOTIF_ID = 8001;
    private static final String FOLDER_PREFS = "cg_backup_folders";
    private static final String FOLDER_KEY = "folders";

    private WebView webView;
    private FrameLayout root;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private ValueCallback<Uri[]> filePathCallback;

    private final Map<String, OutputStream> saveStreams = new HashMap<>();
    private final Map<String, Uri> saveUris = new HashMap<>();
    private int nextSaveId = 0;
    private final Map<String, InputStream> readStreams = new HashMap<>();
    private int nextReadId = 0;
    private final Map<String, OutputStream> nativeVideoStreams = new HashMap<>();
    private final Map<String, File> nativeVideoFiles = new HashMap<>();
    private int nextNativeVideoId = 0;

    // Added to the page after it loads. Clicks on <a download> links are sent
    // to the AndroidGallery bridge in base64 chunks, because Android WebView
    // does not download blob: links or streamed links on its own.
    private static final String DOWNLOAD_SHIM =
            "(function(){if(window.__tgDl)return;window.__tgDl=true;" +
            "function b64(u8){var s='',CH=0x8000;for(var i=0;i<u8.length;i+=CH){s+=String.fromCharCode.apply(null,u8.subarray(i,i+CH));}return btoa(s);}" +
            "async function save(a){var G=window.AndroidGallery;var href=a.href||a.getAttribute('href');if(!G||!href)return;" +
            "var name=a.getAttribute('download')||'gallery-file';var id=null;" +
            "try{var u=new URL(href,location.href);if(u.protocol!=='https:'&&u.protocol!=='http:'&&u.protocol!=='blob:'&&u.protocol!=='data:')throw new Error('scheme');" +
            "var creds=(u.origin===location.origin)?'include':'omit';" +
            "var res=await fetch(u.href,{credentials:creds});if(!res.ok)throw new Error('HTTP '+res.status);" +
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

        // Android 13 and newer need this permission before a notification can show.
        if (Build.VERSION.SDK_INT >= 33) {
            try {
                if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 1003);
                }
            } catch (Exception ignored) { /* ignore */ }
        }

        webView.loadUrl(startUrl(getIntent()));
    }

    private String startUrl(Intent intent) {
        boolean backup = intent != null && intent.getBooleanExtra("backup", false);
        return backup ? APP_URL + "?view=backup" : APP_URL;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null && intent.getBooleanExtra("backup", false) && webView != null) {
            webView.loadUrl(APP_URL + "?view=backup");
        }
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
        if (requestCode == FOLDER_CHOOSER_REQUEST) {
            String picked = "";
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                Uri uri = data.getData();
                try {
                    getContentResolver().takePersistableUriPermission(uri,
                            Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                } catch (Exception e) {
                    try {
                        getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    } catch (Exception ignored) {
                        /* only temporary access */
                    }
                }
                picked = addFolderToPrefs(uri.toString(), treeDisplayName(uri));
            }
            notifyFolderPicked(picked);
            return;
        }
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
            for (InputStream in : readStreams.values()) {
                try {
                    in.close();
                } catch (IOException ignored) {
                    /* ignore */
                }
            }
            readStreams.clear();
            for (OutputStream out : nativeVideoStreams.values()) {
                try {
                    out.close();
                } catch (IOException ignored) {
                    /* ignore */
                }
            }
            nativeVideoStreams.clear();
            for (File f : nativeVideoFiles.values()) {
                try { f.delete(); } catch (Exception ignored) { /* ignore */ }
            }
            nativeVideoFiles.clear();
        }
        if (webView != null) {
            webView.removeJavascriptInterface("AndroidGallery");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    /* ---------------- backup folder access (Storage Access Framework) ---------------- */

    private String treeDisplayName(Uri treeUri) {
        Cursor c = null;
        try {
            String docId = DocumentsContract.getTreeDocumentId(treeUri);
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
            c = getContentResolver().query(docUri,
                    new String[] { DocumentsContract.Document.COLUMN_DISPLAY_NAME }, null, null, null);
            if (c != null && c.moveToFirst()) {
                String name = c.getString(0);
                if (name != null && !name.isEmpty()) return name;
            }
        } catch (Exception ignored) {
            /* fall back to the URI text */
        } finally {
            if (c != null) {
                try {
                    c.close();
                } catch (Exception ignored) {
                    /* ignore */
                }
            }
        }
        String seg = treeUri.getLastPathSegment();
        if (seg != null) {
            int colon = seg.lastIndexOf(':');
            String tail = colon >= 0 ? seg.substring(colon + 1) : seg;
            if (!tail.isEmpty()) return tail;
        }
        return "Folder";
    }

    private JSONArray loadFolders() {
        try {
            SharedPreferences sp = getSharedPreferences(FOLDER_PREFS, MODE_PRIVATE);
            return new JSONArray(sp.getString(FOLDER_KEY, "[]"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    private void saveFolders(JSONArray arr) {
        try {
            getSharedPreferences(FOLDER_PREFS, MODE_PRIVATE).edit()
                    .putString(FOLDER_KEY, arr.toString()).apply();
        } catch (Exception ignored) {
            /* ignore */
        }
    }

    private String addFolderToPrefs(String id, String name) {
        JSONArray arr = loadFolders();
        try {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o != null && id.equals(o.optString("id"))) {
                    o.put("name", name);
                    saveFolders(arr);
                    return o.toString();
                }
            }
            JSONObject o = new JSONObject();
            o.put("id", id);
            o.put("name", name);
            arr.put(o);
            saveFolders(arr);
            return o.toString();
        } catch (Exception e) {
            return "";
        }
    }

    private void notifyFolderPicked(final String json) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (webView == null) return;
                webView.evaluateJavascript(
                        "window.__cgFolderPicked && window.__cgFolderPicked(" + JSONObject.quote(json) + ");",
                        null);
            }
        });
    }

    private void collectDocs(Uri treeUri, String parentDocId, String prefix, JSONArray out) {
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] cols = new String[] {
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED
        };
        Cursor c = null;
        try {
            c = getContentResolver().query(children, cols, null, null, null);
            if (c == null) return;
            while (c.moveToNext()) {
                String docId = c.getString(0);
                if (docId == null) continue;
                String name = c.getString(1);
                if (name == null || name.isEmpty()) name = "file";
                String mime = c.getString(2);
                long size = c.isNull(3) ? -1 : c.getLong(3);
                long modified = c.isNull(4) ? 0 : c.getLong(4);
                String rel = prefix.isEmpty() ? name : prefix + "/" + name;
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    collectDocs(treeUri, docId, rel, out);
                } else {
                    try {
                        JSONObject o = new JSONObject();
                        o.put("docId", docId);
                        o.put("name", name);
                        o.put("relPath", rel);
                        o.put("size", size);
                        o.put("mtime", modified);
                        o.put("mime", mime == null ? "" : mime);
                        out.put(o);
                    } catch (Exception ignored) {
                        /* skip this file */
                    }
                }
            }
        } catch (Exception ignored) {
            /* skip this folder part */
        } finally {
            if (c != null) {
                try {
                    c.close();
                } catch (Exception ignored) {
                    /* ignore */
                }
            }
        }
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
        public void pickBackupFolder() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                                | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                        startActivityForResult(intent, FOLDER_CHOOSER_REQUEST);
                    } catch (Exception e) {
                        notifyFolderPicked("");
                    }
                }
            });
        }

        @JavascriptInterface
        public String listBackupFolders() {
            return loadFolders().toString();
        }

        @JavascriptInterface
        public void removeBackupFolder(String id) {
            JSONArray arr = loadFolders();
            JSONArray next = new JSONArray();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                if (id != null && id.equals(o.optString("id"))) {
                    try {
                        getContentResolver().releasePersistableUriPermission(Uri.parse(id),
                                Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                    } catch (Exception ignored) {
                        /* ignore */
                    }
                    continue;
                }
                next.put(o);
            }
            saveFolders(next);
        }

        @JavascriptInterface
        public void removeAllBackupFolders() {
            JSONArray arr = loadFolders();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                try {
                    getContentResolver().releasePersistableUriPermission(Uri.parse(o.optString("id")),
                            Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                } catch (Exception ignored) {
                    /* ignore */
                }
            }
            saveFolders(new JSONArray());
        }

        private boolean isApprovedFolder(String id) {
            if (id == null || id.isEmpty()) return false;
            JSONArray arr = loadFolders();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o != null && id.equals(o.optString("id"))) return true;
            }
            return false;
        }

        @JavascriptInterface
        public String listBackupFolderFiles(String id) {
            JSONArray out = new JSONArray();
            if (!isApprovedFolder(id)) return out.toString();
            try {
                Uri treeUri = Uri.parse(id);
                String rootDoc = DocumentsContract.getTreeDocumentId(treeUri);
                collectDocs(treeUri, rootDoc, "", out);
            } catch (Exception ignored) {
                /* return what we have */
            }
            return out.toString();
        }

        @JavascriptInterface
        public String beginBackupRead(String folderId, String docId) {
            if (!isApprovedFolder(folderId)) return "ERR:Folder is not approved.";
            try {
                Uri treeUri = Uri.parse(folderId);
                Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                InputStream in = getContentResolver().openInputStream(docUri);
                if (in == null) return "ERR:Could not open the file.";
                String rid;
                synchronized (MainActivity.this) {
                    rid = String.valueOf(++nextReadId);
                    readStreams.put(rid, in);
                }
                return rid;
            } catch (Exception e) {
                return "ERR:" + (e.getMessage() == null ? "Could not open the file." : e.getMessage());
            }
        }

        @JavascriptInterface
        public String readBackupChunk(String readId, int maxBytes) {
            InputStream in;
            synchronized (MainActivity.this) {
                in = readStreams.get(readId);
            }
            if (in == null) return "ERR:Could not read the file.";
            try {
                int cap = Math.max(1024, Math.min(maxBytes, 1024 * 1024));
                byte[] buf = new byte[cap];
                int total = 0;
                while (total < cap) {
                    int n = in.read(buf, total, cap - total);
                    if (n < 0) break;
                    total += n;
                }
                if (total <= 0) return "";
                return Base64.encodeToString(buf, 0, total, Base64.NO_WRAP);
            } catch (Exception e) {
                endBackupRead(readId);
                return "ERR:Could not read the file.";
            }
        }

        @JavascriptInterface
        public void endBackupRead(String readId) {
            InputStream in;
            synchronized (MainActivity.this) {
                in = readStreams.remove(readId);
            }
            if (in != null) {
                try {
                    in.close();
                } catch (IOException ignored) {
                    /* ignore */
                }
            }
        }

        @JavascriptInterface
        public String deleteBackupFile(String folderId, String docId) {
            if (!isApprovedFolder(folderId)) return "Folder is not approved.";
            try {
                Uri treeUri = Uri.parse(folderId);
                Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                boolean ok = DocumentsContract.deleteDocument(getContentResolver(), docUri);
                return ok ? "" : "Could not delete the file.";
            } catch (Exception e) {
                return e.getMessage() == null ? "Could not delete the file." : e.getMessage();
            }
        }

        @JavascriptInterface
        public String beginNativeVideo(String name, String mime) {
            try {
                String safeName = safeFileName(name == null || name.trim().isEmpty() ? "video.mp4" : name);
                File dir = getCacheDir();
                if (dir == null) return "ERR:Could not create the video file.";
                int idNum;
                synchronized (MainActivity.this) { idNum = ++nextNativeVideoId; }
                File f = new File(dir, "nativevideo_" + idNum + "_" + safeName);
                FileOutputStream out = new FileOutputStream(f);
                String id = "NV" + idNum;
                synchronized (MainActivity.this) {
                    nativeVideoStreams.put(id, out);
                    nativeVideoFiles.put(id, f);
                }
                return id;
            } catch (Exception e) {
                return "ERR:" + (e.getMessage() == null ? "Could not create the video file." : e.getMessage());
            }
        }

        @JavascriptInterface
        public String writeNativeVideoChunk(String id, String base64) {
            OutputStream out;
            synchronized (MainActivity.this) { out = nativeVideoStreams.get(id); }
            if (out == null) return "Could not write the video.";
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                out.write(bytes);
                return "";
            } catch (Exception e) {
                abortNativeVideo(id);
                return "Could not write the video.";
            }
        }

        @JavascriptInterface
        public String endNativeVideo(String id) {
            OutputStream out;
            File f;
            synchronized (MainActivity.this) {
                out = nativeVideoStreams.remove(id);
                f = nativeVideoFiles.remove(id);
            }
            if (out == null || f == null) return "Could not play the video.";
            try {
                out.flush();
                out.close();
            } catch (IOException ignored) { /* ignore */ }
            final File file = f;
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent i = new Intent(MainActivity.this, VideoPlayerActivity.class);
                        i.putExtra(VideoPlayerActivity.EXTRA_PATH, file.getAbsolutePath());
                        startActivity(i);
                    } catch (Exception e) {
                        Toast.makeText(MainActivity.this, "Could not open the video player.", Toast.LENGTH_SHORT).show();
                    }
                }
            });
            return "";
        }

        @JavascriptInterface
        public void abortNativeVideo(String id) {
            OutputStream out;
            File f;
            synchronized (MainActivity.this) {
                out = nativeVideoStreams.remove(id);
                f = nativeVideoFiles.remove(id);
            }
            if (out != null) {
                try { out.close(); } catch (IOException ignored) { /* ignore */ }
            }
            if (f != null) {
                try { f.delete(); } catch (Exception ignored) { /* ignore */ }
            }
        }

        @JavascriptInterface
        public void showBackupProgress(int done, int total, String current) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            nm.cancel(BackupAlarmReceiver.NOTIF_ID);
            ensureBackupChannel(nm);
            String text = (total > 0)
                    ? (done + "/" + total + (current != null && !current.isEmpty() ? "  ·  " + current : ""))
                    : "Backing up...";
            Notification.Builder b = buildBackupNotification(nm, "Backing up", text, true);
            nm.notify(BACKUP_NOTIF_ID, b.build());
        }

        @JavascriptInterface
        public void showBackupResult(int okCount, int failCount, String details) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            nm.cancel(BackupAlarmReceiver.NOTIF_ID);
            ensureBackupChannel(nm);
            String title = (failCount == 0) ? "Backup complete" : "Backup finished with errors";
            String text = okCount + " sent, " + failCount + " failed.";
            if (details != null && !details.isEmpty()) {
                text = text + "  " + details;
            }
            Notification.Builder b = buildBackupNotification(nm, title, text, false);
            nm.notify(BACKUP_NOTIF_ID, b.build());
        }

        @JavascriptInterface
        public void clearBackupNotification() {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.cancel(BACKUP_NOTIF_ID);
                nm.cancel(BackupAlarmReceiver.NOTIF_ID);
            }
        }

        // Called when a backup run finished. Removes the reminder and moves the alarm to tomorrow.
        @JavascriptInterface
        public void backupCompleted() {
            try {
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.cancel(BackupAlarmReceiver.NOTIF_ID);
                BackupAlarmReceiver.scheduleAfterToday(MainActivity.this);
            } catch (Exception ignored) { /* ignore */ }
        }

        // "granted" or "denied" for Android notifications.
        @JavascriptInterface
        public String getNotificationPermission() {
            try {
                if (Build.VERSION.SDK_INT >= 33) {
                    return checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
                            ? "granted" : "denied";
                }
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                return (nm == null || nm.areNotificationsEnabled()) ? "granted" : "denied";
            } catch (Exception e) {
                return "granted";
            }
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (Build.VERSION.SDK_INT >= 33) {
                            requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 1003);
                        } else {
                            openNotificationSettings();
                        }
                    } catch (Exception ignored) { /* ignore */ }
                }
            });
        }

        @JavascriptInterface
        public void openNotificationSettings() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                        i.putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
                        startActivity(i);
                    } catch (Exception e) {
                        try {
                            startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                    Uri.parse("package:" + getPackageName())));
                        } catch (Exception ignored) { /* ignore */ }
                    }
                }
            });
        }

        @JavascriptInterface
        public void setScreenOrientation(final String mode) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if ("portrait".equals(mode)) {
                            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT);
                        } else if ("landscape".equals(mode)) {
                            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                        } else {
                            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                        }
                    } catch (Exception ignored) { /* ignore */ }
                }
            });
        }

        @JavascriptInterface
        public void setAutoBackupEnabled(boolean enabled) {
            BackupAlarmReceiver.setEnabled(MainActivity.this, enabled);
        }

        @JavascriptInterface
        public void setAutoBackupTime(String time) {
            // The web page keeps the canonical time. Save it and move the alarm if enabled.
            BackupAlarmReceiver.setTime(MainActivity.this, time);
        }

        private void ensureBackupChannel(NotificationManager nm) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel ch = nm.getNotificationChannel(BACKUP_CHANNEL_ID);
                if (ch == null) {
                    ch = new NotificationChannel(BACKUP_CHANNEL_ID, "Backup progress", NotificationManager.IMPORTANCE_LOW);
                    ch.setDescription("Shows backup progress.");
                    nm.createNotificationChannel(ch);
                }
            }
        }

        private Notification.Builder buildBackupNotification(NotificationManager nm, String title, String text, boolean ongoing) {
            Notification.Builder b;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                b = new Notification.Builder(MainActivity.this, BACKUP_CHANNEL_ID);
            } else {
                b = new Notification.Builder(MainActivity.this);
            }
            b.setContentTitle(title)
             .setContentText(text)
             .setSmallIcon(android.R.drawable.stat_sys_upload)
             .setOngoing(ongoing);
            return b;
        }

        @JavascriptInterface
        public void notifyBackupIdle() {
            /* no-op in the foreground app */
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
