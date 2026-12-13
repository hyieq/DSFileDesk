package org.hyieq.fnfiledesk;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;

/** 运行时读取自身版本信息，避免把版本号硬编码在 Java 里（构建时由 version.json 注入清单）。 */
public final class AppInfo {

    /** 与构建脚本注入的 versionName 保持一致；仅用于 UA 拼接等"进程启动即可用"的场景。 */
    public static final String VERSION_NAME = "1.1.0";

    private AppInfo() {
    }

    public static int versionCode(Context context) {
        PackageInfo info = packageInfo(context);
        return info == null ? 0 : info.versionCode;
    }

    public static String versionName(Context context) {
        PackageInfo info = packageInfo(context);
        return info == null || info.versionName == null ? VERSION_NAME : info.versionName;
    }

    private static PackageInfo packageInfo(Context context) {
        try {
            return context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
        } catch (PackageManager.NameNotFoundException e) {
            return null;
        }
    }
}
