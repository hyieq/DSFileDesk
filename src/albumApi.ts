/** 相册接口：时间轴分页、缩略图/预览直链、扫描与预生成控制。 */

export type AlbumItem = {
  path: string;
  name: string;
  takenAt: number;
  source: "exif" | "name" | "mtime" | string;
  kind: "image" | "video";
  width: number;
  height: number;
  duration: number;
  size?: number;
};

export type AlbumGroup = { date: string; items: AlbumItem[] };

export type AlbumTimeline = {
  groups: AlbumGroup[];
  nextBefore: string;
  nextAfter: string;
  total: number;
};

export type AlbumMonth = { month: string; count: number };

export type AlbumDirEntry = {
  path: string;
  name: string;
  entries: number;
  media: number;
};

export type AlbumBrowse = {
  path: string;
  parent: string;
  dirs: AlbumDirEntry[];
  media: number;
  /** 服务端挂载根，用来提示"路径从这里算起" */
  mount: string;
};

export type AlbumStatus = {
  enabled: boolean;
  roots: string[];
  includeVideo: boolean;
  thumbWidth: number;
  previewWidth: number;
  indexed: number;
  images: number;
  videos: number;
  range: { from: number; to: number };
  scan: {
    running: boolean;
    startedAt: number;
    finishedAt: number;
    scanned: number;
    added: number;
    removed: number;
    current: string;
    error: string;
    /** 这次没走到的目录（卷没挂上/权限不足），里面的索引已保留 */
    skipped: string[];
  };
  generate: {
    running: boolean;
    paused: boolean;
    /** 旧后端没有此字段，表示按缩略图/预览两个缓存任务计数。 */
    unit?: "media";
    startedAt: number;
    finishedAt: number;
    /** 以下计数均按媒体文件计；每项包含缩略图与 2K 预览两档缓存。 */
    total: number;
    done: number;
    cached: number;
    failed: number;
    current: string;
    stopped: string;
  };
  cache: {
    bytes: number;
    maxBytes: number;
    thumbBytes: number;
    previewBytes: number;
  };
  unsupported: {
    count: number;
    samples: { path: string; reason: string }[];
  };
  tools: { exifr: boolean };
};

export type AlbumConfig = {
  enabled: boolean;
  roots: string[];
  includeVideo: boolean;
  thumbWidth: number;
  previewWidth: number;
  maxBytes: number;
  autoScanHours: number;
};

async function call<T>(pathname: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(pathname, {
    credentials: "same-origin",
    ...init,
  });
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json")
    ? await response.json()
    : null;
  if (!response.ok || payload?.ok === false)
    throw new Error(payload?.error || `请求失败（${response.status}）`);
  return (payload?.result ?? null) as T;
}

function post<T>(pathname: string, body: unknown) {
  return call<T>(pathname, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
}

export function albumStatus() {
  return call<AlbumStatus>("/api/album/status");
}

export function albumTimeline(
  options: {
    before?: string;
    after?: string;
    at?: string;
    limit?: number;
  } = {},
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({ limit: String(options.limit ?? 300) });
  if (options.before) query.set("before", options.before);
  if (options.after) query.set("after", options.after);
  if (options.at) query.set("at", options.at);
  return call<AlbumTimeline>(`/api/album/timeline?${query}`, { signal });
}

export function albumMonths() {
  return call<AlbumMonth[]>("/api/album/months");
}

/** 目录选择器：path 是服务端视角的路径（不带挂载前缀） */
export function albumBrowse(path = "/") {
  return call<AlbumBrowse>(
    `/api/album/browse?path=${encodeURIComponent(path)}`,
  );
}

export function albumConfig() {
  return call<AlbumConfig>("/api/album/config");
}

export function albumSaveConfig(patch: Partial<AlbumConfig>) {
  return post<AlbumConfig>("/api/album/config", patch);
}

export function albumScan() {
  return post<AlbumStatus["scan"]>("/api/album/scan", {});
}

export function albumGenerate() {
  return post<AlbumStatus["generate"]>("/api/album/generate", {});
}

export function albumPause(paused: boolean) {
  return post<AlbumStatus["generate"]>("/api/album/pause", { paused });
}

export function albumClearCache() {
  return post<AlbumStatus>("/api/album/cache/clear", {});
}

/** 缩略图与 2K 预览的直链；服务端按 w 决定给哪一档。 */
export function albumPhotoUrl(path: string, width: number) {
  return `/api/album/photo?path=${encodeURIComponent(path)}&w=${width}`;
}
