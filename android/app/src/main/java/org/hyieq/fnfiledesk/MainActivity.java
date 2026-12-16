package org.hyieq.fnfiledesk;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.ProgressDialog;
import android.content.ContentResolver;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.text.InputType;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ListView;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.Locale;

/**
 * FnFileDesk 的 Android WebView 外壳。
 *
 * <p>职责边界很清楚：界面仍然由 Web 端提供（同一套移动端布局），
 * 这里只补齐 WebView 做不到的系统能力——下载、选文件/拍照、状态栏配色、
 * 返回键、以及应用内更新。
 */
public class MainActivity extends Activity {

    private static final String PREFS = "fnfiledesk";
    private static final String KEY_SERVER = "server_url";
    private static final String KEY_DOWNLOAD_DIR = "download_dir_uri";
    private static final String KEY_DOWNLOAD_DOC_ID = "download_dir_doc_id";
    private static final String KEY_USER_AGENT = "download_user_agent";
    private static final String KEY_PENDING_URL = "download_pending_url";
    private static final String KEY_PENDING_NAME = "download_pending_name";
    private static final String KEY_THEME_COLOR = "theme_color";
    private static final String DEFAULT_SERVER = "https://lanqiao.hyieq.org:8092/";
    /** DocumentsUI 在 Android 8+ 读官方 extra，老系统读旧字符串，两个都带上 */
    private static final String LEGACY_EXTRA_INITIAL_URI = "android.content.extra.INITIAL_URI";

    private static final int REQ_FILE = 1001;
    private static final int REQ_DOWNLOAD_DIR = 1003;

    private static final String BRIDGE_NAME = "FileDeskBridge";

    private WebView web;
    private ProgressBar progress;
    private View boot;
    private TextView bootStatus;
    private TextView bootHost;
    private boolean bootHidden = false;
    private LinearLayout offline;
    private TextView offlineMessage;

    private ValueCallback<Uri[]> fileCallback;
    private Uri cameraUri;

    private long lastBackAt = 0;
    private boolean pageReady = false;
    private boolean updateChecked = false;
    /** 用户选完保存目录后要发起的下载：{url, name} */
    private String[] pendingDownload;
    private ProgressDialog downloadDialog;
    private volatile boolean downloadCancelled;
    private volatile String downloadCookie = "";
    private volatile String downloadUserAgent = "";

    /** 沉浸式全屏状态与进入前的系统栏 flag，退出时用来还原 */
    private boolean immersive = false;
    private int savedFlags = 0;
    private Integer lastBarColor = null;
    private boolean lastBarDark = false;

    private final Handler main = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        web = findViewById(R.id.web);
        progress = findViewById(R.id.progress);
        boot = findViewById(R.id.boot);
        bootStatus = findViewById(R.id.boot_status);
        bootHost = findViewById(R.id.boot_host);
        offline = findViewById(R.id.offline);
        offlineMessage = findViewById(R.id.offline_msg);

        findViewById(R.id.offline_retry).setOnClickListener(v -> {
            offline.setVisibility(View.GONE);
            load(getServerUrl());
        });
        findViewById(R.id.offline_settings).setOnClickListener(v -> showServerDialog());

        setupWebView();

        UpdateChecker.cleanOld(this);

        load(getServerUrl());
    }

    // ---------------------------------------------------------------- 启动过渡页

    /** 显示启动过渡页，并把当前要连的服务器地址写在下面 */
    private void showBoot() {
        bootHidden = false;
        boot.setVisibility(View.VISIBLE);
        boot.setAlpha(1f);
        bootStatus.setText("正在连接服务器…");
        bootHost.setText(hostLabel(getServerUrl()));
    }

    private void hideBoot() {
        if (bootHidden) {
            return;
        }
        bootHidden = true;
        try {
            boot.animate()
                    .alpha(0f)
                    .setDuration(220)
                    .withEndAction(() -> boot.setVisibility(View.GONE))
                    .start();
        } catch (Exception e) {
            boot.setVisibility(View.GONE);
        }
    }

    /** 从服务器地址里取出 host:port，用于过渡页上的小胶囊 */
    private static String hostLabel(String url) {
        try {
            Uri uri = Uri.parse(url);
            String host = uri.getHost();
            if (host == null || host.isEmpty()) {
                return url == null ? "" : url;
            }
            int port = uri.getPort();
            return port > 0 ? host + ":" + port : host;
        } catch (Exception e) {
            return url == null ? "" : url;
        }
    }

    // ---------------------------------------------------------------- WebView

    private void setupWebView() {
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        /*
         * 必须显式打开：默认 false 时 WebView 不认页面的 viewport meta，
         * 手机上会拿到 980px 的布局宽度，760px 响应式断点直接失效
         * （表现就是整站按桌面版缩放，拖动页面没有任何滚动）。
         */
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(false);
        settings.setUserAgentString(
                settings.getUserAgentString() + " FileDeskApp/" + AppInfo.VERSION_NAME + " (Android)");
        getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                .putString(KEY_USER_AGENT, settings.getUserAgentString()).apply();

        web.setBackgroundColor(Color.WHITE);

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(web, false);

        web.addJavascriptInterface(new Bridge(), BRIDGE_NAME);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                if (("http".equals(scheme) || "https".equals(scheme)) && isSameServer(uri)) {
                    return false;
                }
                openExternally(uri);
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                pageReady = false;
                progress.setVisibility(View.VISIBLE);
                progress.setProgress(0);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                progress.setVisibility(View.GONE);
                pageReady = true;
                /* 页面可能已经自己调了 hideBoot（React 挂载后），这里兜底 600ms 后收起 */
                main.postDelayed(MainActivity.this::hideBoot, 600);
                injectStatusBarSync(view);
                /* 首屏之后再静默查一次更新，避免和页面加载抢带宽；进程内只查一次 */
                if (!updateChecked) {
                    updateChecked = true;
                    main.postDelayed(() -> UpdateChecker.check(MainActivity.this, false), 2500);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    progress.setVisibility(View.GONE);
                    boot.setVisibility(View.GONE);
                    bootHidden = true;
                    showOffline(error.getDescription() == null ? "网络不可用" : error.getDescription().toString());
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, android.net.http.SslError error) {
                /* 服务端是受信任证书；到这里说明有人在中间人劫持，直接拦掉 */
                handler.cancel();
                toast("证书校验失败，已阻止连接");
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                progress.setProgress(newProgress);
                progress.setVisibility(newProgress >= 100 ? View.GONE : View.VISIBLE);
                if (!bootHidden) {
                    if (newProgress >= 60) {
                        bootStatus.setText("正在加载界面…");
                    } else if (newProgress >= 20) {
                        bootStatus.setText("已连接，正在打开…");
                    }
                }
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) {
                    fileCallback.onReceiveValue(null);
                }
                fileCallback = callback;
                cameraUri = null;
                try {
                    startActivityForResult(buildFileIntent(params), REQ_FILE);
                    return true;
                } catch (Exception e) {
                    fileCallback = null;
                    toast("无法打开文件选择器：" + e.getMessage());
                    return false;
                }
            }
        });

        web.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) ->
                requestDownload(url, guessFileName(url, contentDisposition, mimeType)));
    }

    private Intent buildFileIntent(WebChromeClient.FileChooserParams params) {
        String[] accept = params == null ? null : params.getAcceptTypes();
        boolean multiple = params != null
                && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE;

        Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
        pick.addCategory(Intent.CATEGORY_OPENABLE);
        pick.setType(mimeForAccept(accept));
        if (multiple) {
            pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }

        Intent chooser = Intent.createChooser(pick, "选择文件");

        /* 页面用 capture 属性要拍照时，把相机挂到选择器里（不入库，直接写缓存目录） */
        if (params != null && params.isCaptureEnabled() && wantsImage(accept)) {
            try {
                File photo = new File(new File(getCacheDir(), "camera"), System.currentTimeMillis() + ".jpg");
                File parent = photo.getParentFile();
                if (parent != null) {
                    //noinspection ResultOfMethodCallIgnored
                    parent.mkdirs();
                }
                cameraUri = FileDeskProvider.uriForFile(this, photo);
                Intent camera = new android.content.Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE);
                camera.putExtra(android.provider.MediaStore.EXTRA_OUTPUT, cameraUri);
                camera.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{camera});
            } catch (Exception ignored) {
                cameraUri = null;
            }
        }
        return chooser;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_DOWNLOAD_DIR) {
            String[] pending = pendingDownload;
            pendingDownload = null;
            SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
            if (pending == null) {
                /* 选目录期间 Activity 被系统回收重建过，从 prefs 里把这次下载捞回来 */
                String savedUrl = prefs.getString(KEY_PENDING_URL, null);
                String savedName = prefs.getString(KEY_PENDING_NAME, null);
                if (savedUrl != null && !savedUrl.isEmpty()) {
                    pending = new String[]{savedUrl, savedName == null || savedName.isEmpty() ? "download" : savedName};
                }
            }
            prefs.edit().remove(KEY_PENDING_URL).remove(KEY_PENDING_NAME).apply();
            if (pending == null) {
                return;
            }
            if (resultCode != RESULT_OK || data == null || data.getData() == null) {
                toast("已取消下载");
                return;
            }
            Uri tree = data.getData();
            try {
                getContentResolver().takePersistableUriPermission(tree,
                        Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            } catch (Exception ignored) {
            }
            String docId;
            try {
                docId = DocumentsContract.getTreeDocumentId(tree);
            } catch (Exception e) {
                docId = "";
            }
            /* 记住这次选的目录，下次直接从它打开 */
            prefs.edit()
                    .putString(KEY_DOWNLOAD_DIR, tree.toString())
                    .putString(KEY_DOWNLOAD_DOC_ID, docId)
                    .apply();
            startTreeDownload(pending[0], pending[1], tree, docId);
            return;
        }
        if (requestCode != REQ_FILE) {
            super.onActivityResult(requestCode, resultCode, data);
            return;
        }
        Uri[] result = null;
        if (resultCode == RESULT_OK) {
            if (data == null) {
                /* 走的是相机分支：EXTRA_OUTPUT 已经在 cameraUri 里 */
                if (cameraUri != null) {
                    result = new Uri[]{cameraUri};
                }
            } else if (data.getClipData() != null && data.getClipData().getItemCount() > 0) {
                int count = data.getClipData().getItemCount();
                result = new Uri[count];
                for (int i = 0; i < count; i++) {
                    result[i] = data.getClipData().getItemAt(i).getUri();
                }
            } else if (data.getData() != null) {
                result = new Uri[]{data.getData()};
            } else if (cameraUri != null) {
                result = new Uri[]{cameraUri};
            }
        }
        if (fileCallback != null) {
            fileCallback.onReceiveValue(result);
            fileCallback = null;
        }
        cameraUri = null;
    }

    private static String mimeForAccept(String[] accept) {
        if (accept == null || accept.length == 0) {
            return "*/*";
        }
        String fallback = null;
        for (String raw : accept) {
            if (raw == null || raw.trim().isEmpty()) {
                continue;
            }
            String value = raw.trim().toLowerCase(Locale.ROOT);
            if ("*/*".equals(value)) {
                return "*/*";
            }
            if (value.startsWith("image/")) {
                return "image/*";
            }
            if (value.startsWith("video/")) {
                return "video/*";
            }
            if (value.startsWith("audio/")) {
                return "audio/*";
            }
            if (value.startsWith(".")) {
                continue;
            }
            if (fallback == null) {
                fallback = value;
            }
        }
        return fallback == null ? "*/*" : fallback;
    }

    private static boolean wantsImage(String[] accept) {
        if (accept == null || accept.length == 0) {
            return false;
        }
        for (String raw : accept) {
            if (raw != null && raw.trim().toLowerCase(Locale.ROOT).startsWith("image/")) {
                return true;
            }
        }
        return false;
    }

    // ---------------------------------------------------------------- 下载

    /** 页面内直链下载（未走桥的场景）。 */
    /**
     * 每次下载都弹系统文件夹选择器，并自动定位到上次选择的目录。
     * 选中的目录通过 SAF 持久授权记住，无需存储权限。
     */
    private void requestDownload(String url, String name) {
        if (url == null || url.isEmpty()) {
            return;
        }
        String safeName = sanitize(name == null || name.isEmpty() ? "download" : name);
        pendingDownload = new String[]{url, safeName};
        /* 请求头在主线程先取好：后台线程碰 WebView/CookieManager 在部分机型会直接抛错 */
        try {
            String ua = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_USER_AGENT, null);
            if (ua == null) {
                ua = settingsUserAgent();
            }
            downloadUserAgent = ua == null ? "" : ua;
        } catch (Exception ignored) {
            downloadUserAgent = "";
        }
        try {
            String cookie = CookieManager.getInstance().getCookie(url);
            downloadCookie = cookie == null ? "" : cookie;
        } catch (Exception ignored) {
            downloadCookie = "";
        }
        getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                .putString(KEY_PENDING_URL, url)
                .putString(KEY_PENDING_NAME, safeName)
                .apply();
        if (hasPersistedDownloadTree()) {
            /* 已经选过位置：用应用内文件夹选择器，直接从上次的目录打开。
               系统选择器在不少国产 ROM 上不认 EXTRA_INITIAL_URI，每次都会回到根目录。 */
            showFolderChooser();
        } else {
            openTreePicker();
        }
    }

    private boolean hasPersistedDownloadTree() {
        String tree = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_DOWNLOAD_DIR, null);
        if (tree == null || tree.isEmpty()) {
            return false;
        }
        try {
            Uri treeUri = Uri.parse(tree);
            for (android.content.UriPermission permission : getContentResolver().getPersistedUriPermissions()) {
                if (permission.getUri().equals(treeUri) && permission.isWritePermission()) {
                    return true;
                }
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    /** 系统文件夹选择器：只在第一次下载，或用户主动点「其他位置」时使用 */
    private void openTreePicker() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        String saved = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_DOWNLOAD_DIR, null);
        if (saved != null && !saved.isEmpty()) {
            try {
                Uri initial = Uri.parse(saved);
                intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, initial);
                intent.putExtra(LEGACY_EXTRA_INITIAL_URI, initial);
            } catch (Exception ignored) {
            }
        }
        try {
            startActivityForResult(intent, REQ_DOWNLOAD_DIR);
        } catch (Exception e) {
            pendingDownload = null;
            toast("无法打开文件夹选择器：" + e.getMessage());
        }
    }

    /**
     * 应用内文件夹选择器：基于上次授权的 SAF 目录树，从上次保存的位置打开，
     * 不依赖系统选择器对 EXTRA_INITIAL_URI 的支持。
     */
    /** 当前主题色（与 Web 端 mobileColor.ts 的 4 种素色一致），影响选择面板的图标底色与主按钮 */
    private int themeColor(String key) {
        switch (key == null ? "" : key) {
            case "brick":
                return 0xFFC05A3C;
            case "violet":
                return 0xFF6A55C9;
            case "gray":
                return 0xFF5F6675;
            case "blue":
            default:
                return 0xFF4D86E8;
        }
    }

    private int themeSoftColor(String key) {
        switch (key == null ? "" : key) {
            case "brick":
                return 0xFFF7E5DB;
            case "violet":
                return 0xFFECE7FA;
            case "gray":
                return 0xFFE9EAEC;
            case "blue":
            default:
                return 0xFFE6EFFC;
        }
    }

    /** 让原生侧（保存位置面板）跟随 Web 端选中的主题色 */
    private void applySheetTheme(LinearLayout root, String key) {
        try {
            int accent = themeColor(key);
            int soft = themeSoftColor(key);
            android.graphics.drawable.Drawable iconBg = getResources().getDrawable(R.drawable.sheet_icon_bg).mutate();
            iconBg.setColorFilter(soft, android.graphics.PorterDuff.Mode.SRC_IN);
            View icon = root.findViewById(R.id.picker_icon);
            if (icon != null) icon.setBackground(iconBg);
            View save = root.findViewById(R.id.picker_save);
            if (save != null) {
                android.graphics.drawable.Drawable d = getResources().getDrawable(R.drawable.sheet_btn_primary).mutate();
                d.setColorFilter(accent, android.graphics.PorterDuff.Mode.SRC_IN);
                save.setBackground(d);
            }
            View cancel = root.findViewById(R.id.picker_cancel);
            if (cancel != null && cancel instanceof TextView) ((TextView) cancel).setTextColor(accent);
        } catch (Exception ignored) {
        }
    }

    /** 文件夹列表的每一行：米白圆角卡片 + 主色图标磁贴 + 名称 + 箭头 */
    private View buildFolderRow(String name, String hint, String colorKey) {
        return new PickerRowView(this, name, hint, themeSoftColor(colorKey));
    }

    private void showFolderChooser() {
        final SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        final String treeStr = prefs.getString(KEY_DOWNLOAD_DIR, null);
        if (treeStr == null || treeStr.isEmpty()) {
            openTreePicker();
            return;
        }
        final Uri tree = Uri.parse(treeStr);
        String startDoc = prefs.getString(KEY_DOWNLOAD_DOC_ID, null);
        if (startDoc == null || startDoc.isEmpty()) {
            startDoc = DocumentsContract.getTreeDocumentId(tree);
        }
        final String rootName = treeDisplayName(tree);
        final String colorKey = prefs.getString(KEY_THEME_COLOR, "blue");

        final java.util.ArrayList<String> docStack = new java.util.ArrayList<>();
        final java.util.ArrayList<String> nameStack = new java.util.ArrayList<>();
        docStack.add(startDoc);
        nameStack.add(rootName);

        final LinearLayout root = (LinearLayout) getLayoutInflater().inflate(R.layout.sheet_folder_picker, null);
        final TextView title = root.findViewById(R.id.picker_title);
        final TextView subtitle = root.findViewById(R.id.picker_subtitle);
        final TextView path = root.findViewById(R.id.picker_path);
        final TextView status = root.findViewById(R.id.picker_status);
        final ListView list = root.findViewById(R.id.picker_list);
        final TextView up = root.findViewById(R.id.picker_up);
        final TextView other = root.findViewById(R.id.picker_other);
        final TextView save = root.findViewById(R.id.picker_save);
        final TextView cancel = root.findViewById(R.id.picker_cancel);
        applySheetTheme(root, colorKey);

        final java.util.ArrayList<String> names = new java.util.ArrayList<>();
        final java.util.ArrayList<String> ids = new java.util.ArrayList<>();
        final ArrayAdapter<String> adapter = new ArrayAdapter<String>(this, 0, names) {
            @Override
            public View getView(int position, View convertView, ViewGroup parent) {
                return buildFolderRow(names.get(position), "文件夹", colorKey);
            }
        };
        list.setAdapter(adapter);

        /* 用底部弹层窗口展示：圆角上沿、暖白底、点击外部关闭 */
        final android.app.Dialog dialog = new android.app.Dialog(this);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        dialog.setContentView(root);
        Window win = dialog.getWindow();
        if (win != null) {
            win.setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(0));
            win.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            win.setGravity(android.view.Gravity.BOTTOM);
            win.setDimAmount(0.42f);
            win.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        }
        dialog.setCanceledOnTouchOutside(true);

        class Loader {
            int token = 0;

            void refresh() {
                final int my = ++token;
                final String docId = docStack.get(docStack.size() - 1);
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < nameStack.size(); i++) {
                    if (i > 0) sb.append(" / ");
                    sb.append(nameStack.get(i));
                }
                String currentPath = sb.toString();
                title.setText("下载到");
                subtitle.setText(currentPath);
                path.setText("保存到：" + currentPath);
                up.setEnabled(docStack.size() > 1);
                up.setAlpha(docStack.size() > 1 ? 1f : 0.45f);
                status.setVisibility(View.VISIBLE);
                status.setText("正在读取文件夹…");
                list.setVisibility(View.GONE);
                names.clear();
                ids.clear();
                adapter.notifyDataSetChanged();
                new Thread(() -> {
                    final java.util.ArrayList<String> foundNames = new java.util.ArrayList<>();
                    final java.util.ArrayList<String> foundIds = new java.util.ArrayList<>();
                    boolean ok = true;
                    try {
                        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId);
                        String[] projection = new String[]{
                                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                                DocumentsContract.Document.COLUMN_MIME_TYPE};
                        android.database.Cursor cursor = getContentResolver().query(children, projection, null, null, null);
                        if (cursor != null) {
                            try {
                                java.util.TreeMap<String, String> sorted = new java.util.TreeMap<>(String.CASE_INSENSITIVE_ORDER);
                                while (cursor.moveToNext()) {
                                    String id = cursor.getString(0);
                                    String name = cursor.getString(1);
                                    String mime = cursor.getString(2);
                                    if (id == null || name == null) continue;
                                    if (!DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) continue;
                                    sorted.put(name, id);
                                }
                                foundNames.addAll(sorted.keySet());
                                foundIds.addAll(sorted.values());
                            } finally {
                                cursor.close();
                            }
                        } else {
                            ok = false;
                        }
                    } catch (Exception e) {
                        ok = false;
                    }
                    final boolean success = ok;
                    main.post(() -> {
                        if (my != token || !dialog.isShowing()) {
                            return;
                        }
                        if (!success) {
                            /* 目录已不可访问（被删 / 授权失效）：退回树的根目录，仍失败就重新授权 */
                            if (docStack.size() > 1) {
                                docStack.subList(1, docStack.size()).clear();
                                nameStack.subList(1, nameStack.size()).clear();
                                refresh();
                            } else {
                                dialog.dismiss();
                                prefs.edit().remove(KEY_DOWNLOAD_DIR).remove(KEY_DOWNLOAD_DOC_ID).apply();
                                openTreePicker();
                            }
                            return;
                        }
                        names.addAll(foundNames);
                        ids.addAll(foundIds);
                        adapter.notifyDataSetChanged();
                        status.setVisibility(names.isEmpty() ? View.VISIBLE : View.GONE);
                        status.setText("这里没有子文件夹，可直接点「下载到这里」");
                        list.setVisibility(names.isEmpty() ? View.GONE : View.VISIBLE);
                        if (!names.isEmpty()) {
                            /* ListView 并不支持 android:maxHeight，wrap_content 会把按钮顶出屏幕。
                               这里按屏幕高度算一个上限：条目多时列表内部滚动，底部按钮始终可见。 */
                            float d = getResources().getDisplayMetrics().density;
                            int screenH = getResources().getDisplayMetrics().heightPixels;
                            int maxH = Math.min((int) (400 * d), screenH - (int) (360 * d));
                            maxH = Math.max((int) (170 * d), maxH);
                            int rowH = (int) ((64 + 10) * d);
                            int want = names.size() * rowH;
                            ViewGroup.LayoutParams lp = list.getLayoutParams();
                            lp.height = Math.min(want, maxH);
                            list.setLayoutParams(lp);
                        }
                    });
                }, "fd-dir-list").start();
            }
        }
        final Loader loader = new Loader();

        list.setOnItemClickListener((parent, view, position, id) -> {
            if (position < 0 || position >= ids.size()) return;
            docStack.add(ids.get(position));
            nameStack.add(names.get(position));
            loader.refresh();
        });
        up.setOnClickListener(v -> {
            if (docStack.size() > 1) {
                docStack.remove(docStack.size() - 1);
                nameStack.remove(nameStack.size() - 1);
                loader.refresh();
            }
        });
        other.setOnClickListener(v -> {
            dialog.dismiss();
            openTreePicker();
        });
        cancel.setOnClickListener(v -> dialog.dismiss());
        save.setOnClickListener(v -> {
            String[] pending = pendingDownload;
            if (pending == null) {
                String savedUrl = prefs.getString(KEY_PENDING_URL, null);
                String savedName = prefs.getString(KEY_PENDING_NAME, null);
                if (savedUrl != null && !savedUrl.isEmpty()) {
                    pending = new String[]{savedUrl, savedName == null || savedName.isEmpty() ? "download" : savedName};
                }
            }
            if (pending == null) {
                dialog.dismiss();
                return;
            }
            String docId = docStack.get(docStack.size() - 1);
            /* 记住这次选的目录，下次直接从它打开 */
            prefs.edit()
                    .putString(KEY_DOWNLOAD_DIR, tree.toString())
                    .putString(KEY_DOWNLOAD_DOC_ID, docId)
                    .remove(KEY_PENDING_URL)
                    .remove(KEY_PENDING_NAME)
                    .apply();
            pendingDownload = null;
            dialog.dismiss();
            startTreeDownload(pending[0], pending[1], tree, docId);
        });
        dialog.show();
        loader.refresh();
    }

    private void startTreeDownload(final String url, final String name, final Uri tree, final String parentDocId) {
        final ContentResolver resolver = getContentResolver();
        String picked = docDisplayName(tree, parentDocId);
        final String folderName = picked.isEmpty() ? treeDisplayName(tree) : picked;
        downloadCancelled = false;
        /* 选目录期间登录态可能变了，这里在主线程重新取一次 Cookie */
        try {
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null && !cookie.isEmpty()) {
                downloadCookie = cookie;
            }
        } catch (Exception ignored) {
        }

        final ProgressDialog dialog = new ProgressDialog(this);
        dialog.setProgressStyle(ProgressDialog.STYLE_HORIZONTAL);
        dialog.setTitle(name);
        dialog.setMessage(folderName.isEmpty() ? "正在下载…" : "正在下载到「" + folderName + "」…");
        dialog.setMax(100);
        dialog.setProgress(0);
        dialog.setCancelable(false);
        dialog.setCanceledOnTouchOutside(false);
        dialog.show();
        dialog.setButton(DialogInterface.BUTTON_NEGATIVE, "取消", (d, which) -> downloadCancelled = true);
        downloadDialog = dialog;

        new Thread(() -> {
            String failure = null;
            boolean usedFallback = false;
            Uri doc = null;
            try {
                Uri parent = DocumentsContract.buildDocumentUriUsingTree(tree, parentDocId);
                doc = DocumentsContract.createDocument(resolver, parent, guessMime(name), name);
                if (doc == null) {
                    throw new IllegalStateException("所选文件夹不允许写入");
                }
                copyDownload(url, doc, dialog);
            } catch (Exception e) {
                String message = e.getMessage() == null ? e.toString() : e.getMessage();
                if ("已取消".equals(message)) {
                    failure = message;
                } else {
                    /* 选中的目录写不进去（某些系统目录 / 只读提供方 / 文件冲突）时
                       退回系统「下载」目录，保证一定能存下来 */
                    if (doc != null) {
                        try {
                            DocumentsContract.deleteDocument(resolver, doc);
                        } catch (Exception ignored) {
                        }
                        doc = null;
                    }
                    try {
                        Uri fallback = createPublicDownloadDocument(name);
                        if (fallback == null) {
                            throw new IllegalStateException(message);
                        }
                        doc = fallback;
                        usedFallback = true;
                        final String notice = "所选文件夹保存失败（" + message + "），已改存到「下载」目录";
                        main.post(() -> {
                            if (!isFinishing() && !isDestroyed() && downloadDialog == dialog) {
                                dialog.setMessage(notice);
                            }
                        });
                        copyDownload(url, doc, dialog);
                        finishPublicDocument(doc);
                    } catch (Exception fallbackError) {
                        String fmsg = fallbackError.getMessage() == null ? fallbackError.toString() : fallbackError.getMessage();
                        failure = message + "；改存「下载」目录也失败：" + fmsg;
                    }
                }
            }
            if (failure != null && doc != null) {
                deleteDocumentQuietly(resolver, doc);
            }

            final String error = failure;
            final boolean fallbackDone = usedFallback && error == null;
            main.post(() -> {
                if (!isFinishing() && !isDestroyed()) {
                    try {
                        dialog.dismiss();
                    } catch (Exception ignored) {
                    }
                }
                if (downloadDialog == dialog) {
                    downloadDialog = null;
                }
                if (error == null) {
                    if (fallbackDone) {
                        toast("已保存到系统「下载」目录：" + name);
                    } else {
                        toast(folderName.isEmpty() ? "已保存：" + name : "已保存到「" + folderName + "」：" + name);
                    }
                } else if ("已取消".equals(error)) {
                    toast("已取消下载");
                } else {
                    toast("下载失败：" + error);
                }
            });
        }, "fd-download").start();
    }

    /** 把服务器响应流写入目标文档；失败抛异常。 */
    private void copyDownload(final String url, final Uri doc, final ProgressDialog dialog) throws Exception {
        final ContentResolver resolver = getContentResolver();
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(30000);
        conn.setInstanceFollowRedirects(true);
        applyDownloadHeaders(conn, url);
        int code = conn.getResponseCode();
        if (code != 200) {
            String hint = "";
            try {
                InputStream err = conn.getErrorStream();
                if (err != null) {
                    byte[] buf = new byte[512];
                    int n = err.read(buf);
                    if (n > 0) hint = new String(buf, 0, n, "UTF-8");
                    err.close();
                }
            } catch (Exception ignored) {
            }
            conn.disconnect();
            throw new IllegalStateException("服务器返回 HTTP " + code + (hint.isEmpty() ? "" : "：" + hint.trim()));
        }
        String ctype = conn.getContentType();
        if (ctype != null && ctype.contains("application/json")) {
            /* 服务端出错时会返回 JSON 而不是文件内容，别把错误信息当文件存下去 */
            InputStream err = conn.getInputStream();
            byte[] buf = new byte[1024];
            int n = err.read(buf);
            String text = n > 0 ? new String(buf, 0, n, "UTF-8") : "";
            err.close();
            conn.disconnect();
            throw new IllegalStateException("服务器未返回文件：" + text);
        }
        long total = conn.getContentLengthLong();
        InputStream in = conn.getInputStream();
        OutputStream out = resolver.openOutputStream(doc, "w");
        if (out == null) {
            in.close();
            conn.disconnect();
            throw new IllegalStateException("无法写入目标文件");
        }
        try {
            byte[] buffer = new byte[64 * 1024];
            long done = 0;
            int lastPercent = -1;
            int read;
            while ((read = in.read(buffer)) != -1) {
                if (downloadCancelled) {
                    throw new IllegalStateException("已取消");
                }
                out.write(buffer, 0, read);
                done += read;
                if (total > 0) {
                    int percent = (int) (done * 100 / total);
                    if (percent != lastPercent) {
                        lastPercent = percent;
                        final int shown = percent;
                        main.post(() -> {
                            if (!isFinishing() && !isDestroyed()) {
                                dialog.setProgress(shown);
                            }
                        });
                    }
                }
            }
            out.flush();
        } finally {
            try {
                out.close();
            } catch (Exception ignored) {
            }
            try {
                in.close();
            } catch (Exception ignored) {
            }
            conn.disconnect();
        }
        if (downloadCancelled) {
            throw new IllegalStateException("已取消");
        }
    }

    /** 下载写入完成后把 MediaStore 里的 IS_PENDING 清掉，文件才会出现在系统文件管理器里。 */
    private void finishPublicDocument(Uri doc) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && doc != null
                && "content".equals(doc.getScheme())) {
            android.content.ContentValues done = new android.content.ContentValues();
            done.put(android.provider.MediaStore.MediaColumns.IS_PENDING, 0);
            try {
                getContentResolver().update(doc, done, null, null);
            } catch (Exception ignored) {
            }
        }
    }

    /** 删除写了一半的文件：MediaStore 的 URI 不能用 DocumentsContract 删。 */
    private void deleteDocumentQuietly(ContentResolver resolver, Uri doc) {
        if (doc == null) {
            return;
        }
        try {
            if ("file".equals(doc.getScheme())) {
                new File(doc.getPath()).delete();
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                    && doc.getAuthority() != null && doc.getAuthority().contains("media")) {
                resolver.delete(doc, null, null);
            } else {
                DocumentsContract.deleteDocument(resolver, doc);
            }
        } catch (Exception ignored) {
        }
    }

    /** 在公共「下载」目录建一个文件：API 29+ 走 MediaStore，老系统直接写公共目录。 */
    private Uri createPublicDownloadDocument(String name) throws Exception {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            android.content.ContentValues values = new android.content.ContentValues();
            values.put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, uniquePublicName(name));
            values.put(android.provider.MediaStore.MediaColumns.MIME_TYPE, guessMime(name));
            values.put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/蓝乔文件");
            values.put(android.provider.MediaStore.MediaColumns.IS_PENDING, 1);
            Uri uri = getContentResolver().insert(
                    android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) {
                throw new IllegalStateException("无法在「下载」目录创建文件");
            }
            return uri;
        }
        File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "蓝乔文件");
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IllegalStateException("无法创建「下载/蓝乔文件」目录");
        }
        File target = new File(dir, uniquePublicName(name));
        return Uri.fromFile(target);
    }

    /** 同名的文件已经在「下载/蓝乔文件」里时追加 (1) (2)，避免覆盖 */
    private String uniquePublicName(String name) {
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "蓝乔文件");
        File candidate = new File(dir, name);
        int index = 1;
        while (candidate.exists()) {
            candidate = new File(dir, base + " (" + index + ")" + ext);
            index++;
        }
        return candidate.getName();
    }

    /** 共享的下载请求头：Cookie 必须在调用线程（bridge 线程）取，不能从后台线程碰 WebView */
    private void applyDownloadHeaders(java.net.HttpURLConnection conn, String url) {
        String ua = downloadUserAgent;
        if (ua != null && !ua.isEmpty()) {
            conn.setRequestProperty("User-Agent", ua);
        }
        String cookie = downloadCookie;
        if (cookie != null && !cookie.isEmpty()) {
            conn.setRequestProperty("Cookie", cookie);
        }
    }

    private String settingsUserAgent() {
        try {
            return web.getSettings().getUserAgentString();
        } catch (Exception e) {
            return "";
        }
    }

    private String docDisplayName(Uri tree, String docId) {
        if (docId == null || docId.isEmpty()) {
            return "";
        }
        try (android.database.Cursor cursor = getContentResolver().query(
                DocumentsContract.buildDocumentUriUsingTree(tree, docId),
                new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String value = cursor.getString(0);
                if (value != null && !value.isEmpty()) {
                    return value;
                }
            }
        } catch (Exception ignored) {
        }
        return "";
    }

    private String treeDisplayName(Uri tree) {
        try (android.database.Cursor cursor = getContentResolver().query(
                DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree)),
                new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String value = cursor.getString(0);
                if (value != null && !value.isEmpty()) {
                    return value;
                }
            }
        } catch (Exception ignored) {
        }
        return "";
    }

    private static String guessMime(String name) {
        int dot = name.lastIndexOf('.');
        if (dot >= 0 && dot < name.length() - 1) {
            String ext = name.substring(dot + 1).toLowerCase(Locale.ROOT);
            String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            if (mime != null && !mime.isEmpty()) {
                return mime;
            }
            if ("zip".equals(ext)) {
                return "application/zip";
            }
            if ("mkv".equals(ext)) {
                return "video/x-matroska";
            }
        }
        return "application/octet-stream";
    }

    private static String sanitize(String name) {
        String clean = name == null ? "" : name.replace('\\', '_').replace('/', '_').trim();
        if (clean.isEmpty()) {
            clean = "download";
        }
        return clean.length() > 120 ? clean.substring(0, 120) : clean;
    }

    private static String guessFileName(String url, String contentDisposition, String mimeType) {
        if (contentDisposition != null) {
            String[] keys = {"filename*=UTF-8''", "filename=\"", "filename="};
            for (String key : keys) {
                int at = contentDisposition.indexOf(key);
                if (at < 0) {
                    continue;
                }
                String value = contentDisposition.substring(at + key.length());
                int end = value.indexOf('"');
                if (end < 0) {
                    end = value.indexOf(';');
                }
                String name = end >= 0 ? value.substring(0, end) : value;
                name = name.trim();
                if (!name.isEmpty()) {
                    try {
                        name = java.net.URLDecoder.decode(name, "UTF-8");
                    } catch (Exception ignored) {
                    }
                    return sanitize(name);
                }
            }
        }
        String path = Uri.parse(url).getLastPathSegment();
        if (path != null && !path.isEmpty()) {
            return sanitize(path);
        }
        return mimeType != null && mimeType.contains("zip") ? "download.zip" : "download";
    }

    // ---------------------------------------------------------------- 页面桥

    /** 暴露给 Web 端的原生能力，方法名与 src/webApi.ts 里的调用保持一致。 */
    private final class Bridge {

        @JavascriptInterface
        public void download(final String pathsJson, final String name) {
            main.post(() -> {
                try {
                    String base = MainActivity.this.getServerUrl();
                    String separators = base.endsWith("/") ? "" : "/";
                    String url = base + separators + "api/fs/download?paths="
                            + URLEncoder.encode(pathsJson == null ? "[]" : pathsJson, "UTF-8")
                            + "&name=" + URLEncoder.encode(name == null ? "" : name, "UTF-8");
                    requestDownload(url, name == null || name.isEmpty() ? "download.zip" : name);
                } catch (Exception e) {
                    toast("下载失败：" + e.getMessage());
                }
            });
        }

        @JavascriptInterface
        public void setThemeColor(final String value) {
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_THEME_COLOR, value == null ? "blue" : value).apply();
        }

        @JavascriptInterface
        public void checkUpdate() {
            main.post(() -> UpdateChecker.check(MainActivity.this, true));
        }

        @JavascriptInterface
        public String getVersion() {
            return AppInfo.versionName(MainActivity.this);
        }

        @JavascriptInterface
        public String getVersionCode() {
            return String.valueOf(AppInfo.versionCode(MainActivity.this));
        }

        @JavascriptInterface
        public String getServerUrl() {
            return MainActivity.this.getServerUrl();
        }

        @JavascriptInterface
        public void openSettings() {
            main.post(MainActivity.this::showServerDialog);
        }

        /**
         * 页面把自身背景色同步给原生，状态栏/导航栏才不会和页面"撞色"。
         *
         * @param cssColor rgb(r, g, b) 或 #rrggbb
         * @param dark     页面是否处于深色主题（决定状态栏图标是白还是黑）
         */
        @JavascriptInterface
        public void setStatusBar(final String cssColor, final boolean dark) {
            final int color = parseCssColor(cssColor, dark ? Color.BLACK : Color.WHITE);
            main.post(() -> applyBarColors(color, dark));
        }

        /**
         * 真正的沉浸式全屏：连系统状态栏和导航栏一起隐藏。
         *
         * <p>Web 端做不到这一点（Fullscreen API 在 WebView 里不接管系统栏），
         * 所以照片/视频查看器打开时调用它，退出时再传 false。
         *
         * <p>用 {@code setSystemUiVisibility} 的 immersive sticky 组合而不是
         * {@code WindowInsetsController}：minSdk 是 24，前者在 24 到 30 都稳定，
         * 30 以上仍然有效（只是官方标注为 legacy）。sticky 保证用户从边缘划出
         * 系统栏后几秒自动收回，不会一次误触就退出全屏。
         */
        @JavascriptInterface
        public void setImmersive(final boolean on) {
            main.post(() -> applyImmersive(on));
        }

        @JavascriptInterface
        public boolean isImmersive() {
            return immersive;
        }

        /** Web 端挂载完成后调用：收起原生启动过渡页 */
        @JavascriptInterface
        public void hideBoot() {
            main.post(MainActivity.this::hideBoot);
        }

        /** 让 Web 端知道是否运行在原生壳里，从而决定要不要调全屏桥 */
        @JavascriptInterface
        public boolean isNativeShell() {
            return true;
        }
    }

    private void applyImmersive(boolean on) {
        if (immersive == on) {
            return;
        }
        immersive = on;
        Window window = getWindow();
        View decor = window.getDecorView();

        if (on) {
            /* 记住进入前的状态，退出时原样恢复，避免把普通页面也留在全屏 */
            savedFlags = decor.getSystemUiVisibility();
            decor.setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_FULLSCREEN);
            window.addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
            window.setStatusBarColor(Color.TRANSPARENT);
            window.setNavigationBarColor(Color.TRANSPARENT);
            /* 极暗界面配白色系统图标 */
            web.setBackgroundColor(Color.BLACK);
        } else {
            decor.setSystemUiVisibility(savedFlags);
            window.clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
            web.setBackgroundColor(Color.WHITE);
            /* 恢复成页面最后一次同步的颜色 */
            if (lastBarColor != null) {
                applyBarColors(lastBarColor, lastBarDark);
            }
        }
    }

    private void applyBarColors(int color, boolean dark) {
        lastBarColor = color;
        lastBarDark = dark;
        /* 沉浸式全屏期间系统栏是透明的，别在这里把它改回来 */
        if (immersive) {
            return;
        }
        Window window = getWindow();
        window.setStatusBarColor(color);
        window.setNavigationBarColor(color);

        View decor = window.getDecorView();
        int flags = decor.getSystemUiVisibility();
        if (dark) {
            flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        } else {
            flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (dark) {
                flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            } else {
                flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            }
        }
        decor.setSystemUiVisibility(flags);
    }

    private static int parseCssColor(String raw, int fallback) {
        if (raw == null) {
            return fallback;
        }
        String value = raw.trim();
        try {
            if (value.startsWith("#")) {
                String hex = value.substring(1);
                if (hex.length() == 3) {
                    StringBuilder sb = new StringBuilder("#");
                    for (int i = 0; i < 3; i++) {
                        sb.append(hex.charAt(i)).append(hex.charAt(i));
                    }
                    hex = sb.substring(1);
                }
                if (hex.length() >= 6) {
                    return Color.parseColor("#" + hex.substring(0, 6));
                }
                return fallback;
            }
            if (value.startsWith("rgb")) {
                int open = value.indexOf('(');
                int close = value.indexOf(')');
                if (open < 0 || close < open) {
                    return fallback;
                }
                String[] parts = value.substring(open + 1, close).split(",");
                if (parts.length < 3) {
                    return fallback;
                }
                int red = clampChannel(parts[0]);
                int green = clampChannel(parts[1]);
                int blue = clampChannel(parts[2]);
                return Color.rgb(red, green, blue);
            }
        } catch (Exception ignored) {
        }
        return fallback;
    }

    private static int clampChannel(String raw) {
        double value = Double.parseDouble(raw.trim().replace("%", ""));
        if (raw.contains("%")) {
            value = value * 255 / 100;
        }
        return (int) Math.max(0, Math.min(255, Math.round(value)));
    }

    /** 注入一段脚本：把页面主题色持续同步给原生状态栏。 */
    private void injectStatusBarSync(WebView view) {
        String script = "(function(){"
                + "if(window.__fdChromeInstalled)return;window.__fdChromeInstalled=1;"
                + "function solid(el){if(!el)return null;var c=getComputedStyle(el).backgroundColor;"
                + "if(!c)return null;if(c==='transparent')return null;"
                + "var m=c.match(/rgba?\\(([^)]+)\\)/);if(m){var p=m[1].split(',');"
                + "if(p.length>3&&parseFloat(p[3])===0)return null;}return c;}"
                + "function pick(){try{var c=solid(document.body)||solid(document.documentElement)||'#ffffff';"
                + "var dark=document.documentElement.getAttribute('data-theme')==='dark';"
                + "FileDeskBridge.setStatusBar(c,dark);}catch(e){}}"
                + "pick();"
                + "try{new MutationObserver(pick).observe(document.documentElement,"
                + "{attributes:true,attributeFilter:['data-theme','class','style']});}catch(e){}"
                + "try{if(document.body)new MutationObserver(pick).observe(document.body,"
                + "{attributes:true,attributeFilter:['class','style']});}catch(e){}"
                + "try{matchMedia('(prefers-color-scheme: dark)').addEventListener('change',"
                + "function(){setTimeout(pick,80);});}catch(e){}"
                + "})();";
        view.evaluateJavascript(script, null);
    }

    // ---------------------------------------------------------------- 返回键

    @Override
    public void onBackPressed() {
        if (!pageReady) {
            super.onBackPressed();
            return;
        }
        /*
         * 层级全部交给页面判断：浮层（动作面板 / 搜索 / 多选）→ 上一级目录。
         * 页面返回 "1" 表示已消化，返回 "exit" 表示已经到根目录，可以提示退出。
         */
        web.evaluateJavascript(
                "(function(){try{var r=window.__fdBack&&window.__fdBack();"
                        + "return (r===undefined||r===null)?'0':String(r);}catch(e){return '0';}})()",
                value -> {
                    String flag = value == null ? "" : value.replace("\"", "").trim();
                    if ("1".equals(flag)) {
                        return;
                    }
                    if ("exit".equals(flag)) {
                        promptExit();
                        return;
                    }
                    if (web.canGoBack()) {
                        web.goBack();
                        return;
                    }
                    promptExit();
                });
    }

    /** 已经在根目录：两秒内连按两次才真的退出，避免误触 */
    private void promptExit() {
        long now = System.currentTimeMillis();
        if (now - lastBackAt < 2000) {
            finish();
            return;
        }
        lastBackAt = now;
        toast("已到根目录，再按一次退出");
    }

    // ---------------------------------------------------------------- 服务器地址

    private String getServerUrl() {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String saved = prefs.getString(KEY_SERVER, null);
        if (saved == null || saved.trim().isEmpty()) {
            return DEFAULT_SERVER;
        }
        return saved;
    }

    private boolean isSameServer(Uri uri) {
        Uri base = Uri.parse(getServerUrl());
        String target = uri.getHost();
        String home = base.getHost();
        if (target == null || home == null) {
            return false;
        }
        /* 必须同协议、同主机、同端口：只比 host+port 会让 http://同域名 也留在
         * WebView 里加载，而 addJavascriptInterface 的桥会对该明文页面暴露 */
        String targetScheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        String homeScheme = base.getScheme() == null ? "" : base.getScheme().toLowerCase(Locale.ROOT);
        if (!targetScheme.equals(homeScheme)) {
            return false;
        }
        return target.equalsIgnoreCase(home) && effectivePort(uri) == effectivePort(base);
    }

    private static int effectivePort(Uri uri) {
        int port = uri.getPort();
        if (port > 0) {
            return port;
        }
        return "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
    }

    private static String normalizeUrl(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) {
            return null;
        }
        if (!value.contains("://")) {
            value = "https://" + value;
        }
        Uri uri = Uri.parse(value);
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null || host.isEmpty()) {
            return null;
        }
        scheme = scheme.toLowerCase(Locale.ROOT);
        if (!"http".equals(scheme) && !"https".equals(scheme)) {
            return null;
        }
        /* 明文只允许局域网/本机地址（NAS 在家庭内网），公网 HTTP 直接拒绝：
         * 会话 Cookie 和文件内容不应该裸奔在公网上 */
        if ("http".equals(scheme) && !isPrivateHost(host)) {
            return null;
        }
        String rebuilt = scheme + "://" + host
                + (uri.getPort() > 0 ? ":" + uri.getPort() : "")
                + (uri.getPath() == null ? "" : uri.getPath());
        if (!rebuilt.endsWith("/")) {
            rebuilt = rebuilt + "/";
        }
        return rebuilt;
    }

    /** 主机是否是私网/本机：10/8、172.16/12、192.168/16、127/8、169.254/16、::1，以及 .local/单标签主机名。 */
    private static boolean isPrivateHost(String host) {
        String h = host == null ? "" : host.trim().toLowerCase(Locale.ROOT);
        if (h.isEmpty()) {
            return false;
        }
        if ("localhost".equals(h) || "::1".equals(h) || h.endsWith(".local") || h.endsWith(".lan")) {
            return true;
        }
        if (!h.matches("^\\d+\\.\\d+\\.\\d+\\.\\d+$")) {
            /* 单标签主机名（如 nas）通常解析到内网，但没有点号的域名也允许；
             * 带点的公网域名一律要求 HTTPS */
            return !h.contains(".");
        }
        String[] parts = h.split("\\.");
        try {
            int a = Integer.parseInt(parts[0]);
            int b = Integer.parseInt(parts[1]);
            if (a == 10 || a == 127) return true;
            if (a == 192 && b == 168) return true;
            if (a == 172 && b >= 16 && b <= 31) return true;
            if (a == 169 && b == 254) return true;
            return false;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    private void showServerDialog() {
        final EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        input.setSingleLine(true);
        input.setText(getServerUrl());
        input.setSelection(input.getText().length());

        int pad = (int) TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, 20, getResources().getDisplayMetrics());
        FrameLayout holder = new FrameLayout(this);
        holder.setPadding(pad, pad / 2, pad, 0);
        holder.addView(input, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        new AlertDialog.Builder(this)
                .setTitle("服务器地址")
                .setMessage("填 NAS 上 FileDesk 服务的访问地址，例如 https://nas.example.com:8092/")
                .setView(holder)
                .setPositiveButton("保存", (dialog, which) -> {
                    String url = normalizeUrl(input.getText().toString());
                    if (url == null) {
                        toast("地址无效，需要形如 https://host:port/");
                        return;
                    }
                    getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_SERVER, url).apply();
                    CookieManager.getInstance().removeAllCookies(null);
                    CookieManager.getInstance().flush();
                    web.clearCache(false);
                    offline.setVisibility(View.GONE);
                    load(url);
                    if (url.startsWith("http://")) {
                        toast("当前使用明文 HTTP，建议改用 HTTPS");
                    }
                })
                .setNegativeButton("取消", null)
                .setNeutralButton("恢复默认", (dialog, which) -> {
                    getSharedPreferences(PREFS, MODE_PRIVATE).edit().remove(KEY_SERVER).apply();
                    offline.setVisibility(View.GONE);
                    load(DEFAULT_SERVER);
                })
                .show();
    }

    // ---------------------------------------------------------------- 生命周期

    private void load(String url) {
        offline.setVisibility(View.GONE);
        showBoot();
        progress.setVisibility(View.VISIBLE);
        web.loadUrl(url);
    }

    private void showOffline(String reason) {
        offlineMessage.setText(reason + "\n\n请检查 NAS 是否在线，或确认服务器地址是否正确。");
        offline.setVisibility(View.VISIBLE);
    }

    private void openExternally(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception e) {
            toast("没有可打开该链接的应用");
        }
    }

    private void toast(String text) {
        Toast.makeText(this, text, Toast.LENGTH_SHORT).show();
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
        web.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
    }

    @Override
    protected void onDestroy() {
        downloadCancelled = true;
        if (downloadDialog != null) {
            try {
                downloadDialog.dismiss();
            } catch (Exception ignored) {
            }
            downloadDialog = null;
        }
        if (web != null) {
            web.setWebChromeClient(null);
            web.destroy();
        }
        super.onDestroy();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        }
    }
}
