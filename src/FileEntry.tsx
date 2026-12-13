import { memo, useRef } from "react";
import { Grip } from "lucide-react";
import { size, type Entry } from "./model";
import MediaThumbnail from "./MediaThumbnail";
import FileIcon from "./FileIcon";
import { mediaKind } from "./media";

const LONG_PRESS_MS = 450;
/* 手指抖动容差（px，欧氏距离） */
const MOVE_TOLERANCE = 14;

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/* 手机副行只有一行，放不下完整日期，改用相对时间 */
function shortTime(seconds?: number) {
  if (!seconds) return "";
  const at = new Date(seconds * 1000);
  const now = new Date();
  const dayStart = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((dayStart(now) - dayStart(at)) / 86_400_000);
  if (days === 0)
    return `今天 ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  if (days === 1) return "昨天";
  if (at.getFullYear() === now.getFullYear())
    return `${at.getMonth() + 1}月${at.getDate()}日`;
  return `${at.getFullYear()}/${at.getMonth() + 1}`;
}

type Props = {
  id: string;
  entry: Entry;
  index: number;
  grid: boolean;
  thumb: boolean;
  thumbWidth: number;
  prepared: boolean;
  mediaRevision: number;
  onOpen: (entry: Entry) => void;
  onSelect: (entry: Entry, index: number, event: React.MouseEvent) => void;
  onMenu: (entry: Entry, event: React.MouseEvent) => void;
  onPrepare: (entry: Entry, event: React.PointerEvent) => void;
  /* 触屏：单击打开、长按进多选 */
  touch?: boolean;
  selecting?: boolean;
  onTap?: (entry: Entry) => void;
  onLongPress?: (entry: Entry) => void;
};

function FileEntry({
  id,
  entry,
  index,
  grid,
  thumb,
  thumbWidth,
  prepared,
  mediaRevision,
  onOpen,
  onSelect,
  onMenu,
  onPrepare,
  touch,
  onTap,
  onLongPress,
}: Props) {
  const timer = useRef(0);
  const fired = useRef(false);
  const pressedAt = useRef(0);
  const origin = useRef({ x: 0, y: 0 });
  const stop = () => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = 0;
    }
  };
  /* 手指按下时必然有 1~2px 抖动，容差内不取消，否则长按永远等不到 450ms */
  const startPress = (x: number, y: number) => {
    fired.current = false;
    stop();
    origin.current = { x, y };
    timer.current = window.setTimeout(() => {
      timer.current = 0;
      fired.current = true;
      pressedAt.current = Date.now();
      onLongPress?.(entry);
    }, LONG_PRESS_MS);
  };
  const movePress = (x: number, y: number) => {
    if (!timer.current) return;
    const dx = x - origin.current.x;
    const dy = y - origin.current.y;
    if (dx * dx + dy * dy > MOVE_TOLERANCE * MOVE_TOLERANCE) stop();
  };
  const sub = entry.isdir
    ? "文件夹"
    : [size(entry.additional?.size), shortTime(entry.additional?.time?.mtime)]
        .filter(Boolean)
        .join(" · ");

  return (
    <div
      data-file-path={entry.path}
      role="button"
      tabIndex={0}
      aria-label={entry.name}
      aria-selected={false}
      className="file-entry"
      onClick={(event) => {
        event.stopPropagation();
        if (!touch) {
          onSelect(entry, index, event);
          return;
        }
        if (fired.current) {
          fired.current = false;
          /* 长按刚结束的那一次 click 要吞掉；之后的点击正常放行 */
          if (Date.now() - pressedAt.current < 900) return;
        }
        onTap?.(entry);
      }}
      onDoubleClick={() => {
        if (!touch) onOpen(entry);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        if (touch) return;
        onMenu(entry, event);
      }}
      onTouchStart={(event) => {
        if (!touch) return;
        if (event.touches.length !== 1) {
          stop();
          return;
        }
        startPress(event.touches[0].clientX, event.touches[0].clientY);
      }}
      onTouchMove={(event) => {
        if (!touch) return;
        const point = event.touches[0];
        if (point) movePress(point.clientX, point.clientY);
      }}
      onTouchEnd={() => {
        if (!touch) return;
        stop();
      }}
      onTouchCancel={() => {
        if (!touch) return;
        stop();
        fired.current = false;
      }}
      onPointerDown={(event) => {
        /* 手指走 touch 通道：WebView 长按会打断 pointer 序列，touch 更可靠 */
        if (!touch || event.pointerType === "touch") return;
        startPress(event.clientX, event.clientY);
      }}
      onPointerMove={(event) => {
        if (!touch || event.pointerType === "touch") return;
        movePress(event.clientX, event.clientY);
      }}
      onPointerUp={(event) => {
        if (!touch || event.pointerType === "touch") return;
        stop();
      }}
      onPointerCancel={() => {
        stop();
        fired.current = false;
      }}
      onPointerLeave={(event) => {
        if (!touch || event.pointerType === "touch") return;
        stop();
      }}
    >
      <span className="selection-check" />
      {thumb && mediaKind(entry) ? (
        <MediaThumbnail
          key={`${id}:${entry.path}:${mediaRevision}`}
          entry={entry}
          large={grid}
          thumb
          width={thumbWidth}
        />
      ) : (
        <FileIcon entry={entry} large={grid} />
      )}
      <span className="file-name" title={entry.name}>
        {entry.name}
      </span>
      {grid ? (
        <span className="file-meta">
          {entry.isdir ? "文件夹" : size(entry.additional?.size)}
        </span>
      ) : (
        <>
          <span className="file-sub">{sub}</span>
          <span className="file-date">
            {entry.additional?.time?.mtime
              ? dateFormat.format(entry.additional.time.mtime * 1000)
              : "—"}
          </span>
          <span className="file-type">
            {entry.isdir
              ? "文件夹"
              : entry.name.split(".").pop()?.toUpperCase() + " 文件"}
          </span>
          <span className="file-size">
            {entry.isdir ? "—" : size(entry.additional?.size)}
          </span>
        </>
      )}
      {prepared && (
        <button
          className="drag-ready"
          title="按住并拖到资源管理器"
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.stopPropagation();
            onPrepare(entry, event);
          }}
        >
          <Grip size={16} />
        </button>
      )}
    </div>
  );
}

export default memo(FileEntry);
