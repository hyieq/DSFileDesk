import { createPortal } from "react-dom";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  X,
  ZoomIn,
  ZoomOut,
  RotateCw,
  Maximize,
  LoaderCircle,
  ImageOff,
} from "lucide-react";
import { size as formatSize, type Entry } from "./model";
import useIsMobile from "./useIsMobile";
import { getMedia, type MediaResult } from "./media";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 5;

export default function ImageViewer({
  id,
  files,
  initialPath,
  onClose,
  resolve,
}: {
  id: string;
  files: Entry[];
  initialPath: string;
  onClose: () => void;
  /** 自定义取图方式；相册用它给 2K 预览直链，默认走 load_media */
  resolve?: (entry: Entry) => Promise<MediaResult>;
}) {
  const [index, setIndex] = useState(
    Math.max(
      0,
      files.findIndex((e) => e.path === initialPath),
    ),
  );
  const [media, setMedia] = useState<MediaResult | null>(null);
  const [error, setError] = useState("");
  const mobile = useIsMobile();
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [natural, setNatural] = useState({ w: 0, h: 0 });
  const [retry, setRetry] = useState(0);
  const [viewport, setViewport] = useState(() => ({
    w: window.innerWidth,
    h: window.innerHeight,
  }));
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(
    null,
  );
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const entry = files[index];

  const reset = () => {
    setZoom(1);
    setRotation(0);
    setPan({ x: 0, y: 0 });
  };
  const change = (delta: number) =>
    setIndex((i) => Math.max(0, Math.min(files.length - 1, i + delta)));

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    root.current?.focus();
    const onResize = () =>
      setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      previous?.focus();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    setMedia(null);
    setError("");
    reset();
    const load = resolve
      ? () => resolve(entry)
      : () => getMedia(id, entry, true);
    load()
      .then((result) => {
        if (!disposed) setMedia(result);
      })
      .catch((e) => {
        if (!disposed) setError(String(e));
      });
    return () => {
      disposed = true;
    };
  }, [id, entry.path, retry, resolve]);

  /* 键盘：Esc 关闭、方向键切换、加减缩放、0 复位 */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const key = event.key;
      if (key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (key === "ArrowRight") {
        event.preventDefault();
        setIndex((i) => Math.min(files.length - 1, i + 1));
      } else if (key === "ArrowLeft") {
        event.preventDefault();
        setIndex((i) => Math.max(0, i - 1));
      } else if (key === "+" || key === "=") {
        event.preventDefault();
        setZoom((z) => Math.min(MAX_ZOOM, z + 0.25));
      } else if (key === "-") {
        event.preventDefault();
        setZoom((z) => Math.max(MIN_ZOOM, z - 0.25));
      } else if (key === "0") {
        event.preventDefault();
        setZoom(1);
        setRotation(0);
        setPan({ x: 0, y: 0 });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [files.length, onClose]);

  /* 弹窗尺寸跟随图片比例：小图小窗，大图按屏幕留白收缩 */
  const box = useMemo(() => {
    const maxWidth = Math.min(Math.max(Math.round(viewport.w - 88), 320), 1200);
    const maxHeight = Math.max(Math.round(viewport.h - 156), 240);
    const source = natural.w && natural.h ? natural : { w: 960, h: 640 };
    const turned = rotation % 180 !== 0;
    const w = turned ? source.h : source.w;
    const h = turned ? source.w : source.h;
    const scale = Math.min(1, maxWidth / w, maxHeight / h);
    /* 窄图也留出标题栏所需宽度，图片始终居中 */
    const width = Math.max(Math.min(420, maxWidth), Math.round(w * scale));
    return { width, height: Math.max(1, Math.round(h * scale)) };
  }, [natural, rotation, viewport]);

  /* 焦点锁在弹窗内，Tab / Shift+Tab 循环 */
  function keydown(e: React.KeyboardEvent) {
    if (e.key !== "Tab") return;
    const controls = Array.from(
      root.current?.querySelectorAll<HTMLButtonElement>(
        "button:not(:disabled)",
      ) || [],
    );
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (
      e.shiftKey &&
      (document.activeElement === first ||
        document.activeElement === root.current)
    ) {
      e.preventDefault();
      last?.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first?.focus();
    }
  }

  const meta = [
    `${index + 1} / ${files.length}`,
    natural.w && natural.h ? `${natural.w} × ${natural.h}` : "",
    formatSize(entry.additional?.size),
    media ? (media.original ? "原图" : "预览") : "",
  ]
    .filter(Boolean)
    .join(" · ");

  /* 渲染到 body：相册页有自己的层叠上下文，留在里面会被底部 Tab 压住 */
  return createPortal(
    <div
      className={`media-modal${mobile ? " m-viewer" : ""}`}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="media-dialog photo-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`查看 ${entry.name}`}
        style={{ width: box.width }}
        ref={root}
        tabIndex={-1}
        onKeyDown={keydown}
      >
        <header className="media-head">
          <div className="media-title">
            <strong title={entry.name}>{entry.name}</strong>
            <small>{meta}</small>
          </div>
          <div className="photo-tools">
            <button
              className="media-action"
              title="缩小 (-)"
              disabled={!media || zoom <= MIN_ZOOM}
              onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z - 0.25))}
            >
              <ZoomOut size={17} />
            </button>
            <span>{Math.round(zoom * 100)}%</span>
            <button
              className="media-action"
              title="放大 (+)"
              disabled={!media || zoom >= MAX_ZOOM}
              onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z + 0.25))}
            >
              <ZoomIn size={17} />
            </button>
            <i />
            <button
              className="media-action"
              title="适应窗口 (0)"
              disabled={!media}
              onClick={reset}
            >
              <Maximize size={17} />
            </button>
            <button
              className="media-action"
              title="向右旋转"
              disabled={!media}
              onClick={() => {
                setRotation((r) => (r + 90) % 360);
                setPan({ x: 0, y: 0 });
              }}
            >
              <RotateCw size={17} />
            </button>
          </div>
          <button
            className="media-action photo-close"
            title="关闭 (Esc)"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>
        <div
          className={`media-stage photo-stage ${zoom > 1 ? "zoomed" : ""}`}
          style={{ height: box.height }}
          onWheel={(e) =>
            setZoom((z) =>
              Math.max(
                MIN_ZOOM,
                Math.min(MAX_ZOOM, z + (e.deltaY < 0 ? 0.15 : -0.15)),
              ),
            )
          }
          onDoubleClick={() => {
            setZoom((z) => (z === 1 ? 2 : 1));
            setPan({ x: 0, y: 0 });
          }}
          onPointerDown={(e) => {
            if (e.button !== 0 || !media) return;
            if (zoom <= 1) {
              /* 未放大时把横向拖拽识别为翻页 */
              swipe.current = { x: e.clientX, y: e.clientY };
              return;
            }
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
          }}
          onPointerMove={(e) => {
            if (drag.current)
              setPan({
                x: drag.current.px + e.clientX - drag.current.x,
                y: drag.current.py + e.clientY - drag.current.y,
              });
          }}
          onPointerUp={(e) => {
            drag.current = null;
            const start = swipe.current;
            swipe.current = null;
            if (!start) return;
            const dx = e.clientX - start.x;
            const dy = e.clientY - start.y;
            if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4)
              change(dx < 0 ? 1 : -1);
          }}
          onPointerCancel={() => {
            drag.current = null;
            swipe.current = null;
          }}
        >
          {media ? (
            <>
              <img
                key={entry.path}
                src={media.dataUrl}
                alt={entry.name}
                draggable={false}
                style={{
                  transform: `translate(${pan.x}px,${pan.y}px) rotate(${rotation}deg) scale(${zoom})`,
                }}
                onLoad={(e) =>
                  setNatural({
                    w: e.currentTarget.naturalWidth,
                    h: e.currentTarget.naturalHeight,
                  })
                }
                onError={() => {
                  setMedia(null);
                  setError(
                    "浏览器不支持此图片编码，请下载后使用本地图片应用打开。",
                  );
                }}
              />
              {index > 0 && (
                <button
                  className="photo-nav previous"
                  title="上一张 (←)"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => change(-1)}
                >
                  <ChevronLeft size={22} />
                </button>
              )}
              {index < files.length - 1 && (
                <button
                  className="photo-nav next"
                  title="下一张 (→)"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => change(1)}
                >
                  <ChevronRight size={22} />
                </button>
              )}
            </>
          ) : error ? (
            <div className="viewer-empty">
              <ImageOff size={34} />
              <h3>暂时无法预览</h3>
              <p>{error}</p>
              <button onClick={() => setRetry((r) => r + 1)}>重新加载</button>
            </div>
          ) : (
            <div className="viewer-empty">
              <LoaderCircle className="spin" size={28} />
              <p>正在读取图片…</p>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
