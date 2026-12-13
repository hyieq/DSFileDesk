import { memo } from "react";
import { File, FileImage, FileText, Film, Music } from "lucide-react";
import type { Entry } from "./model";

function FileIcon({
  entry,
  large = false,
}: {
  entry: Entry;
  large?: boolean;
}) {
  if (entry.isdir)
    return <span className={`folder-icon ${large ? "large" : ""}`} />;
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
