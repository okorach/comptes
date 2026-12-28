package org.okorach.comptes;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import com.chaquo.python.PyObject;
import com.chaquo.python.Python;
import com.chaquo.python.android.AndroidPlatform;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.UUID;

/**
 * The application: the web pages of Comptes in a WebView, served by the Python server that runs in the process.
 * The database is a file the user keeps where they want: its location is asked once, remembered, and asked again
 * as soon as the file is not found.
 */
public class MainActivity extends Activity {
    private static final int REQ_OPEN = 1;
    private static final int REQ_CREATE = 2;
    private static final int REQ_UPLOAD = 3;
    private static final int REQ_STORAGE = 4;
    private static final String PREF_DB = "database";
    private static final String LOCAL = "http://127.0.0.1:";

    private WebView web;
    private SharedPreferences prefs;
    private final String token = UUID.randomUUID().toString();
    private String loadedDb;           // the database served now
    private boolean asking;            // a dialog (permission, location of the database) is on the screen
    private boolean starting;
    private ValueCallback<Uri[]> upload;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("comptes", MODE_PRIVATE);
        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setBuiltInZoomControls(false);
        web.addJavascriptInterface(new Bridge(), "Android");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, android.webkit.WebResourceRequest request) {
                if (request.getUrl().toString().startsWith(LOCAL)) {
                    return false;
                }
                startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl()));
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (upload != null) {
                    upload.onReceiveValue(null);
                }
                upload = callback;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
                startActivityForResult(Intent.createChooser(pick, "Fichier"), REQ_UPLOAD);
                return true;
            }
        });
        web.setDownloadListener((url, agent, disposition, mime, length) -> download(url, disposition, mime));
        web.loadData("<p style='font-family:sans-serif;color:#888;text-align:center;margin-top:40vh'>Chargement…</p>", "text/html", "utf-8");
    }

    @Override
    protected void onResume() {
        super.onResume();
        begin();
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    /** What is missing to run, in order: the access to the storage, the database file; then the server. */
    private void begin() {
        if (asking || starting) {
            return;
        }
        if (!hasStorageAccess()) {
            askStorageAccess();
            return;
        }
        String db = prefs.getString(PREF_DB, null);
        if (db == null || !new File(db).isFile()) {
            askDatabase(db);
            return;
        }
        if (!db.equals(loadedDb)) {
            startServer(db);
        }
    }

    private boolean hasStorageAccess() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            return Environment.isExternalStorageManager();
        }
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.M
                || checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED;
    }

    private void askStorageAccess() {
        asking = true;
        new AlertDialog.Builder(this)
                .setTitle("Accès aux fichiers")
                .setMessage("La base de données est un fichier de l'appareil, en dehors de l'application. "
                        + "Autorisez l'accès aux fichiers pour qu'elle puisse le lire et l'enregistrer.")
                .setCancelable(false)
                .setPositiveButton("Autoriser", (d, w) -> {
                    asking = false;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        startActivity(new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                                Uri.parse("package:" + getPackageName())));
                    } else {
                        requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, REQ_STORAGE);
                    }
                })
                .setNegativeButton("Quitter", (d, w) -> finish())
                .show();
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        begin();
    }

    /** Asks where the database is (`lost`: the file that was used, which is not there any more, or null the first time). */
    private void askDatabase(String lost) {
        asking = true;
        loadedDb = null;   // the page is loaded again, whatever file is chosen
        String message = lost == null
                ? "Indiquez le fichier de la base de données (par exemple comptes.db). Cet emplacement sera mémorisé."
                : "Le fichier de la base de données est introuvable :\n" + lost + "\n\nIndiquez où il se trouve maintenant.";
        new AlertDialog.Builder(this)
                .setTitle("Base de données")
                .setMessage(message)
                .setCancelable(false)
                .setPositiveButton("Choisir le fichier…", (d, w) -> startActivityForResult(
                        new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"), REQ_OPEN))
                .setNeutralButton("Nouvelle base…", (d, w) -> startActivityForResult(
                        new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                                .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE, "comptes.db"), REQ_CREATE))
                .setNegativeButton("Quitter", (d, w) -> finish())
                .show();
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == REQ_UPLOAD) {
            if (upload != null) {
                upload.onReceiveValue(result == RESULT_OK ? WebChromeClient.FileChooserParams.parseResult(result, data) : null);
                upload = null;
            }
            return;
        }
        if (request != REQ_OPEN && request != REQ_CREATE) {
            return;
        }
        asking = false;
        String path = result == RESULT_OK && data != null ? toPath(data.getData()) : null;
        if (path == null && result == RESULT_OK) {
            Toast.makeText(this, "Choisissez un fichier du stockage de l'appareil ou de la carte SD "
                    + "(pas d'une application en ligne).", Toast.LENGTH_LONG).show();
        }
        if (path != null) {
            prefs.edit().putString(PREF_DB, path).apply();
        }
        begin();
    }

    /** The path of a file picked in the storage of the device or on a SD card; null for the other sources (online drives…). */
    private String toPath(Uri uri) {
        if (uri == null || !DocumentsContract.isDocumentUri(this, uri)) {
            return null;
        }
        String id = DocumentsContract.getDocumentId(uri);
        String authority = uri.getAuthority();
        if ("com.android.externalstorage.documents".equals(authority)) {
            int colon = id.indexOf(':');
            String volume = id.substring(0, Math.max(colon, 0));
            String base = "primary".equals(volume) ? Environment.getExternalStorageDirectory().getPath() : "/storage/" + volume;
            return base + "/" + id.substring(colon + 1);
        }
        if ("com.android.providers.downloads.documents".equals(authority) && id.startsWith("raw:")) {
            return id.substring(4);
        }
        return null;
    }

    private void startServer(String db) {
        starting = true;
        new Thread(() -> {
            try {
                if (!Python.isStarted()) {
                    Python.start(new AndroidPlatform(this));
                }
                File pages = new File(getFilesDir(), "static");
                copyAssets("static", pages);
                PyObject entry = Python.getInstance().getModule("android_entry");
                int port = entry.callAttr("start", db, pages.getPath(), token).toInt();
                runOnUiThread(() -> {
                    loadedDb = db;
                    web.loadUrl(LOCAL + port + "/?t=" + token);
                });
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(this, "Démarrage impossible : " + e.getMessage(), Toast.LENGTH_LONG).show());
            } finally {
                starting = false;
            }
        }).start();
    }

    private void copyAssets(String from, File to) throws java.io.IOException {
        String[] names = getAssets().list(from);
        if (names != null && names.length > 0) {
            if (!to.isDirectory() && !to.mkdirs()) {
                throw new java.io.IOException("Cannot create " + to);
            }
            for (String name : names) {
                copyAssets(from + "/" + name, new File(to, name));
            }
            return;
        }
        try (InputStream in = getAssets().open(from); OutputStream out = new FileOutputStream(to)) {
            byte[] buffer = new byte[16384];
            int n;
            while ((n = in.read(buffer)) > 0) {
                out.write(buffer, 0, n);
            }
        }
    }

    /** The exports (CSV) of the pages go to the Downloads folder of the device. */
    private void download(String url, String disposition, String mime) {
        new Thread(() -> {
            String message;
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                c.setRequestProperty("Cookie", "t=" + token);
                File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                File file = new File(dir, URLUtil.guessFileName(url, disposition, mime));
                try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(file)) {
                    byte[] buffer = new byte[16384];
                    int n;
                    while ((n = in.read(buffer)) > 0) {
                        out.write(buffer, 0, n);
                    }
                }
                message = "Enregistré dans Téléchargements : " + file.getName();
            } catch (Exception e) {
                message = "Téléchargement impossible : " + e.getMessage();
            }
            String shown = message;
            runOnUiThread(() -> Toast.makeText(this, shown, Toast.LENGTH_LONG).show());
        }).start();
    }

    /** What the pages can ask the application (see `api()` in app.js). */
    private class Bridge {
        @JavascriptInterface
        public void databaseMissing() {
            runOnUiThread(MainActivity.this::begin);
        }
    }
}
