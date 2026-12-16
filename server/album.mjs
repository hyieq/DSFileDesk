/**
 * 相册：跨目录索引 + 拍摄时间 + 后台预生成。
 *
 * 三个独立的慢活，各自可重复触发、互不阻塞：
 *   1. 扫描   递归遍历管理员配置的目录，读 EXIF 拍摄时间，维护内存索引
 *   2. 索引   单文件 JSON（3 万条约 5MB），启动时整读，扫描后整体原子替换
 *   3. 预生成 缩略图与 2K 预览写进 data/album/{thumb,preview}，
 *              不走 thumbs.mjs 的 512MB LRU —— 相册缓存要长期留着
 *
 * 时间轴的排序键是「拍摄时间」，取值优先级：
 *   EXIF DateTimeOriginal → CreateDate → 视频 creation time → 文件名里的日期 → mtime
 * 每条记录都带 src 字段说明时间是哪来的，界面上可以据此提示。
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { render, lookup } from "./thumbs.mjs";

let exifr = null;
try {
  exifr = (await import("exifr")).default;
} catch {
  exifr = null;
}

const IMAGE_EXT = new Set(
  "jpg jpeg jpe png gif webp avif heic heif tif tiff bmp arw cr2 cr3 nef dng raf orf rw2".split(
    " ",
  ),
);
const VIDEO_EXT = new Set(
  "mp4 mkv mov avi webm m4v wmv flv mpg mpeg mts m2ts ts 3gp ogv hevc".split(
    " ",
  ),
);

const DEFAULT_CONFIG = {
  enabled: false,
  roots: [],
  includeVideo: true,
  thumbWidth: 400,
  previewWidth: 2048,
  maxBytes: 30 * 1024 * 1024 * 1024,
  /** 自动增量扫描的间隔（小时），0 表示只手动扫描。默认每天一次 */
  autoScanHours: 24,
};

const MIN_THUMB = 64;
const MAX_THUMB = 1280;
const MIN_PREVIEW = 320;
const MAX_PREVIEW = 4096;
const MIN_QUOTA = 1024 * 1024 * 1024;
const MAX_QUOTA = 500 * 1024 * 1024 * 1024;
const MAX_ROOTS = 50;
/** 扫描时的目录并发，机械盘上别开太大 */
const WALK_CONCURRENCY = 6;

let MOUNT = "/mnt";
let DATA_DIR = "data";
let SKIP_NAMES = new Set();

const config = { ...DEFAULT_CONFIG };
/** path（显示路径）→ 记录 */
const index = new Map();
/** 按拍摄时间倒序，timeline 直接切片 */
let sorted = [];
/** 按 kind 过滤后的派生视图，resort 时一起作废 */
const kindViews = new Map();
/** 月份聚合计数，同上 */
let monthView = null;
/** 索引的派生计数：避免每次 status()/timeline 都遍历整张表 */
const counts = { images: 0, videos: 0, from: 0, to: 0 };

const state = {
  scan: {
    running: false,
    startedAt: 0,
    finishedAt: 0,
    scanned: 0,
    added: 0,
    removed: 0,
    current: "",
    error: "",
    skipped: [],
  },
  gen: {
    running: false,
    paused: false,
    startedAt: 0,
    finishedAt: 0,
    total: 0,
    done: 0,
    cached: 0,
    failed: 0,
    current: "",
    stopped: "",
  },
  cacheBytes: 0,
  cacheThumb: 0,
  cachePreview: 0,
};

/**
 * 生成不出来的文件（RAW/HEIC 缺解码器、损坏、缺 ffmpeg）。
 * 记住它们，预生成才不会每次从头重试同一个坏文件；也只记内存，重启即清。
 * 值里带原因，设置页可以据此提示"有 N 个格式不支持"。
 */
const failed = new Map();

/* ------------------------------------------------------------------ 路径 */

function albumDir() {
  return path.join(DATA_DIR, "album");
}
function configFile() {
  return path.join(albumDir(), "config.json");
}
function indexFile() {
  return path.join(albumDir(), "index.json");
}
function thumbRoot() {
  return path.join(albumDir(), "thumb");
}
function previewRoot() {
  return path.join(albumDir(), "preview");
}

/** 显示路径 → 绝对路径，解析后必须仍落在挂载点内。 */
function absOf(rel) {
  const raw = String(rel || "");
  if (!raw.startsWith("/")) throw new Error("非法路径");
  const root = path.resolve(MOUNT);
  const abs = path.resolve(root, "." + raw);
  if (abs !== root && !abs.startsWith(root + path.sep))
    throw new Error("非法的路径访问");
  const mountReal = fs.realpathSync(root);
  const inside = (real) =>
    real === mountReal || real.startsWith(mountReal + path.sep);
  let probe = abs;
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync(probe);
      if (!inside(real)) throw new Error("非法的路径访问");
      const joined = tail.length ? path.join(real, ...tail.reverse()) : real;
      if (!inside(joined)) throw new Error("非法的路径访问");
      return joined;
    } catch (error) {
      if (error?.message === "非法的路径访问") throw error;
      const parent = path.dirname(probe);
      if (parent === probe) throw new Error("非法的路径访问");
      tail.push(path.basename(probe));
      probe = parent;
    }
  }
}

function displayPath(abs) {
  const rel = path
    .relative(MOUNT, abs)
    .split(path.sep)
    .filter(Boolean)
    .join("/");
  return rel ? `/${rel}` : "/";
}

function isVisibleName(name) {
  return (
    !name.startsWith(".") && !name.startsWith("@") && !SKIP_NAMES.has(name)
  );
}

function kindOfName(name) {
  const ext = String(name).split(".").pop()?.toLowerCase() || "";
  if (IMAGE_EXT.has(ext)) return "image";
  if (VIDEO_EXT.has(ext)) return "video";
  return null;
}

/* ------------------------------------------------------------------ 配置 */

async function sanitizeConfig(patch, strict = true) {
  const next = { ...config };
  if (typeof patch.enabled === "boolean") next.enabled = patch.enabled;
  if (Array.isArray(patch.roots)) {
    const roots = [];
    for (const item of patch.roots) {
      const value = String(item || "").trim();
      if (!value.startsWith("/")) {
        if (!strict) continue;
        throw new Error("相册目录必须是绝对路径");
      }
      if (strict) {
        let abs;
        try {
          abs = absOf(value);
        } catch {
          throw new Error(`相册目录不可访问：${value}`);
        }
        /* 路径能解析不代表目录真在。这里报错要能直接照做，
           而不是让用户对着"不可访问"猜是挂载问题还是写法问题。 */
        let isDir = false;
        try {
          isDir = (await fsp.stat(abs)).isDirectory();
        } catch {
          isDir = false;
        }
        if (!isDir)
          throw new Error(
            `目录不存在：${value}。相册目录要填服务端视角的路径：` +
              `不要带容器挂载前缀（写 /LanqiaoGallery，不是 /mnt/LanqiaoGallery），` +
              `也不要写宿主机路径（/vol1/...）。可以点「浏览」直接选。`,
          );
      }
      const normalized = value.length > 1 ? value.replace(/\/+$/, "") : value;
      if (!roots.includes(normalized)) roots.push(normalized);
      if (roots.length >= MAX_ROOTS) break;
    }
    next.roots = roots;
  }
  if (typeof patch.includeVideo === "boolean")
    next.includeVideo = patch.includeVideo;
  if (patch.thumbWidth != null)
    next.thumbWidth = clamp(
      Math.round(Number(patch.thumbWidth) || DEFAULT_CONFIG.thumbWidth),
      MIN_THUMB,
      MAX_THUMB,
    );
  if (patch.previewWidth != null)
    next.previewWidth = clamp(
      Math.round(Number(patch.previewWidth) || DEFAULT_CONFIG.previewWidth),
      MIN_PREVIEW,
      MAX_PREVIEW,
    );
  if (patch.maxBytes != null)
    next.maxBytes = clamp(
      Math.round(Number(patch.maxBytes) || DEFAULT_CONFIG.maxBytes),
      MIN_QUOTA,
      MAX_QUOTA,
    );
  if (patch.autoScanHours != null)
    next.autoScanHours = clamp(
      Math.round(Number(patch.autoScanHours) || 0),
      0,
      168,
    );
  return next;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function getConfig() {
  return { ...config, roots: [...config.roots] };
}

/** 只改配置，不动索引；改完由调用方决定要不要重新扫描。 */
export async function setConfig(patch) {
  const next = await sanitizeConfig(patch || {});
  Object.assign(config, next);
  await fsp.mkdir(albumDir(), { recursive: true });
  const part = `${configFile()}.${process.pid}.part`;
  await fsp.writeFile(part, JSON.stringify(config, null, 2));
  await fsp.rename(part, configFile());
  /* 开关或间隔改了，定时扫描跟着变 */
  startAutoScan();
  return getConfig();
}

/* ------------------------------------------------------------------ 索引 */

function recount() {
  let images = 0;
  let videos = 0;
  for (const record of index.values()) {
    if (record.k === "video") videos++;
    else images++;
  }
  counts.images = images;
  counts.videos = videos;
  counts.to = sorted.length ? sorted[0].t : 0;
  counts.from = sorted.length ? sorted[sorted.length - 1].t : 0;
}

function resort() {
  sorted = [...index.values()].sort(
    (a, b) => b.t - a.t || (a.p < b.p ? -1 : a.p > b.p ? 1 : 0),
  );
  kindViews.clear();
  monthView = null;
  recount();
}

async function saveIndex() {
  await fsp.mkdir(albumDir(), { recursive: true });
  const part = `${indexFile()}.${process.pid}.part`;
  await fsp.writeFile(part, JSON.stringify([...index.values()]));
  await fsp.rename(part, indexFile());
}

function loadIndex() {
  try {
    const list = JSON.parse(fs.readFileSync(indexFile(), "utf8"));
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item && typeof item.p === "string" && Number(item.t) > 0) {
        index.set(item.p, item);
      }
    }
    resort();
  } catch {
    // 索引损坏或不存在：从空索引开始，下次扫描重建
  }
}

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(configFile(), "utf8"));
    /* 启动时不同步校验目录可达性：卷没挂上不该让整份配置丢掉。
       这里用 fs.statSync，因为它本来就是同步调用点。 */
    Object.assign(config, sanitizeConfigSync(raw));
  } catch {
    // 用默认值
  }
}

/** 启动路径专用的同步版本：不校验目录是否存在，只做格式与取值收敛。 */
function sanitizeConfigSync(raw) {
  const next = { ...config };
  if (typeof raw.enabled === "boolean") next.enabled = raw.enabled;
  if (Array.isArray(raw.roots)) {
    next.roots = raw.roots
      .map((item) => String(item || "").trim())
      .filter((value) => value.startsWith("/"))
      .map((value) => (value.length > 1 ? value.replace(/\/+$/, "") : value))
      .slice(0, MAX_ROOTS);
  }
  if (typeof raw.includeVideo === "boolean")
    next.includeVideo = raw.includeVideo;
  for (const key of [
    "thumbWidth",
    "previewWidth",
    "maxBytes",
    "autoScanHours",
  ]) {
    if (raw[key] != null) next[key] = Number(raw[key]) || DEFAULT_CONFIG[key];
  }
  return next;
}

async function measureCache() {
  let thumbBytes = 0;
  let previewBytes = 0;
  for (const [root, key] of [
    [thumbRoot(), "thumb"],
    [previewRoot(), "preview"],
  ]) {
    let total = 0;
    try {
      const dirs = await fsp.readdir(root, { withFileTypes: true });
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue;
        const sub = path.join(root, dir.name);
        for (const item of await fsp.readdir(sub, { withFileTypes: true })) {
          if (!item.isFile()) continue;
          try {
            total += (await fsp.stat(path.join(sub, item.name))).size;
          } catch {
            // 忽略
          }
        }
      }
    } catch {
      // 目录还不存在
    }
    if (key === "thumb") thumbBytes = total;
    else previewBytes = total;
  }
  state.cacheThumb = thumbBytes;
  state.cachePreview = previewBytes;
  state.cacheBytes = thumbBytes + previewBytes;
}

/* ------------------------------------------------------------------ 拍摄时间 */

const EXIF_TIME_KEYS = [
  "DateTimeOriginal",
  "CreateDate",
  "MediaCreateDate",
  "CreationTime",
];

function parseOffset(value) {
  const match = String(value || "").match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!match) return null;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === "-" ? -minutes : minutes;
}

/** EXIF 的时间是「本地墙上时间」，带 OffsetTimeOriginal 时按它换算，否则按服务器时区。 */
function parseExifTime(raw, offset) {
  if (!raw) return 0;
  if (typeof raw === "number")
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  if (raw instanceof Date) return Math.floor(raw.getTime() / 1000);
  const match = String(raw).match(
    /^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/,
  );
  if (!match) return 0;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return 0;
  const minutes = parseOffset(offset);
  if (minutes === null)
    return Math.floor(
      new Date(year, month - 1, day, hour, minute, second).getTime() / 1000,
    );
  return Math.floor(
    (Date.UTC(year, month - 1, day, hour, minute, second) - minutes * 60000) /
      1000,
  );
}

/** 很多照片没有 EXIF，但文件名里带日期（相机、微信、截图）。 */
function timeFromName(name) {
  const base = String(name).replace(/\.[^.]+$/, "");
  const full = base.match(
    /(20\d{2})[-_]?(\d{2})[-_]?(\d{2})[-_ T]?(\d{2})[.:_-]?(\d{2})[.:_-]?(\d{2})/,
  );
  if (full) {
    const [, y, mo, d, h, mi, s] = full.map(Number);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h < 24 && mi < 60) {
      return Math.floor(new Date(y, mo - 1, d, h, mi, s).getTime() / 1000);
    }
  }
  const day = base.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})/);
  if (day) {
    const [, y, mo, d] = day.map(Number);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return Math.floor(new Date(y, mo - 1, d, 12, 0, 0).getTime() / 1000);
    }
  }
  /* 微信导出的 mmexport<13 位毫秒> */
  const stamp = base.match(/(?:^|\D)(1[5-9]\d{11})(?:\D|$)/);
  if (stamp) return Math.floor(Number(stamp[1]) / 1000);
  return 0;
}

async function readMeta(abs, name, kind, stat) {
  let taken = 0;
  let source = "";
  let width = 0;
  let height = 0;
  let duration = 0;

  if (exifr) {
    try {
      const data = await exifr.parse(abs, {
        pick: [
          ...EXIF_TIME_KEYS,
          "OffsetTimeOriginal",
          "ImageWidth",
          "ImageHeight",
          "ExifImageWidth",
          "ExifImageHeight",
          "duration",
        ],
        tiff: true,
        xmp: true,
        icc: false,
        reviveValues: false,
        translateValues: false,
      });
      if (data) {
        for (const key of EXIF_TIME_KEYS) {
          taken = parseExifTime(data[key], data.OffsetTimeOriginal);
          if (taken) {
            source = "exif";
            break;
          }
        }
        width = Number(data.ExifImageWidth || data.ImageWidth) || 0;
        height = Number(data.ExifImageHeight || data.ImageHeight) || 0;
        duration = Math.round(Number(data.duration) || 0);
      }
    } catch {
      // 读不到 EXIF 就走下面的兜底
    }
  }

  if (!taken) {
    taken = timeFromName(name);
    if (taken) source = "name";
  }
  if (!taken) {
    taken = Math.floor(stat.mtimeMs / 1000);
    source = "mtime";
  }
  return { t: taken, src: source, k: kind, w: width, h: height, d: duration };
}

/* ------------------------------------------------------------------ 扫描 */

async function walk(startAbs, onFile) {
  const dirs = [startAbs];
  while (dirs.length) {
    const batch = dirs.splice(0, WALK_CONCURRENCY);
    await Promise.all(
      batch.map(async (dir) => {
        let items;
        try {
          items = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const item of items) {
          if (!isVisibleName(item.name)) continue;
          const abs = path.join(dir, item.name);
          if (item.isDirectory()) {
            dirs.push(abs);
          } else if (item.isFile() || item.isSymbolicLink()) {
            if (item.isSymbolicLink()) {
              /* 指向挂载点外的符号链接不纳入索引，避免扫描时读挂载外文件 */
              try {
                absOf(displayPath(abs));
              } catch {
                continue;
              }
            }
            await onFile(abs, item.name);
          }
        }
      }),
    );
  }
}

/**
 * 后台触发扫描，接口立即返回；进度看 status()。
 * generateAfter=true 时（手动点「开始扫描」）扫完自动接着补齐预生成。
 */
export function startScan({ generateAfter = false } = {}) {
  if (state.scan.running) return state.scan;
  void scan().then((result) => {
    if (!generateAfter) return;
    if (result.error && !result.skipped?.length) return;
    if (state.gen.running) return;
    void generate();
  });
  return state.scan;
}

/** 增量扫描：size + mtime 没变的文件直接复用旧记录，不重读 EXIF。 */
export async function scan() {
  if (state.scan.running) return state.scan;
  const started = Date.now();
  state.scan = {
    running: true,
    startedAt: started,
    finishedAt: 0,
    scanned: 0,
    added: 0,
    removed: 0,
    current: "",
    error: "",
    skipped: [],
  };

  try {
    const seen = new Set();
    /** 这一次没走到的根：卷没挂上、权限变了。它们下面的记录一律保留。 */
    const missing = [];

    for (const root of config.roots) {
      let start;
      try {
        start = absOf(root);
        const stat = await fsp.stat(start);
        if (!stat.isDirectory()) throw new Error("不是目录");
      } catch (error) {
        /* 关键：不能因为卷暂时没挂上就把整棵树的索引删掉。
           用户下次挂回来时 3 万条记录还在，不用重读 EXIF。 */
        missing.push(root);
        state.scan.skipped.push(root);
        state.scan.error = `目录不可访问，已跳过：${root}`;
        continue;
      }
      await walk(start, async (abs, name) => {
        const kind = kindOfName(name);
        if (!kind) return;
        if (kind === "video" && !config.includeVideo) return;
        const stat = await fsp.stat(abs).catch(() => null);
        if (!stat || !stat.isFile()) return;
        const rel = displayPath(abs);
        if (seen.has(rel)) return;
        seen.add(rel);
        state.scan.scanned++;
        state.scan.current = rel;

        const size = stat.size;
        const mtime = Math.floor(stat.mtimeMs / 1000);
        const old = index.get(rel);
        if (old && old.s === size && old.m === mtime) return;

        const meta = await readMeta(abs, name, kind, stat);
        index.set(rel, { p: rel, s: size, m: mtime, ...meta });
        state.scan.added++;
      });
    }

    /* 只有这次真的扫到了的目录，才允许删掉里面消失的文件 */
    const underMissing = (p) =>
      missing.some((root) => p === root || p.startsWith(`${root}/`));
    for (const key of [...index.keys()]) {
      if (seen.has(key)) continue;
      if (underMissing(key)) continue;
      index.delete(key);
      state.scan.removed++;
    }
    resort();
    await saveIndex();
  } catch (error) {
    state.scan.error = String(error?.message || error).slice(0, 300);
  } finally {
    state.scan.running = false;
    state.scan.finishedAt = Date.now();
    state.scan.current = "";
  }
  return state.scan;
}

/* ------------------------------------------------------------------ 预生成 */

async function fileSize(file) {
  try {
    return (await fsp.stat(file)).size;
  } catch {
    return 0;
  }
}

/** 失败记忆的键：文件换了（大小或 mtime 变了）就该再试一次 */
function failureKey(record) {
  return `${record.p}|${record.s}|${record.m}`;
}

function rememberFailure(record, reason) {
  failed.set(failureKey(record), {
    path: record.p,
    reason: String(reason || "").slice(0, 120),
  });
}

/**
 * 按时间倒序预生成（最近拍的先做，用户最可能先看）。
 * 生成走 thumbs.mjs 的全局并发闸门，和按需缩略图共享 CPU 预算。
 *
 * total/done/cached/failed 全部按媒体文件计数：每张虽然生成缩略图与
 * 2K 预览两档缓存，设置页也不能把同一项当成两张照片重复计数。
 */
export function generate() {
  if (state.gen.running) return state.gen;
  const started = Date.now();
  /* 暂停后已结束的循环可以续跑；缓存与失败记忆仍在，不重新做已完成项。 */
  const resuming = state.gen.paused && state.gen.startedAt > 0;
  state.gen = resuming
    ? { ...state.gen, running: true, paused: false, finishedAt: 0, stopped: "" }
    : {
        running: true,
        paused: false,
        unit: "media",
        startedAt: started,
        finishedAt: 0,
        total: sorted.length,
        done: 0,
        cached: 0,
        failed: 0,
        current: "",
        stopped: "",
      };

  void (async () => {
    try {
      for (const record of sorted) {
        if (state.gen.paused) break;
        if (state.cacheBytes >= config.maxBytes) {
          state.gen.stopped = "quota";
          break;
        }
        /* 之前就确定生成不出来的，别每轮重试，直接跳过并计入已处理 */
        if (failed.has(failureKey(record))) {
          state.gen.failed++;
          continue;
        }
        let abs;
        try {
          abs = absOf(record.p);
        } catch {
          state.gen.failed++;
          continue;
        }
        let madeCount = 0;
        let cachedCount = 0;
        let broke = "";
        for (const [width, root] of [
          [config.thumbWidth, thumbRoot()],
          [config.previewWidth, previewRoot()],
        ]) {
          if (state.gen.paused) break;
          state.gen.current = record.p;
          try {
            const made = await render(abs, width, root);
            if (!made) {
              broke = broke || "缩略图生成失败";
            } else if (made.cached) {
              cachedCount++;
            } else {
              madeCount++;
              state.cacheBytes += await fileSize(made.file);
            }
          } catch (error) {
            broke = broke || String(error?.message || error);
          }
        }
        /* 一张媒体的两档处理完才算一项，失败数也按媒体而不是按档位算 */
        if (!state.gen.paused) {
          if (broke) state.gen.failed++;
          else if (madeCount) state.gen.done++;
          else if (cachedCount) state.gen.cached++;
        }
        /* 两档都拿不到才记成"这个文件不行"；只坏一档的还能再试 */
        if (broke && !state.gen.paused) rememberFailure(record, broke);
      }
    } finally {
      state.gen.running = false;
      state.gen.finishedAt = Date.now();
      state.gen.current = "";
    }
  })();

  return state.gen;
}

export function pauseGenerate(paused = true) {
  state.gen.paused = !!paused;
  return state.gen;
}

export async function clearCache() {
  await fsp.rm(thumbRoot(), { recursive: true, force: true });
  await fsp.rm(previewRoot(), { recursive: true, force: true });
  state.cacheBytes = 0;
  state.cacheThumb = 0;
  state.cachePreview = 0;
  /* 清缓存等于"重新来过"，失败记忆也一并清掉 */
  failed.clear();
}

/* ------------------------------------------------------------------ 查询 */

function cursorOf(record) {
  return `${record.t}|${record.p}`;
}

function parseCursor(value) {
  const text = String(value || "");
  const split = text.indexOf("|");
  if (split < 0) return null;
  const t = Number(text.slice(0, split));
  if (!Number.isFinite(t) || t <= 0) return null;
  return { t, p: text.slice(split + 1) };
}

/** 排序规则：拍摄时间倒序，同秒按路径正序。返回负数表示 a 排在 b 前面。 */
function compare(a, b) {
  if (a.t !== b.t) return b.t - a.t;
  return a.p < b.p ? -1 : a.p > b.p ? 1 : 0;
}

/** 第一个「不早于 key」的位置 */
function lowerBound(list, key) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compare(list[mid], key) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 第一个「晚于 key」的位置 */
function upperBound(list, key) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compare(list[mid], key) <= 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 第一个拍摄时间不晚于 edge 的位置（列表按时间倒序） */
function firstAtOrBelow(list, edge) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].t > edge) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function listOf(kind) {
  if (!kind) return sorted;
  let view = kindViews.get(kind);
  if (!view) {
    view = sorted.filter((item) => item.k === kind);
    kindViews.set(kind, view);
  }
  return view;
}

function publicItem(record) {
  return {
    path: record.p,
    name: record.p.split("/").pop() || record.p,
    takenAt: record.t,
    source: record.src,
    kind: record.k,
    width: record.w || 0,
    height: record.h || 0,
    duration: record.d || 0,
    /* 详情面板用；索引里本来就有，不给前端就只能显示「—」 */
    size: record.s || 0,
  };
}

function dateKey(taken) {
  const d = new Date(taken * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function monthKey(taken) {
  const d = new Date(taken * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** "2024-05" → 该月最后一秒的时间戳；格式不对返回 0 */
function monthEdge(at) {
  const match = String(at || "").match(/^(\d{4})-(\d{2})$/);
  if (!match) return 0;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return 0;
  return Math.floor(new Date(year, month, 0, 23, 59, 59).getTime() / 1000);
}

/** 按月聚合计数，供前端做年月跳转。 */
export function months() {
  if (monthView) return monthView;
  const counts = new Map();
  for (const record of sorted) {
    const key = monthKey(record.t);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  monthView = [...counts.entries()]
    .map(([month, count]) => ({ month, count }))
    .sort((a, b) => (a.month < b.month ? 1 : a.month > b.month ? -1 : 0));
  return monthView;
}

/**
 * 时间轴分页，游标是「拍摄时间|路径」，同秒多张不会丢。
 *
 *   before  往下翻：返回排在游标之后（更早）的条目
 *   after   往上翻：返回排在游标之前（更晚）的条目，取最近的一页
 *   at      跳到某个月份的开头（"2024-05"），与 before/after 互斥
 *
 * 返回按天分组的结果，前端直接渲染。
 */
export function timeline({
  before = "",
  after = "",
  at = "",
  limit = 300,
  kind = "",
} = {}) {
  const list = listOf(kind);
  const size = clamp(Math.round(Number(limit) || 300), 1, 1000);

  let start = 0;
  let end = list.length;
  const upKey = parseCursor(after);
  if (upKey) {
    /* 往上翻：从游标位置往前取一整页，不越过列表头 */
    end = lowerBound(list, upKey);
    start = Math.max(0, end - size);
  } else {
    const edge = monthEdge(at);
    if (edge) start = firstAtOrBelow(list, edge);
    const downKey = parseCursor(before);
    if (downKey) start = Math.max(start, upperBound(list, downKey));
    end = Math.min(list.length, start + size);
  }

  const slice = list.slice(start, end);
  const groups = [];
  for (const record of slice) {
    const date = dateKey(record.t);
    let group = groups[groups.length - 1];
    if (!group || group.date !== date) {
      group = { date, items: [] };
      groups.push(group);
    }
    group.items.push(publicItem(record));
  }
  const first = slice[0];
  const last = slice[slice.length - 1];
  return {
    groups,
    nextBefore: end < list.length && last ? cursorOf(last) : "",
    nextAfter: start > 0 && first ? cursorOf(first) : "",
    total: list.length,
  };
}

/** 目标路径是否落在管理员配置的相册根目录之内（按真实路径比对）。 */
export function isInsideRoots(relPath) {
  if (!config.roots.length) return false;
  let abs;
  try {
    abs = absOf(relPath);
  } catch {
    return false;
  }
  return config.roots.some((root) => {
    let rootAbs;
    try {
      rootAbs = absOf(root);
    } catch {
      return false;
    }
    return abs === rootAbs || abs.startsWith(rootAbs + path.sep);
  });
}

/** 缩略图与 2K 预览：命中缓存直接回，缺失就现生成一张。 */
export async function photo(relPath, width) {
  const wantPreview = Number(width) > config.thumbWidth;
  const root = wantPreview ? previewRoot() : thumbRoot();
  const target = wantPreview ? config.previewWidth : config.thumbWidth;

  /* 已知生成不出来的，直接回空，别让前端每滚一格就重试一次解码 */
  const record = index.get(relPath);
  if (record && failed.has(failureKey(record))) return null;

  /* 索引里已有记录就不用再 stat 一次：滚动时这个接口调用非常密集 */
  let made = null;
  if (record) {
    made = await renderCached(relPath, record, target, root);
  } else {
    made = await render(absOf(relPath), target, root);
  }
  if (!made) {
    if (record) rememberFailure(record, "缩略图生成失败");
    return null;
  }
  if (!made.cached) {
    /* 按需生成也受容量上限约束：超限先淘汰最久未使用的缩略图缓存再写 */
    if (state.cacheBytes >= config.maxBytes) {
      await evictPreviewCache(target, root);
      if (state.cacheBytes >= config.maxBytes) {
        if (record) rememberFailure(record, "缓存已达上限");
        return null;
      }
    }
    const size = await fileSize(made.file);
    state.cacheBytes += size;
    if (wantPreview) state.cachePreview += size;
    else state.cacheThumb += size;
  }
  return made;
}

/** 容量超限时淘汰一半相册预览缓存（只清 preview 目录，不动缩略图）。 */
async function evictPreviewCache(_width, _root) {
  const root = previewRoot();
  const files = [];
  let total = 0;
  try {
    const dirs = await fsp.readdir(root, { withFileTypes: true });
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const sub = path.join(root, dir.name);
      for (const item of await fsp.readdir(sub, { withFileTypes: true })) {
        if (!item.isFile()) continue;
        const full = path.join(sub, item.name);
        try {
          const stat = await fsp.stat(full);
          total += stat.size;
          files.push({ full, size: stat.size, at: stat.atimeMs });
        } catch {
          /* 忽略 */
        }
      }
    }
  } catch {
    return;
  }
  files.sort((a, b) => a.at - b.at);
  let freed = 0;
  const previewBudget = Math.max(0, config.maxBytes - state.cacheThumb);
  for (const file of files) {
    if (total - freed <= previewBudget * 0.5) break;
    await fsp.rm(file.full, { force: true }).catch(() => {});
    freed += file.size;
  }
  state.cachePreview = Math.max(0, state.cachePreview - freed);
  state.cacheBytes = Math.max(0, state.cacheBytes - freed);
}

/**
 * 按索引里已记录的大小/时间直接查缓存，省掉一次 stat。
 * 文件真被改了，下次扫描会更新记录、key 跟着变，最多脏一次。
 */
async function renderCached(relPath, record, width, root) {
  const abs = absOf(relPath);
  const kind = record.k === "video" ? "video" : "image";
  const hit = await lookup(abs, record.s, record.m * 1000, width, root);
  if (hit) return hit;
  /* 缓存没命中才走完整渲染（那里会 stat 拿最新状态） */
  return render(abs, width, root);
}

export function status() {
  return {
    enabled: config.enabled,
    roots: [...config.roots],
    includeVideo: config.includeVideo,
    thumbWidth: config.thumbWidth,
    previewWidth: config.previewWidth,
    autoScanHours: config.autoScanHours,
    indexed: index.size,
    images: counts.images,
    videos: counts.videos,
    range: { from: counts.from, to: counts.to },
    scan: { ...state.scan },
    generate: { ...state.gen },
    cache: {
      bytes: state.cacheBytes,
      maxBytes: config.maxBytes,
      thumbBytes: state.cacheThumb,
      previewBytes: state.cachePreview,
    },
    /* 生成不出来的文件：数量 + 按原因归类，设置页据此提示格式支持情况 */
    unsupported: {
      count: failed.size,
      samples: [...failed.values()].slice(0, 8),
    },
    tools: { exifr: !!exifr },
  };
}

/** 由 api.mjs 在启动时调用，把挂载点与数据目录告诉相册模块。 */
export function init({ mount, dataDir, skipNames }) {
  MOUNT = path.resolve(mount);
  DATA_DIR = path.resolve(dataDir);
  SKIP_NAMES = new Set(skipNames || []);
  loadConfig();
  loadIndex();
  void measureCache();
  startAutoScan();
}

/**
 * 自动增量扫描：管理员设了间隔（小时）才会跑。
 * 启动后先等一会儿再跑第一次 —— 容器刚起来时卷可能还没挂好，
 * 这时扫会白扫一遍，虽然 already 不会误删索引。
 */
let autoTimer = null;
export function startAutoScan() {
  if (autoTimer) {
    clearInterval(autoTimer);
    autoTimer = null;
  }
  if (!config.enabled || !config.roots.length || !config.autoScanHours) return;
  const period = config.autoScanHours * 3600_000;
  const tick = () => {
    if (!config.enabled) return;
    if (state.scan.running) return;
    void scan().then((result) => {
      /* 扫完接着补预生成，保证新照片的缩略图不会缺；
         进程重启后的首次自动扫描 finishedAt 还是 0，同样要触发 */
      if (!result.error && !state.gen.running) void generate();
    });
  };
  setTimeout(tick, 90_000);
  autoTimer = setInterval(tick, period);
  /* 别让定时器把进程钉住，容器里要能正常退出 */
  autoTimer.unref?.();
}

export const albumConfig = {
  dir: () => albumDir(),
  thumb: () => thumbRoot(),
  preview: () => previewRoot(),
};

/**
 * 列出挂载点下的目录，给"选择相册目录"用。
 *
 * 用户最容易踩的坑是照抄宿主机路径（`/vol1/1000/照片`）或者带上容器挂载前缀
 * （`/mnt/LanqiaoGallery`）。这里一律返回服务端视角的显示路径，
 * 前端点一下就能填对，不用猜。
 */
export async function browse(relPath = "/") {
  const target = relPath && relPath !== "/" ? relPath : "/";
  const abs = absOf(target);
  const items = await fsp.readdir(abs, { withFileTypes: true }).catch(() => []);
  const dirs = [];
  for (const item of items) {
    if (!item.isDirectory()) continue;
    if (!isVisibleName(item.name)) continue;
    const rel = displayPath(path.join(abs, item.name));
    let entries = 0;
    let media = 0;
    try {
      const sub = await fsp.readdir(path.join(abs, item.name), {
        withFileTypes: true,
      });
      entries = sub.length;
      for (const one of sub) {
        if (one.isFile() && kindOfName(one.name)) media++;
      }
    } catch {
      // 权限不足时只显示名字
    }
    dirs.push({ path: rel, name: item.name, entries, media });
  }
  dirs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  /* 当前这一层直接挂着多少媒体文件，用于提示"这个目录本身就能当相册根" */
  let here = 0;
  for (const item of items) {
    if (item.isFile() && kindOfName(item.name)) here++;
  }
  return {
    path: target,
    parent: target === "/" ? "" : displayPath(path.dirname(abs)),
    dirs,
    media: here,
    mount: MOUNT,
  };
}
