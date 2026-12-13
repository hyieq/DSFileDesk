import { useCallback, useEffect, useRef, useState } from "react";
import { Maximize2, Minimize2, X } from "lucide-react";
import { size as formatSize, type Entry } from "./model";

export default function VideoViewer({
  id,
  entry,
  onClose,
}: {
  id: string;
  entry: Entry;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [failed, setFailed] = useState(false);
  const src = `/api/video?id=${encodeURIComponent(id)}&path=${encodeURIComponent(entry.path)}`;
  const ext = entry.name.split(".").pop()?.toUpperCase() || "";

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => previous?.focus();
  }, []);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (document.fullscreenElement) void document.exitFullscreen();
        else onClose();
      }
    };
    const sync = () => setFullscreen(!!document.fullscreenElement);
    window.addEventListener("keydown", key);
    document.addEventListener("fullscreenchange", sync);
    return () => {
      window.removeEventListener("keydown", key);
      document.removeEventListener("fullscreenchange", sync);
    };
  }, [onClose]);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void dialog.current?.requestFullscreen?.();
  }, []);

  return (
    <div
      className="media-modal"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={`media-dialog video-dialog ${fullscreen ? "is-fullscreen" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={`播放 ${entry.name}`}
        ref={dialog}
        tabIndex={-1}
      >
        <header className="media-head">
          <div className="media-title">
            <strong title={entry.name}>{entry.name}</strong>
            <small>
              {ext} · {formatSize(entry.additional?.size)}
            </small>
          </div>
          <button
            className="media-action"
            title={fullscreen ? "退出全屏" : "全屏"}
            onClick={toggleFullscreen}
          >
            {fullscreen ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
          </button>
          <button className="media-action" title="关闭 Esc" onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        <div className="video-stage">
          {failed ? (
            <p>
              浏览器无法播放此视频格式
              <span>可下载后用本地播放器打开</span>
            </p>
          ) : (
            <video
              src={src}
              controls
              autoPlay
              playsInline
              preload="metadata"
              onError={() => setFailed(true)}
            >
              浏览器无法播放此视频格式。
            </video>
          )}
        </div>
      </div>
    </div>
  );
}
