package org.hyieq.fnfiledesk;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.ProgressDialog;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;

/**
 * 应用内检查更新。
 *
 * <p>版本清单放在阿里云 OSS（与 apk 同目录）：
 * {@code https://cactusbox-games.oss-cn-hangzhou.aliyuncs.com/demo/FnFileDesk/version.json}。
 * 清单形如：
 * <pre>
 * {
 *   "versionCode": 2,
 *   "versionName": "1.1.0",
 *   "apk": "FnFileDesk-1.1.0.apk",
 *   "size": 1234567,
 *   "sha256": "…",
 *   "notes": "更新内容…",
 *   "pubDate": "2026-12-20"
 * }
 * </pre>
 *
 * <p>只在 {@code versionCode} 大于当前安装包时才提示，避免"版本号写法不一致"误报。
 */
public final class UpdateChecker {

    /** 版本清单地址；apk 与 sha256 都相对这个目录解析。 */
    public static final String INDEX_URL =
            "https://cactusbox-games.oss-cn-hangzhou.aliyuncs.com/demo/FnFileDesk/version.json";

    private static final String UA = "FileDeskApp/" + AppInfo.VERSION_NAME + " (Android)";
    private static final int TIMEOUT_MS = 10000;

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static boolean checking = false;
    private static boolean downloading = false;

    private UpdateChecker() {
    }

    /** @param manual 用户主动点击的检查：失败和"已是最新"都要给出提示 */
    public static void check(final Activity activity, final boolean manual) {
        if (checking) {
            if (manual) {
                toast(activity, "正在检查更新…");
            }
            return;
        }
        checking = true;
        new Thread(new Runnable() {
            @Override
            public void run() {
                JSONObject info = null;
                String error = null;
                try {
                    info = fetchJson(INDEX_URL);
                } catch (Exception e) {
                    error = describe(e);
                }
                final JSONObject result = info;
                final String message = error;
                MAIN.post(new Runnable() {
                    @Override
                    public void run() {
                        checking = false;
                        if (activity.isFinishing()) {
                            return;
                        }
                        onCheckResult(activity, manual, result, message);
                    }
                });
            }
        }, "fd-update-check").start();
    }

    private static void onCheckResult(Activity activity, boolean manual, JSONObject info, String error) {
        if (error != null || info == null) {
            if (manual) {
                toast(activity, "检查更新失败：" + (error == null ? "无响应" : error));
            }
            return;
        }

        int remoteCode = info.optInt("versionCode", 0);
        final String remoteName = info.optString("versionName", "").trim();
        int currentCode = AppInfo.versionCode(activity);
        if (remoteCode <= currentCode) {
            if (manual) {
                toast(activity, "已是最新版本 " + AppInfo.VERSION_NAME);
            }
            return;
        }

        String apkName = info.optString("apk", "").trim();
        String apkUrl = info.optString("url", "").trim();
        if (apkUrl.isEmpty() && !apkName.isEmpty()) {
            apkUrl = baseDirOf(INDEX_URL) + apkName;
        }
        if (apkUrl.isEmpty()) {
            if (manual) {
                toast(activity, "版本清单缺少 apk 地址");
            }
            return;
        }

        if (!apkUrl.toLowerCase(Locale.ROOT).startsWith("https://")) {
            if (manual) {
                toast(activity, "版本清单的安装包地址必须是 HTTPS");
            }
            return;
        }
        final String downloadUrl = apkUrl;
        final String sha256 = info.optString("sha256", "").trim();
        if (sha256.length() != 64) {
            if (manual) {
                toast(activity, "版本清单缺少有效的 sha256，已拒绝更新");
            }
            return;
        }
        final long size = info.optLong("size", 0);
        final String notes = info.optString("notes", "").trim();
        final String pubDate = info.optString("pubDate", "").trim();

        StringBuilder body = new StringBuilder();
        if (!notes.isEmpty()) {
            body.append(notes).append("\n\n");
        }
        body.append("当前版本：").append(AppInfo.VERSION_NAME).append("（").append(currentCode).append("）\n");
        body.append("最新版本：").append(remoteName.isEmpty() ? String.valueOf(remoteCode) : remoteName)
                .append("（").append(remoteCode).append("）");
        if (size > 0) {
            body.append("\n安装包大小：").append(humanSize(size));
        }
        if (!pubDate.isEmpty()) {
            body.append("\n发布时间：").append(pubDate);
        }

        new AlertDialog.Builder(activity)
                .setTitle("发现新版本 " + (remoteName.isEmpty() ? remoteCode : remoteName))
                .setMessage(body.toString())
                .setPositiveButton("下载并安装", (dialog, which) ->
                        startDownload(activity, downloadUrl, remoteName, remoteCode, sha256))
                .setNegativeButton("以后再说", null)
                .show();
    }

    private static void startDownload(final Activity activity, final String url, final String versionName,
                                      final int versionCode, final String sha256) {
        if (downloading) {
            toast(activity, "正在下载更新包…");
            return;
        }
        downloading = true;

        final ProgressDialog dialog = new ProgressDialog(activity);
        dialog.setProgressStyle(ProgressDialog.STYLE_HORIZONTAL);
        dialog.setTitle("下载更新 " + (versionName.isEmpty() ? String.valueOf(versionCode) : versionName));
        dialog.setMessage("正在下载安装包…");
        dialog.setMax(100);
        dialog.setProgress(0);
        dialog.setCancelable(false);
        dialog.show();

        new Thread(new Runnable() {
            @Override
            public void run() {
                final File dir = new File(activity.getExternalFilesDir(null), "update");
                File apk = new File(dir, "FnFileDesk-" + (versionName.isEmpty() ? versionCode : versionName) + ".apk");
                String error = null;
                try {
                    clearDir(dir);
                    if (!dir.exists() && !dir.mkdirs()) {
                        throw new IllegalStateException("无法创建下载目录");
                    }
                    download(url, apk, sha256, new Progress() {
                        @Override
                        public void onPercent(final int percent) {
                            MAIN.post(new Runnable() {
                                @Override
                                public void run() {
                                    dialog.setProgress(percent);
                                }
                            });
                        }
                    });
                } catch (Exception e) {
                    error = describe(e);
                    //noinspection ResultOfMethodCallIgnored
                    apk.delete();
                }

                final String failure = error;
                final File target = apk;
                MAIN.post(new Runnable() {
                    @Override
                    public void run() {
                        downloading = false;
                        dialog.dismiss();
                        if (activity.isFinishing()) {
                            return;
                        }
                        if (failure != null) {
                            toast(activity, "更新包下载失败：" + failure);
                            return;
                        }
                        install(activity, target);
                    }
                });
            }
        }, "fd-update-download").start();
    }

    private interface Progress {
        void onPercent(int percent);
    }

    private static void download(String url, File target, String sha256, Progress progress) throws Exception {
        if (sha256 == null || sha256.length() != 64) {
            throw new IllegalStateException("版本清单缺少有效的 sha256，已拒绝下载");
        }
        HttpURLConnection conn = open(url);
        try {
            int code = conn.getResponseCode();
            if (code != 200) {
                throw new IllegalStateException("HTTP " + code);
            }
            /* 重定向后也必须仍是 HTTPS，防止被降级到明文 */
            if (!"https".equalsIgnoreCase(conn.getURL().getProtocol())) {
                throw new IllegalStateException("更新下载被重定向到非 HTTPS 地址");
            }
            long total = conn.getContentLengthLong();

            MessageDigest digest = MessageDigest.getInstance("SHA-256");

            InputStream in = conn.getInputStream();
            FileOutputStream out = new FileOutputStream(target);
            try {
                byte[] buffer = new byte[64 * 1024];
                long done = 0;
                int read;
                int lastPercent = -1;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                    if (digest != null) {
                        digest.update(buffer, 0, read);
                    }
                    done += read;
                    if (total > 0) {
                        int percent = (int) (done * 100 / total);
                        if (percent != lastPercent) {
                            lastPercent = percent;
                            progress.onPercent(percent);
                        }
                    }
                }
                out.flush();
                out.getFD().sync();
            } finally {
                try {
                    out.close();
                } catch (Exception ignored) {
                }
                try {
                    in.close();
                } catch (Exception ignored) {
                }
            }

            if (digest != null) {
                String actual = hex(digest.digest());
                if (!actual.equalsIgnoreCase(sha256)) {
                    throw new IllegalStateException("安装包校验失败（sha256 不匹配）");
                }
            }
            if (target.length() <= 0) {
                throw new IllegalStateException("安装包为空");
            }
        } finally {
            conn.disconnect();
        }
    }

    /** 拉起系统安装器。8.0+ 需要用户先允许本应用安装未知应用。 */
    public static void install(Activity activity, File apk) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !activity.getPackageManager().canRequestPackageInstalls()) {
            new AlertDialog.Builder(activity)
                    .setTitle("需要安装权限")
                    .setMessage("请在设置中允许 FileDesk 安装应用，然后重新点击更新。")
                    .setPositiveButton("去设置", (dialog, which) -> {
                        try {
                            Intent intent = new Intent(
                                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                    Uri.parse("package:" + activity.getPackageName()));
                            activity.startActivity(intent);
                        } catch (Exception e) {
                            toast(activity, "无法打开设置：" + e.getMessage());
                        }
                    })
                    .setNegativeButton("取消", null)
                    .show();
            return;
        }
        try {
            Uri uri = FileDeskProvider.uriForFile(activity, apk);
            Intent intent = new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(intent);
        } catch (Exception e) {
            toast(activity, "无法启动安装器：" + e.getMessage());
        }
    }

    /** 启动时清掉上次残留的安装包，避免占空间。 */
    public static void cleanOld(Context context) {
        File dir = new File(context.getExternalFilesDir(null), "update");
        clearDir(dir);
    }

    private static void clearDir(File dir) {
        File[] files = dir.listFiles();
        if (files == null) {
            return;
        }
        for (File file : files) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }

    private static JSONObject fetchJson(String url) throws Exception {
        HttpURLConnection conn = open(url);
        try {
            int code = conn.getResponseCode();
            if (code != 200) {
                throw new IllegalStateException("HTTP " + code);
            }
            InputStream in = conn.getInputStream();
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            try {
                byte[] chunk = new byte[8192];
                int read;
                while ((read = in.read(chunk)) != -1) {
                    buffer.write(chunk, 0, read);
                }
            } finally {
                try {
                    in.close();
                } catch (Exception ignored) {
                }
            }
            return new JSONObject(new String(buffer.toByteArray(), "UTF-8"));
        } finally {
            conn.disconnect();
        }
    }

    private static HttpURLConnection open(String url) throws Exception {
        URL parsed = new URL(url);
        if (!"https".equalsIgnoreCase(parsed.getProtocol())) {
            throw new IllegalStateException("更新地址必须是 HTTPS");
        }
        HttpURLConnection conn = (HttpURLConnection) parsed.openConnection();
        conn.setConnectTimeout(TIMEOUT_MS);
        conn.setReadTimeout(TIMEOUT_MS);
        conn.setRequestMethod("GET");
        conn.setUseCaches(false);
        conn.setInstanceFollowRedirects(true);
        conn.setRequestProperty("User-Agent", UA);
        conn.setRequestProperty("Cache-Control", "no-cache");
        conn.setRequestProperty("Accept", "application/json, application/vnd.android.package-archive, */*");
        return conn;
    }

    private static String baseDirOf(String url) {
        int slash = url.lastIndexOf('/');
        return slash > 0 ? url.substring(0, slash + 1) : url;
    }

    private static String describe(Exception e) {
        String message = e.getMessage();
        if (message == null || message.trim().isEmpty()) {
            message = e.getClass().getSimpleName();
        }
        return message;
    }

    private static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.ROOT, "%02x", b));
        }
        return sb.toString();
    }

    private static String humanSize(long bytes) {
        if (bytes >= 1024L * 1024L) {
            return String.format(Locale.ROOT, "%.1f MB", bytes / 1024.0 / 1024.0);
        }
        if (bytes >= 1024L) {
            return String.format(Locale.ROOT, "%.0f KB", bytes / 1024.0);
        }
        return bytes + " B";
    }

    private static void toast(Context context, String text) {
        Toast.makeText(context.getApplicationContext(), text, Toast.LENGTH_SHORT).show();
    }
}
