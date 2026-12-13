import { memo } from "react";
import { Grip } from "lucide-react";
import { size, type Entry } from "./model";
import MediaThumbnail from "./MediaThumbnail";
import FileIcon from "./FileIcon";
import { mediaKind } from "./media";

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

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
}: Props) {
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
        onSelect(entry, index, event);
      }}
      onDoubleClick={() => onOpen(entry)}
      onContextMenu={(event) => onMenu(entry, event)}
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
