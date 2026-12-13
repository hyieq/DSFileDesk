/**
 * 服务端缩略图生成。
 *
 * 依赖（可选，缺失时自动降级为直接返回原图）：
 *   - sharp  解码 JPEG/PNG/WebP/AVIF/GIF/TIFF/SVG 并缩放到 WebP
 *   - ffmpeg 为视频抽取一帧作为封面
 *
 * 生成结果写入 <FN_DATA>/thumbs，按「真实路径 + 修改时间 + 大小 + 宽度」哈希命名，
 * 文件变了会自动换 key，旧缓存由 LRU 清理。
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";

const run = promisify(execFile);

const require = createRequire(import.meta.url);

let sharp = null;
let ffmpeg = null;
try {
  sharp = require("sharp");
} catch {
  sharp = null;
}
try {
  ffmpeg = require("@ffmpeg-installer/ffmpeg").path;
} catch {
  ffmpeg = null;
}

export const tools = { sharp: !!sharp, ffmpeg: !!ffmpeg };

const IMAGE_EXT = new Set(
  "jpg jpeg jpe png gif webp avif heic heif tif tiff bmp svg".split(" "),
);
const VIDEO_EXT = new Set(
  "mp4 mkv mov avi webm m4v wmv flv mpg mpeg mts m2ts ts 3gp ogv".split(" "),
);

/** 生成任务并发上限，保护 NAS 的 CPU。 */
const MAX_GENERATE = 2;
/** 缓存上限，超出后按最久未访问清理。 */
const MAX_BYTES = 512 * 1024 * 1024;

let active = 0;
const queue = [];

function limited(task) {
  return new Promise((resolve, reject) => {
    const start = () => {
      active++;
      const settle = () => {
        active--;
        const next = queue.shift();
        if (next) next();
      };
      task().then(
        (value) => {
          settle();
          resolve(value);
        },
        (error) => {
          settle();
          reject(error);
        },
      );
    };
    if (active < MAX_GENERATE) start();
    else queue.push(start);
  });
}

const pending = new Map();

function thumbDir() {
  return path.resolve(
    process.env.FN_THUMBS ||
      path.join(
        process.env.FN_DATA || path.join(process.cwd(), "data"),
        "thumbs",
      ),
  );
}

export function kindOf(name) {
  const ext = String(name).split(".").pop()?.toLowerCase() || "";
  if (IMAGE_EXT.has(ext)) return "image";
  if (VIDEO_EXT.has(ext)) return "video";
  return null;
}

async function exists(file) {
  try {
    const stat = await fsp.stat(file);
    // 纯色小图的 WebP 可能只有一百多字节，阈值只用来排除空文件
    return stat.size > 64;
  } catch {
    return false;
  }
}

async function generateImage(src, width) {
  // 部分格式（RAW/HEIC）libvips 可能不支持，抛错由上层降级
  return sharp(src, {
    failOn: "none",
    limitInputPixels: 320 * 1024 * 1024,
  })
    .rotate()
    .resize({ width, height: width, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 76, effort: 3 })
    .toBuffer();
}

/** 通过 stdout 管道取一帧，避免 ffmpeg 写临时文件。 */
async function captureFrame(src, width, seek) {
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-ss",
    String(seek),
    "-i",
    src,
    "-frames:v",
    "1",
    "-an",
    "-sn",
    "-vf",
    `scale=${width}:-2:flags=lanczos`,
    "-q:v",
    "4",
    "-f",
    "image2pipe",
    "-vcodec",
    "mjpeg",
    "pipe:1",
  ];
  const { stdout } = await run(ffmpeg, args, {
    encoding: "buffer",
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (!stdout || stdout.length < 64) throw new Error("未取到画面");
  return stdout;
}

async function generateVideo(src, width) {
  // 3 秒处通常比首帧更有代表性；短片、全黑帧或取帧失败时回退首帧
  let last = null;
  for (const attempt of [
    () => captureFrame(src, width, 3),
    () => captureFrame(src, width, 3),
    () => captureFrame(src, width, 0),
  ]) {
    try {
      return await attempt();
    } catch (error) {
      last = error;
      // 冷启动被系统扫描/占用时会出现瞬时的启动失败，稍等再试
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw new Error(
    "无法从视频中取帧：" + String(last?.message || last).slice(0, 160),
  );
}

async function build(abs, kind, width, out) {
  await fsp.mkdir(path.dirname(out), { recursive: true });
  const buffer =
    kind === "image"
      ? await generateImage(abs, width)
      : await generateVideo(abs, width);
  if (!buffer || buffer.length < 64) throw new Error("生成的缩略图为空");
  const part = `${out}.${process.pid}.part`;
  try {
    await fsp.writeFile(part, buffer);
    await fsp.rename(part, out);
  } catch (error) {
    await fsp.rm(part, { force: true }).catch(() => {});
    throw error;
  }
}

/** 缓存体积超限时，按最久未访问删一半。 */
let sweepAt = 0;
async function sweep() {
  const now = Date.now();
  if (now - sweepAt < 60_000) return;
  sweepAt = now;
  const root = thumbDir();
  let files = [];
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
          // 忽略
        }
      }
    }
  } catch {
    return;
  }
  if (total <= MAX_BYTES) return;
  files.sort((a, b) => a.at - b.at);
  let freed = 0;
  for (const file of files) {
    if (total - freed <= MAX_BYTES * 0.7) break;
    await fsp.rm(file.full, { force: true }).catch(() => {});
    freed += file.size;
  }
}

/** 缓存 key：真实路径 + 修改时间 + 大小 + 宽度 + 类型 */
export function cacheKey(abs, size, mtimeMs, width, kind) {
  return crypto
    .createHash("sha1")
    .update(`${abs}|${Math.floor(mtimeMs)}|${size}|${width}|${kind}`)
    .digest("hex");
}

export function cachePath(root, hash, kind) {
  const ext = kind === "video" ? ".jpg" : ".webp";
  return path.join(root, hash.slice(0, 2), hash.slice(2) + ext);
}

/**
 * 只查缓存、不做任何 stat 或解码。size/mtime 由调用方提供。
 * 命中返回文件信息，未命中返回 null。
 */
export async function lookup(abs, size, mtimeMs, width, root = thumbDir()) {
  const kind = kindOf(abs);
  if (!kind) return null;
  const file = cachePath(root, cacheKey(abs, size, mtimeMs, width, kind), kind);
  if (!(await exists(file))) return null;
  return {
    file,
    type: kind === "video" ? "image/jpeg" : "image/webp",
    cached: true,
  };
}

/**
 * 渲染指定宽度的缩略图到 root 目录，返回文件路径与 MIME；无法生成时返回 null。
 *
 * root 可传：不传就是按需缓存目录（受 MAX_BYTES 的 LRU 约束），
 * 相册预生成会传自己的目录，那里的缓存不受 LRU 淘汰。
 * 两种用途共用同一个全局并发闸门，NAS 的 CPU 不会被两边同时压满。
 */
export async function render(abs, width = 480, root = thumbDir()) {
  const kind = kindOf(abs);
  if (!kind) return null;
  if (kind === "image" && !sharp) return null;
  if (kind === "video" && !ffmpeg) return null;

  const stat = await fsp.stat(abs);
  if (!stat.isFile()) return null;

  const out = cachePath(root, cacheKey(abs, stat.size, stat.mtimeMs, width, kind), kind);
  const type = kind === "video" ? "image/jpeg" : "image/webp";

  if (await exists(out)) return { file: out, type, cached: true };

  const running = pending.get(out);
  if (running) {
    await running.catch(() => {});
    if (await exists(out)) return { file: out, type, cached: false };
    return null;
  }

  const task = limited(() => build(abs, kind, width, out)).finally(() => {
    pending.delete(out);
  });
  pending.set(out, task);
  try {
    await task;
  } catch (error) {
    console.warn(
      `[thumb] 生成失败 ${path.basename(abs)}: ${String(error?.message || error).slice(0, 200)}`,
    );
    return null;
  }
  if (!(await exists(out))) return null;
  return { file: out, type, cached: false };
}

/**
 * 返回缩略图文件路径与 MIME，无法生成时返回 null（调用方降级为原图）。
 */
export async function thumbnail(abs, width = 480) {
  const made = await render(abs, width, thumbDir());
  if (made) void sweep();
  return made;
}

export const config = {
  dir: () => thumbDir(),
  maxBytes: MAX_BYTES,
};
