import { memo, useEffect, useRef, useState } from "react";
import { Play, ImageOff } from "lucide-react";
import type { Entry } from "./model";
import { mediaKind, videoFrame } from "./media";
import FileIcon from "./FileIcon";

/** 缩略图全局并发上限：同时最多 8 个请求在飞。 */
const MAX_PARALLEL = 8;
let running = 0;
const waiting: Array<() => void> = [];

function limit<T>(task: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = () => {
      running++;
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        running--;
        waiting.shift()?.();
      };
      task()
        .then(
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
    if (running < MAX_PARALLEL) start();
    else waiting.push(start);
  });
}

class Cancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

/** 用 Image 对象预加载，让并发上限作用在真实字节流上。 */
function loadImage(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve(url);
    image.onerror = () => reject(new Error("无法解码此缩略图"));
    image.src = url;
  });
}

type Result = { src: string; error: string };

function MediaThumbnail({
  entry,
  large,
  thumb,
  width = 360,
}: {
  entry: Entry;
  large: boolean;
  thumb: boolean;
  width?: number;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const visibleRef = useRef(false);
  const [visible, setVisible] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const kind = mediaKind(entry);
  const stamp = entry.additional?.time?.mtime || 0;
  const query = `path=${encodeURIComponent(entry.path)}&v=${stamp}`;
  const thumbUrl = `/api/fs/thumb?${query}&w=${width}`;
  const rawUrl = `/api/fs/raw?${query}`;

  /* 只有真正出现在视口里的条目才允许发请求；滚出视口立即作废。 */
  useEffect(() => {
    if (!thumb || !kind) return;
    const node = ref.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (items) => {
        const inside = items.some((item) => item.isIntersecting);
        if (inside === visibleRef.current) return;
        visibleRef.current = inside;
        setVisible(inside);
      },
      { rootMargin: "0px", threshold: 0 },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      visibleRef.current = false;
    };
  }, [kind, thumb]);

  useEffect(() => {
    if (!thumb || !kind || !visible || result) return;
    let alive = true;
    void limit(async () => {
      if (!visibleRef.current) throw new Cancelled();
      try {
        return await loadImage(thumbUrl);
      } catch {
        if (!visibleRef.current) throw new Cancelled();
        // 服务端缺少解码能力或格式特殊：视频退回浏览器抓帧，图片退回原图
        return kind === "video" ? await videoFrame(rawUrl) : await loadImage(rawUrl);
      }
    })
      .then((src) => {
        if (alive) setResult({ src, error: "" });
      })
      .catch((error) => {
        if (!alive || error instanceof Cancelled) return;
        setResult({ src: "", error: String(error?.message || error) });
      });
    return () => {
      alive = false;
    };
  }, [thumb, kind, visible, result, thumbUrl, rawUrl]);

  if (!kind || !thumb) return <FileIcon entry={entry} large={large} />;

  const src = result?.src || "";
  const error = result?.error || "";
  const pending = visible && !result;

  return (
    <span
      ref={ref}
      className={`media-thumbnail ${large ? "large" : ""} ${pending ? "loading" : ""}`}
      title={
        error
          ? kind === "video"
            ? "此视频格式无法生成封面"
            : error
          : kind === "video"
            ? "视频"
            : "图片"
      }
    >
      {src ? (
        <img
          src={src}
          alt=""
          draggable={false}
          decoding="async"
          onError={() => setResult({ src: "", error: "无法解码此缩略图" })}
        />
      ) : error ? (
        kind === "video" ? (
          <Play size={large ? 22 : 12} strokeWidth={1.5} />
        ) : (
          <>
            <ImageOff size={large ? 26 : 18} />
            {large && <small>无法预览</small>}
          </>
        )
      ) : (
        <FileIcon entry={entry} large={large} />
      )}
      {kind === "video" && (
        <span className="video-badge">
          <Play size={large ? 13 : 8} fill="currentColor" />
          {large && "视频"}
        </span>
      )}
    </span>
  );
}

export default memo(MediaThumbnail);
