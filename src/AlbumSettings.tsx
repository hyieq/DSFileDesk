import { useCallback, useEffect, useState } from "react";
import {
  FolderOpen,
  LoaderCircle,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import AlbumDirPicker from "./AlbumDirPicker";
import {
  albumClearCache,
  albumConfig,
  albumGenerate,
  albumPause,
  albumSaveConfig,
  albumScan,
  albumStatus,
  type AlbumConfig,
  type AlbumStatus,
} from "./albumApi";

function formatBytes(bytes: number) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const power = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024)),
  );
  const value = bytes / 1024 ** power;
  return `${value.toFixed(power ? 1 : 0)} ${units[power]}`;
}

export default function AlbumSettings({ onClose }: { onClose?: () => void }) {
  const [status, setStatus] = useState<AlbumStatus | null>(null);
  const [config, setConfig] = useState<AlbumConfig | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [browsing, setBrowsing] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [state, current] = await Promise.all([
        albumStatus(),
        albumConfig(),
      ]);
      setStatus(state);
      setConfig(current);
    } catch (error) {
      setMessage(String(error));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /* 扫描或预生成在跑时轮询进度 */
  useEffect(() => {
    if (!status?.scan.running && !status?.generate.running) return;
    const timer = window.setInterval(() => void refresh(), 1500);
    return () => window.clearInterval(timer);
  }, [status?.scan.running, status?.generate.running, refresh]);

  const save = async (patch: Partial<AlbumConfig>) => {
    setBusy(true);
    setMessage("");
    try {
      await albumSaveConfig(patch);
      await refresh();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  const run = async (action: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    setMessage("");
    try {
      await action();
      setMessage(ok);
      await refresh();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  /**
   * 扫描 → 扫完自动接预生成。
   * 手动点扫描的人，多半就是刚丢进一批新照片想快点看到缩略图，
   * 让他再点一次"预生成"没必要。
   */
  const scanThenGenerate = async () => {
    setBusy(true);
    setMessage("扫描已在后台开始");
    try {
      await albumScan();
      await refresh();
      /* 轮询到扫描结束，再自动触发预生成 */
      const waitIdle = async () => {
        for (let i = 0; i < 2400; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          const state = await albumStatus();
          if (!state.scan.running) return state;
        }
        return null;
      };
      const state = await waitIdle();
      await refresh();
      if (!state) return setMessage("扫描仍在进行，完成后再点预生成");
      if (state.scan.skipped.length)
        setMessage(
          `扫描完成，${state.scan.skipped.length} 个目录不可访问已跳过`,
        );
      else
        setMessage(`扫描完成，共 ${state.indexed.toLocaleString("zh-CN")} 项`);
      if (!state.generate.running && state.indexed) {
        await albumGenerate();
        await refresh();
        setMessage((prev) => `${prev} · 正在补齐缩略图`);
      }
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  const roots = config?.roots || [];
  const scan = status?.scan;
  const gen = status?.generate;
  /* 旧后端按两档缓存计数；平滑升级时也能按媒体数正确显示，无需重启正在跑的任务。 */
  const legacyCacheTasks = !!gen?.running && gen.unit !== "media";
  const genUnitDivisor = legacyCacheTasks ? 2 : 1;
  const genProcessed = Math.min(
    gen?.total || 0,
    Math.round(
      ((gen?.done || 0) + (gen?.cached || 0) + (gen?.failed || 0)) /
        genUnitDivisor,
    ),
  );
  const genTotal = (gen?.total || 0) / genUnitDivisor;
  const genFailed = Math.round((gen?.failed || 0) / genUnitDivisor);

  return (
    <div className="album-settings">
      <header className="album-settings-head">
        <b>相册设置</b>
        {onClose && (
          <button aria-label="关闭" onClick={onClose}>
            <X size={18} />
          </button>
        )}
      </header>

      <div className="album-settings-body">
        <label className="album-switch">
          <input
            type="checkbox"
            checked={!!config?.enabled}
            onChange={(event) => void save({ enabled: event.target.checked })}
          />
          <span>启用相册</span>
        </label>

        <div className="album-label">相册目录</div>
        {roots.length ? (
          <ul className="album-roots">
            {roots.map((root) => (
              <li key={root}>
                <span title={root}>{root}</span>
                <button
                  aria-label={`移除 ${root}`}
                  onClick={() =>
                    void save({ roots: roots.filter((item) => item !== root) })
                  }
                >
                  <Trash2 size={15} />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="album-hint">
            还没有目录。可以点下面的「浏览」直接选，路径会自动填对。
          </p>
        )}

        <div className="album-add">
          <input
            value={draft}
            placeholder="/LanqiaoGallery"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && draft.trim()) {
                void save({ roots: [...roots, draft.trim()] });
                setDraft("");
              }
            }}
          />
          <button
            disabled={!draft.trim() || busy}
            onClick={() => {
              void save({ roots: [...roots, draft.trim()] });
              setDraft("");
            }}
          >
            <Plus size={16} />
            添加
          </button>
        </div>
        <button
          className="album-browse-entry"
          onClick={() => setBrowsing(true)}
        >
          <FolderOpen size={16} />
          浏览目录（推荐）
        </button>
        <p className="album-hint">
          路径从服务端挂载根算起：容器里的 <code>/mnt/LanqiaoGallery</code>{" "}
          要写成 <code>/LanqiaoGallery</code>。
        </p>

        <label className="album-switch">
          <input
            type="checkbox"
            checked={config?.includeVideo !== false}
            onChange={(event) =>
              void save({ includeVideo: event.target.checked })
            }
          />
          <span>包含视频</span>
        </label>

        <div className="album-label">自动扫描</div>
        <div className="album-select">
          {[
            [0, "只手动"],
            [6, "每 6 小时"],
            [12, "每 12 小时"],
            [24, "每天"],
            [72, "每 3 天"],
          ].map(([hours, label]) => (
            <button
              key={hours}
              className={(config?.autoScanHours || 0) === hours ? "on" : ""}
              disabled={busy}
              onClick={() => void save({ autoScanHours: Number(hours) })}
            >
              {label}
            </button>
          ))}
        </div>
        <p className="album-hint">
          自动扫描会顺带补齐新照片的缩略图。目录暂时没挂上时会跳过，不会清掉已有索引。
        </p>

        <div className="album-label">状态</div>
        <div className="album-stats">
          <div>
            <span>已索引</span>
            <b>{(status?.indexed || 0).toLocaleString("zh-CN")}</b>
          </div>
          <div>
            <span>照片 / 视频</span>
            <b>
              {status?.images || 0} / {status?.videos || 0}
            </b>
          </div>
          <div>
            <span>缓存占用</span>
            <b>{formatBytes(status?.cache.bytes || 0)}</b>
            {!!status?.cache.bytes && (
              <em>
                {formatBytes(status.cache.thumbBytes || 0)} 缩略图 ·{" "}
                {formatBytes(status.cache.previewBytes || 0)} 预览
              </em>
            )}
          </div>
        </div>
        {status?.tools.exifr === false && (
          <p className="album-warn">
            服务端没有装 exifr，拍摄时间会退回到文件名或文件修改时间。
          </p>
        )}
        {!!scan?.skipped?.length && (
          <p className="album-warn">
            这些目录这次没扫到（卷没挂上或权限不足），里面的照片已保留：
            {scan.skipped.join("、")}
          </p>
        )}
        {!!status?.unsupported.count && (
          <p className="album-warn">
            有 {status.unsupported.count} 个文件缩略图生成不了
            {status.unsupported.samples[0]
              ? `（如 ${status.unsupported.samples[0].path.split("/").pop()}）`
              : ""}
            ，相册里会显示格式占位。常见原因是 RAW/HEIC 缺少解码器。
          </p>
        )}

        {scan?.running && (
          <p className="album-progress">
            <LoaderCircle className="spin" size={15} />
            扫描中：已看 {scan.scanned} 个文件，新增 {scan.added}
          </p>
        )}
        {scan?.error && <p className="album-warn">扫描出错：{scan.error}</p>}
        {gen?.running && (
          <div className="album-progress">
            <LoaderCircle className="spin" size={15} />
            <span>
              预生成 {genProcessed.toLocaleString("zh-CN")} /{" "}
              {genTotal.toLocaleString("zh-CN")} 项
              {genFailed ? ` · 失败 ${genFailed}` : ""}
            </span>
            <i
              style={{
                width: `${genTotal ? (genProcessed / genTotal) * 100 : 0}%`,
              }}
            />
          </div>
        )}
        <p className="album-hint">
          每项生成缩略图和 2K 预览，进度按照片/视频计数，不重复计算两档缓存。
        </p>
        {gen?.stopped === "quota" && (
          <p className="album-warn">缓存已到容量上限，预生成自动停止。</p>
        )}

        <div className="album-actions">
          <button
            disabled={busy || !roots.length}
            onClick={() => void scanThenGenerate()}
          >
            <RefreshCw size={16} />
            开始扫描
          </button>
          {gen?.running ? (
            <button
              disabled={busy}
              onClick={() =>
                void run(
                  () => albumPause(!gen.paused),
                  gen.paused ? "预生成将继续，已有缓存不会重做" : "已暂停",
                )
              }
            >
              {gen.paused ? <Play size={16} /> : <Pause size={16} />}
              {gen.paused ? "继续预生成" : "暂停预生成"}
            </button>
          ) : (
            <button
              disabled={busy || !status?.indexed}
              onClick={() => void run(albumGenerate, "预生成已在后台开始")}
            >
              <Play size={16} />
              预生成缩略图
            </button>
          )}
          <button
            disabled={busy || !status?.cache.bytes}
            onClick={() => void run(albumClearCache, "缓存已清空")}
          >
            <Trash2 size={16} />
            清空缓存
          </button>
        </div>

        {message && <p className="album-message">{message}</p>}
      </div>

      {browsing && (
        <AlbumDirPicker
          onClose={() => setBrowsing(false)}
          onPick={(picked) => {
            setBrowsing(false);
            if (roots.includes(picked)) {
              setMessage("这个目录已经在列表里了");
              return;
            }
            void save({ roots: [...roots, picked] });
          }}
        />
      )}
    </div>
  );
}
