import { memo, useId } from "react";
import { File, FileImage, FileText, Film, Music } from "lucide-react";
import type { Entry } from "./model";

/**
 * 文件夹图标用一整块 SVG 画（标签页和后片同一条轮廓，前盖同色系叠上去）。
 * 之前是 CSS 的 :before 主体 + :after 小片拼的，两块圆角/渐变不同，在手机上
 * 交界处会露缝，看起来像上面一小片跟下面主体割裂。整块 SVG 没有接缝。
 */
function FolderGlyph() {
  const rid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const body = `fd-body-${rid}`;
  const front = `fd-front-${rid}`;
  const shine = `fd-shine-${rid}`;
  return (
    <svg
      className="folder-glyph"
      viewBox="0 0 48 40"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={body} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--m-accent-2, #bca9ff)" />
          <stop offset="0.6" stopColor="var(--m-accent, #8f76f9)" />
          <stop offset="1" stopColor="var(--m-accent-deep, #7057e8)" />
        </linearGradient>
        <linearGradient id={front} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--m-accent, #a98cff)" />
          <stop offset="1" stopColor="var(--m-accent-deep, #6f55e8)" />
        </linearGradient>
        <linearGradient id={shine} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffffff" stopOpacity="0.35" />
          <stop offset="1" stopColor="#ffffff" stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* 后片：左上标签页与主体是一条连续轮廓，没有独立的小块 */}
      <path
        d="M4 32.5V9C4 6.2 6.2 4 9 4h7.8c1.3 0 2.5.6 3.3 1.7l2.1 2.7h16.6c2.8 0 5 2.2 5 5v19.1c0 2.9-2.3 5.2-5.2 5.2H9.2C6.3 37.7 4 35.4 4 32.5Z"
        fill={`url(#${body})`}
      />
      {/* 前盖：同色系，顶部圆角盖住后片下半段，形成文件夹前袋 */}
      <path
        d="M4 17.4c0-2.7 2.2-4.9 4.9-4.9h30c2.7 0 4.9 2.2 4.9 4.9v15.1c0 2.9-2.3 5.2-5.2 5.2H9.2C6.3 37.7 4 35.4 4 32.5V17.4Z"
        fill={`url(#${front})`}
      />
      {/* 前盖上沿的柔和高光 */}
      <rect
        x="8"
        y="14.2"
        width="32"
        height="6"
        rx="3"
        fill={`url(#${shine})`}
      />
    </svg>
  );
}

function FileIcon({
  entry,
  large = false,
}: {
  entry: Entry;
  large?: boolean;
}) {
  if (entry.isdir)
    return (
      <span className={`folder-icon ${large ? "large" : ""}`}>
        <FolderGlyph />
      </span>
    );
  const ext = entry.name.split(".").pop()?.toLowerCase();
  const Icon = ["png", "jpg", "jpeg", "webp", "svg"].includes(ext || "")
    ? FileImage
    : ["mp4", "mkv", "mov"].includes(ext || "")
      ? Film
      : ["mp3", "flac", "wav"].includes(ext || "")
        ? Music
        : ["pdf", "md", "txt", "docx"].includes(ext || "")
          ? FileText
          : File;
  return (
    <span className={`file-icon ${ext} ${large ? "large" : ""}`}>
      <Icon size={large ? 34 : 21} strokeWidth={1.5} />
      {large && <small>{ext?.toUpperCase()}</small>}
    </span>
  );
}

export default memo(FileIcon);
