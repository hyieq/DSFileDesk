package org.hyieq.fnfiledesk;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.Locale;

/**
 * 极简文件共享 Provider。
 *
 * <p>用途只有两个：把 app 私有目录里的文件交给系统安装器（应用内更新），
 * 以及把拍照输出位置交给相机 App。刻意不引入 AndroidX 的 FileProvider，
 * 整个壳工程因此零第三方依赖。
 *
 * <p>只映射两处根目录：{@code ext}（getExternalFilesDir）与 {@code cache}（getCacheDir），
 * 并对解析结果做 canonical 前缀校验，防止 {@code ../} 越界。
 */
public final class FileDeskProvider extends ContentProvider {

    public static final String AUTHORITY = "org.hyieq.fnfiledesk.files";

    private static final String SEG_EXT = "ext";
    private static final String SEG_CACHE = "cache";

    /** 把私有目录下的文件转成 content:// 句柄，供其他 app 临时读取。 */
    public static Uri uriForFile(Context context, File file) {
        String path = file.getAbsolutePath();
        File ext = context.getExternalFilesDir(null);
        File cache = context.getCacheDir();

        if (ext != null && path.startsWith(ext.getAbsolutePath() + File.separator)) {
            return build(SEG_EXT, path.substring(ext.getAbsolutePath().length() + 1));
        }
        if (cache != null && path.startsWith(cache.getAbsolutePath() + File.separator)) {
            return build(SEG_CACHE, path.substring(cache.getAbsolutePath().length() + 1));
        }
        throw new IllegalArgumentException("不在可共享目录内：" + path);
    }

    private static Uri build(String seg, String rel) {
        return Uri.parse("content://" + AUTHORITY + "/" + seg + "/" + rel.replace(File.separatorChar, '/'));
    }

    private File resolve(Uri uri) throws FileNotFoundException {
        java.util.List<String> parts = uri.getPathSegments();
        if (parts.size() < 2) {
            throw new FileNotFoundException("路径无效：" + uri);
        }
        String seg = parts.get(0);
        StringBuilder rel = new StringBuilder();
        for (int i = 1; i < parts.size(); i++) {
            if (i > 1) {
                rel.append('/');
            }
            rel.append(parts.get(i));
        }

        File base;
        if (SEG_EXT.equals(seg)) {
            base = getContext().getExternalFilesDir(null);
        } else if (SEG_CACHE.equals(seg)) {
            base = getContext().getCacheDir();
        } else {
            throw new FileNotFoundException("未知的根：" + seg);
        }
        if (base == null) {
            throw new FileNotFoundException("目录不可用");
        }

        File target = new File(base, rel.toString());
        try {
            String basePath = base.getCanonicalPath();
            String targetPath = target.getCanonicalPath();
            if (!targetPath.startsWith(basePath + File.separator)) {
                throw new FileNotFoundException("越界访问：" + uri);
            }
        } catch (IOException e) {
            throw new FileNotFoundException("路径解析失败：" + uri);
        }
        return target;
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public String getType(Uri uri) {
        try {
            return guessMime(resolve(uri).getName());
        } catch (FileNotFoundException e) {
            return null;
        }
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File file = resolve(uri);
        int flags;
        if ("r".equals(mode)) {
            flags = ParcelFileDescriptor.MODE_READ_ONLY;
        } else if ("w".equals(mode) || "wt".equals(mode)) {
            flags = ParcelFileDescriptor.MODE_WRITE_ONLY
                    | ParcelFileDescriptor.MODE_CREATE
                    | ParcelFileDescriptor.MODE_TRUNCATE;
        } else if ("wa".equals(mode)) {
            flags = ParcelFileDescriptor.MODE_WRITE_ONLY
                    | ParcelFileDescriptor.MODE_CREATE
                    | ParcelFileDescriptor.MODE_APPEND;
        } else if ("rw".equals(mode)) {
            flags = ParcelFileDescriptor.MODE_READ_WRITE | ParcelFileDescriptor.MODE_CREATE;
        } else if ("rwt".equals(mode)) {
            flags = ParcelFileDescriptor.MODE_READ_WRITE
                    | ParcelFileDescriptor.MODE_CREATE
                    | ParcelFileDescriptor.MODE_TRUNCATE;
        } else {
            throw new IllegalArgumentException("不支持的打开模式：" + mode);
        }

        File parent = file.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new FileNotFoundException("无法创建目录：" + parent);
        }
        return ParcelFileDescriptor.open(file, flags);
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection,
                        String[] selectionArgs, String sortOrder) {
        File file;
        try {
            file = resolve(uri);
        } catch (FileNotFoundException e) {
            return null;
        }
        String[] cols = projection != null && projection.length > 0
                ? projection
                : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor cursor = new MatrixCursor(cols, 1);
        MatrixCursor.RowBuilder row = cursor.newRow();
        for (String col : cols) {
            if (OpenableColumns.DISPLAY_NAME.equals(col)) {
                row.add(file.getName());
            } else if (OpenableColumns.SIZE.equals(col)) {
                row.add(file.length());
            } else {
                row.add(null);
            }
        }
        return cursor;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        /* 相机 App 偶尔会先 insert 再写，给一个占位文件即可 */
        try {
            File file = resolve(uri);
            File parent = file.getParentFile();
            if (parent != null) {
                //noinspection ResultOfMethodCallIgnored
                parent.mkdirs();
            }
            if (!file.exists() && !file.createNewFile()) {
                return null;
            }
            return uri;
        } catch (IOException e) {
            return null;
        }
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        try {
            File file = resolve(uri);
            return file.delete() ? 1 : 0;
        } catch (FileNotFoundException e) {
            return 0;
        }
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }

    private static String guessMime(String name) {
        String lower = name.toLowerCase(Locale.ROOT);
        int dot = lower.lastIndexOf('.');
        String ext = dot >= 0 ? lower.substring(dot + 1) : "";
        switch (ext) {
            case "apk":
                return "application/vnd.android.package-archive";
            case "jpg":
            case "jpeg":
                return "image/jpeg";
            case "png":
                return "image/png";
            case "webp":
                return "image/webp";
            case "gif":
                return "image/gif";
            case "mp4":
                return "video/mp4";
            case "txt":
                return "text/plain";
            case "pdf":
                return "application/pdf";
            default:
                return "application/octet-stream";
        }
    }
}
