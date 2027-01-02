package com.cloudgallery.app;

import android.content.ContentResolver;
import android.net.Uri;
import android.os.Build;
import android.provider.DocumentsContract;

import java.io.File;
import java.io.IOException;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Shared security validation helpers for the Android WebView shell,
 * Storage Access Framework bridge, and local video player.
 */
final class AppSecurity {
    static final String APP_HOST = "moneshteja.github.io";
    static final String APP_PATH = "/telegram-cloud-gallery/";
    static final String APP_URL = "https://" + APP_HOST + APP_PATH;

    private static final Pattern SAFE_MIME = Pattern.compile("^[a-zA-Z0-9.+_-]+/[a-zA-Z0-9.+_-]+$");

    private AppSecurity() {
    }

    /** True only for HTTPS URLs strictly inside this app's GitHub Pages origin and path. */
    static boolean isAppUrl(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        String host = uri.getHost();
        String path = uri.getPath();
        if (!"https".equalsIgnoreCase(scheme)) return false;
        if (!APP_HOST.equalsIgnoreCase(host)) return false;
        if (uri.getUserInfo() != null) return false;
        int port = uri.getPort();
        if (port != -1 && port != 443) return false;
        if (path == null) return false;
        return path.startsWith(APP_PATH) || path.equals(APP_PATH.substring(0, APP_PATH.length() - 1));
    }

    static boolean isAppUrl(String url) {
        if (url == null || url.isEmpty()) return false;
        try {
            return isAppUrl(Uri.parse(url));
        } catch (Exception e) {
            return false;
        }
    }

    /** Allow only safe external link schemes; block file://, content://, intent://, javascript://. */
    static boolean isSafeExternalUrl(Uri uri) {
        if (uri == null || uri.getScheme() == null) return false;
        String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
        return "https".equals(scheme) || "http".equals(scheme) || "mailto".equals(scheme) || "tg".equals(scheme);
    }

    /** Sanitize user/remote filenames before writing to Downloads or cacheDir. */
    static String safeFileName(String name) {
        if (name == null || name.trim().isEmpty()) return "gallery-file";
        String cleaned = name.trim().replaceAll("[^A-Za-z0-9._-]", "_");
        // Strip leading dots and collapse consecutive dots so dotfiles or ".." sequences cannot appear.
        cleaned = cleaned.replaceAll("\\.{2,}", "_").replaceAll("^\\.+", "");
        if (cleaned.isEmpty()) return "gallery-file";
        if (cleaned.length() > 120) {
            int dot = cleaned.lastIndexOf('.');
            if (dot > 0 && cleaned.length() - dot <= 12) {
                String ext = cleaned.substring(dot);
                cleaned = cleaned.substring(0, 120 - ext.length()) + ext;
            } else {
                cleaned = cleaned.substring(0, 120);
            }
        }
        return cleaned;
    }

    static String safeMime(String mime) {
        if (mime == null) return "application/octet-stream";
        String clean = mime.trim();
        int semi = clean.indexOf(';');
        if (semi >= 0) clean = clean.substring(0, semi).trim();
        return SAFE_MIME.matcher(clean).matches() ? clean : "application/octet-stream";
    }

    /** Defense-in-depth check ensuring a document ID belongs inside the approved SAF tree URI. */
    static boolean isValidDocIdForTree(ContentResolver resolver, Uri treeUri, String docId) {
        if (resolver == null || treeUri == null || docId == null || docId.isEmpty()) return false;
        if (docId.indexOf('\0') >= 0) return false;
        if (docId.contains("/../") || docId.startsWith("../") || docId.endsWith("/..") || "..".equals(docId)) {
            return false;
        }
        try {
            String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
            if (rootDocId == null || rootDocId.isEmpty()) return false;
            if (docId.equals(rootDocId)) return true;
            // Fast path: standard ExternalStorage / Downloads hierarchical prefix (zero extra Binder IPC).
            if (docId.startsWith(rootDocId + "/") || docId.startsWith(rootDocId + ":")) {
                return true;
            }
            // Fallback for opaque non-hierarchical document providers.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                try {
                    Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                    if (DocumentsContract.isChildDocument(resolver, treeUri, docUri)) {
                        return true;
                    }
                } catch (Exception ignored) {
                    /* treat as invalid */
                }
            }
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    /** Ensure a local file path resolves strictly inside expectedDir (prevents arbitrary read/delete). */
    static boolean isPathInsideDir(File expectedDir, String rawPath) {
        if (expectedDir == null || rawPath == null || rawPath.isEmpty()) return false;
        if (rawPath.indexOf('\0') >= 0) return false;
        try {
            String base = expectedDir.getCanonicalPath();
            if (!base.endsWith(File.separator)) base = base + File.separator;
            File target = new File(rawPath);
            String resolved = target.getCanonicalPath();
            return resolved.startsWith(base) && target.isFile();
        } catch (IOException e) {
            return false;
        }
    }
}
