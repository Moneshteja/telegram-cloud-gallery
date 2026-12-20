package com.cloudgallery.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.util.HashMap;
import java.util.Map;

public final class BackupFiles {
    private static final String FOLDER_PREFS = "cg_backup_folders";
    private static final String FOLDER_KEY = "folders";

    private static final Map<String, InputStream> readStreams = new HashMap<>();
    private static final Object readLock = new Object();
    private static int nextReadId = 0;

    private BackupFiles() {}

    public static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(FOLDER_PREFS, Context.MODE_PRIVATE);
    }

    public static JSONArray loadFolders(Context ctx) {
        try {
            return new JSONArray(prefs(ctx).getString(FOLDER_KEY, "[]"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    public static void saveFolders(Context ctx, JSONArray arr) {
        try {
            prefs(ctx).edit().putString(FOLDER_KEY, arr.toString()).apply();
        } catch (Exception ignored) {
            /* ignore */
        }
    }

    public static String addFolder(Context ctx, String id, String name) {
        JSONArray arr = loadFolders(ctx);
        try {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o != null && id.equals(o.optString("id"))) {
                    o.put("name", name);
                    saveFolders(ctx, arr);
                    return o.toString();
                }
            }
            JSONObject o = new JSONObject();
            o.put("id", id);
            o.put("name", name);
            arr.put(o);
            saveFolders(ctx, arr);
            return o.toString();
        } catch (Exception e) {
            return "";
        }
    }

    public static void removeFolder(Context ctx, String id) {
        JSONArray arr = loadFolders(ctx);
        JSONArray next = new JSONArray();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) continue;
            if (id != null && id.equals(o.optString("id"))) {
                try {
                    ctx.getContentResolver().releasePersistableUriPermission(Uri.parse(id),
                            android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION
                                    | android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                } catch (Exception ignored) {
                    /* ignore */
                }
                continue;
            }
            next.put(o);
        }
        saveFolders(ctx, next);
    }

    public static void removeAllFolders(Context ctx) {
        JSONArray arr = loadFolders(ctx);
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) continue;
            try {
                ctx.getContentResolver().releasePersistableUriPermission(Uri.parse(o.optString("id")),
                        android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION
                                | android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            } catch (Exception ignored) {
                /* ignore */
            }
        }
        saveFolders(ctx, new JSONArray());
    }

    public static String listFolderFiles(Context ctx, String id) {
        JSONArray out = new JSONArray();
        try {
            Uri treeUri = Uri.parse(id);
            String rootDoc = DocumentsContract.getTreeDocumentId(treeUri);
            collectDocs(ctx, treeUri, rootDoc, "", out);
        } catch (Exception ignored) {
            /* return what we have */
        }
        return out.toString();
    }

    private static void collectDocs(Context ctx, Uri treeUri, String parentDocId, String prefix, JSONArray out) {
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
            c = ctx.getContentResolver().query(children, cols, null, null, null);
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
                    collectDocs(ctx, treeUri, docId, rel, out);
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

    public static String beginRead(Context ctx, String folderId, String docId) {
        try {
            Uri treeUri = Uri.parse(folderId);
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
            InputStream in = ctx.getContentResolver().openInputStream(docUri);
            if (in == null) return "ERR:Could not open the file.";
            String rid;
            synchronized (readLock) {
                rid = String.valueOf(++nextReadId);
                readStreams.put(rid, in);
            }
            return rid;
        } catch (Exception e) {
            return "ERR:" + (e.getMessage() == null ? "Could not open the file." : e.getMessage());
        }
    }

    public static String readChunk(String readId, int maxBytes) {
        InputStream in;
        synchronized (readLock) {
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
            return android.util.Base64.encodeToString(buf, 0, total, android.util.Base64.NO_WRAP);
        } catch (Exception e) {
            endRead(readId);
            return "ERR:Could not read the file.";
        }
    }

    public static void endRead(String readId) {
        InputStream in;
        synchronized (readLock) {
            in = readStreams.remove(readId);
        }
        if (in != null) {
            try {
                in.close();
            } catch (Exception ignored) {
                /* ignore */
            }
        }
    }

    public static String deleteFile(Context ctx, String folderId, String docId) {
        try {
            Uri treeUri = Uri.parse(folderId);
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
            boolean ok = DocumentsContract.deleteDocument(ctx.getContentResolver(), docUri);
            return ok ? "" : "Could not delete the file.";
        } catch (Exception e) {
            return e.getMessage() == null ? "Could not delete the file." : e.getMessage();
        }
    }

    public static String treeDisplayName(Context ctx, Uri treeUri) {
        Cursor c = null;
        try {
            String docId = DocumentsContract.getTreeDocumentId(treeUri);
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
            c = ctx.getContentResolver().query(docUri,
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
}