package org.hyieq.fnfiledesk;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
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
    private static final String DEFAULT_SERVER = "https://lanqiao.hyieq.org:8092/";

    private static final int REQ_FILE = 1001;
    private static final int REQ_STORAGE = 1002;

    private static final String BRIDGE_NAME = "FileDeskBridge";

    private WebView web;
    private ProgressBar progress;
    private LinearLayout offline;
    private TextView offlineMessage;

    private ValueCallback<Uri[]> fileCallback;
    private Uri cameraUri;

    private long lastBackAt = 0;
    private boolean pageReady = false;
    private boolean updateChecked = false;
    private String[] pendingDownload;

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
                downloadUrl(url, guessFileName(url, contentDisposition, mimeType)));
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
    private void downloadUrl(String url, String name) {
        if (url == null || url.isEmpty()) {
            return;
        }
        /* Android 9 及以下，写公共下载目录要运行时权限 */
        if (!ensureStoragePermission(url, name)) {
            return;
        }
        try {
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null && !cookie.isEmpty()) {
                request.addRequestHeader("Cookie", cookie);
            }
            request.addRequestHeader("User-Agent", web.getSettings().getUserAgentString());
            request.setTitle(name);
            request.setDescription("来自 FileDesk");
            request.setNotificationVisibility(
                    DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, sanitize(name));
            request.setAllowedOverMetered(true);
            request.setAllowedOverRoaming(true);

            DownloadManager manager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (manager == null) {
                toast("系统下载服务不可用");
                return;
            }
            manager.enqueue(request);
            toast("已开始下载：" + name);
        } catch (Exception e) {
            toast("下载失败：" + e.getMessage());
        }
    }

    /** @return true 表示权限已就绪、可以继续；false 表示已发起授权（或已提示失败） */
    private boolean ensureStoragePermission(String url, String name) {
        if (Build.VERSION.SDK_INT > Build.VERSION_CODES.P) {
            return true;
        }
        if (checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                == PackageManager.PERMISSION_GRANTED) {
            return true;
        }
        pendingDownload = new String[]{url, name};
        requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, REQ_STORAGE);
        return false;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_STORAGE) {
            return;
        }
        String[] pending = pendingDownload;
        pendingDownload = null;
        if (pending == null) {
            return;
        }
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            downloadUrl(pending[0], pending[1]);
        } else {
            toast("没有存储权限，无法保存到「下载」目录");
        }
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
                    downloadUrl(url, sanitize(name == null || name.isEmpty() ? "download.zip" : name));
                } catch (Exception e) {
                    toast("下载失败：" + e.getMessage());
                }
            });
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
        String rebuilt = scheme + "://" + host
                + (uri.getPort() > 0 ? ":" + uri.getPort() : "")
                + (uri.getPath() == null ? "" : uri.getPath());
        if (!rebuilt.endsWith("/")) {
            rebuilt = rebuilt + "/";
        }
        return rebuilt;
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
