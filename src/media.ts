import { invoke } from "./webApi";
import type { Entry } from "./model";
export const imageExtensions = new Set(
  "jpg jpeg jpe png gif webp bmp avif heic heif tif tiff arw cr2 cr3 nef dng raw raf orf rw2 svg".split(
    " ",
  ),
);
const videoExtensions = new Set(
  "mp4 mkv mov avi webm m4v wmv flv mpg mpeg mts m2ts ts 3gp ogv hevc rm rmvb".split(
    " ",
  ),
);
export function mediaKind(entry: Entry) {
  if (entry.isdir) return null;
  const ext = entry.name.split(".").pop()?.toLowerCase() || "";
  return imageExtensions.has(ext)
    ? "image"
    : videoExtensions.has(ext)
      ? "video"
      : null;
}
export type MediaResult = { dataUrl: string; original: boolean };
const cache = new Map<string, MediaResult>();
let cacheBytes = 0;
let generation = 0;
const pending = new Map<string, Promise<MediaResult>>();
export function clearMediaCache() {
  generation++;
  cache.clear();
  pending.clear();
  cacheBytes = 0;
  frameCache.clear();
  frameBytes = 0;
}
/* ---------------------------------------------------------- 视频封面 */

const frameCache = new Map<string, string>();
let frameBytes = 0;
const FRAME_LIMIT = 160;

/** 浏览器端抓取视频首帧作为封面，结果按 URL 缓存。 */
export function videoFrame(url: string): Promise<string> {
  const hit = frameCache.get(url);
  if (hit) {
    frameCache.delete(url);
    frameCache.set(url, hit);
    return Promise.resolve(hit);
  }
  return grabFrame(url).then((data) => {
    frameCache.set(url, data);
    frameBytes += data.length;
    while (frameCache.size > FRAME_LIMIT || frameBytes > 24 * 1024 * 1024) {
      const oldest = frameCache.keys().next().value;
      if (!oldest) break;
      frameBytes -= frameCache.get(oldest)!.length;
      frameCache.delete(oldest);
    }
    return data;
  });
}

function grabFrame(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const video = document.createElement("video");
    video.preload = "auto";
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    let done = false;
    const timer = setTimeout(() => finish(() => reject(new Error("读取画面超时"))), 15000);
    function finish(next: () => void) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      try {
        video.load();
      } catch {
        // 释放失败不影响结果
      }
      next();
    }
    video.addEventListener(
      "error",
      () => finish(() => reject(new Error("此视频格式无法生成封面"))),
      { once: true },
    );
    video.addEventListener(
      "loadeddata",
      () => {
        const duration = Number.isFinite(video.duration) ? video.duration : 0;
        const target = duration > 1 ? Math.min(Math.max(duration * 0.12, 0.5), 5) : 0;
        const draw = () => {
          const width = video.videoWidth;
          const height = video.videoHeight;
          if (!width || !height) {
            finish(() => reject(new Error("视频没有可用画面")));
            return;
          }
          const scale = Math.min(1, 480 / width);
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(width * scale));
          canvas.height = Math.max(1, Math.round(height * scale));
          const context = canvas.getContext("2d");
          if (!context) {
            finish(() => reject(new Error("无法生成封面")));
            return;
          }
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          finish(() => resolve(canvas.toDataURL("image/jpeg", 0.74)));
        };
        const afterSeek = () => {
          let drawn = false;
          const once = () => {
            if (drawn) return;
            drawn = true;
            draw();
          };
          const frameApi = video as HTMLVideoElement & {
            requestVideoFrameCallback?: (callback: () => void) => number;
          };
          if (frameApi.requestVideoFrameCallback) {
            // 部分环境（无合成器/后台标签页）不会回调，用定时器兜底
            frameApi.requestVideoFrameCallback(() => once());
            setTimeout(once, 200);
          } else once();
        };
        if (target > 0.05) {
          video.addEventListener("seeked", afterSeek, { once: true });
          try {
            video.currentTime = target;
          } catch {
            afterSeek();
          }
        } else afterSeek();
      },
      { once: true },
    );
    video.src = url;
    try {
      video.load();
    } catch {
      // 忽略
    }
  });
}

export function getMedia(
  id: string,
  entry: Entry,
  preview = false,
): Promise<MediaResult> {
  const key = JSON.stringify([
    generation,
    id,
    entry.path,
    entry.additional?.time?.mtime,
    entry.additional?.size,
    preview,
  ]);
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cache.set(key, existing);
    return Promise.resolve(existing);
  }
  const inflight = pending.get(key);
  if (inflight) return inflight;
  const epoch = generation;
  const task = invoke<MediaResult>("load_media", {
    id,
    path: entry.path,
    preview,
  })
    .then((result) => {
      // Only thumbnails are retained. Closing the viewer releases the original image.
      if (!preview && epoch === generation) {
        while (
          cache.size >= 80 ||
          cacheBytes + result.dataUrl.length > 20 * 1024 * 1024
        ) {
          const oldest = cache.keys().next().value;
          if (!oldest) break;
          cacheBytes -= cache.get(oldest)!.dataUrl.length;
          cache.delete(oldest);
        }
        cache.set(key, result);
        cacheBytes += result.dataUrl.length;
      }
      return result;
    })
    .finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}
