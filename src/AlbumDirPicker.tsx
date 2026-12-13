import { useCallback, useEffect, useState } from "react";
import { ChevronLeft, Folder, Images, LoaderCircle, X } from "lucide-react";
import { albumBrowse, type AlbumBrowse, type AlbumDirEntry } from "./albumApi";

/**
 * 相册目录选择器。
 *
 * 存在的理由：用户照抄宿主机路径（/vol1/1000/照片）或者带上容器挂载前缀
 * （/mnt/LanqiaoGallery）都会失败，而错误提示再清楚也不如直接点选。
 * 这里只列服务端视角的目录，路径天然是对的。
 */
export default function AlbumDirPicker({
  onPick,
  onClose,
}: {
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const [path, setPath] = useState("/");
  const [data, setData] = useState<AlbumBrowse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async (target: string) => {
    setLoading(true);
    try {
      const result = await albumBrowse(target);
      setData(result);
      setPath(result.path);
      setError("");
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load("/");
  }, [load]);

  const pick = (entry: AlbumDirEntry) => onPick(entry.path);

  return (
    <div className="album-picker">
      <header className="album-picker-head">
        <button
          aria-label="返回上级"
          disabled={!data?.parent && path === "/"}
          onClick={() => void load(data?.parent || "/")}
        >
          <ChevronLeft size={18} />
        </button>
        <div>
          <b>{path === "/" ? "挂载根目录" : path}</b>
          <span>
            {data ? `服务端从这里算起 · ${data.mount}` : "加载中"}
          </span>
        </div>
        <button aria-label="关闭" onClick={onClose}>
          <X size={18} />
        </button>
      </header>

      <div className="album-picker-body">
        {loading && (
          <p className="album-hint">
            <LoaderCircle className="spin" size={15} /> 读取中…
          </p>
        )}
        {error && <p className="album-warn">{error}</p>}

        {!loading && data && (
          <>
            {data.media > 0 && (
              <button className="album-picker-here" onClick={() => onPick(path)}>
                <Images size={16} />
                就用这个目录（这层有 {data.media} 个照片/视频）
              </button>
            )}
            {data.dirs.length === 0 && (
              <p className="album-hint">这层没有子目录。</p>
            )}
            <ul className="album-picker-list">
              {data.dirs.map((entry) => (
                <li key={entry.path}>
                  <button onClick={() => void load(entry.path)}>
                    <Folder size={17} />
                    <span>{entry.name}</span>
                    {entry.media > 0 ? (
                      <i>{entry.media} 个媒体</i>
                    ) : (
                      <i className="dim">{entry.entries} 项</i>
                    )}
                  </button>
                  <button
                    className="pick"
                    aria-label={`选择 ${entry.path}`}
                    onClick={() => pick(entry)}
                  >
                    选它
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
