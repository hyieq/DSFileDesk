import { useCallback, useEffect, useState } from "react";
import { LoaderCircle, RotateCcw, Trash2, X } from "lucide-react";
import { invoke, type TrashItem } from "./webApi";
import { size } from "./model";

type Props = {
  admin: boolean;
  onClose: () => void;
  onChanged: () => void;
  toast: (message: string) => void;
};

export default function TrashPanel({
  admin,
  onClose,
  onChanged,
  toast,
}: Props) {
  const [items, setItems] = useState<TrashItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setItems(await invoke<TrashItem[]>("trash_list"));
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(key: string, fn: () => Promise<unknown>, done: string) {
    if (busy) return;
    setBusy(key);
    setError("");
    try {
      await fn();
      toast(done);
      await load();
      onChanged();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="trash-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-heading">
          <h2>回收站</h2>
          <div className="trash-head-actions">
            {admin && !!items.length && (
              <button
                type="button"
                className="danger-text"
                disabled={!!busy}
                onClick={() =>
                  void run(
                    "all",
                    () => invoke("trash_purge", { all: true }),
                    "回收站已清空",
                  )
                }
              >
                <Trash2 size={14} />
                清空
              </button>
            )}
            <button type="button" aria-label="关闭" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </div>

        <p className="trash-hint">
          删除的项目会先移到这里，保留 30 天后自动清理；还原时放回原位置。
        </p>

        {error && <div className="form-error">{error}</div>}

        {loading ? (
          <div className="trash-empty">
            <LoaderCircle className="spin" size={18} />
            加载中…
          </div>
        ) : !items.length ? (
          <div className="trash-empty">回收站是空的</div>
        ) : (
          <div className="trash-list">
            {items.map((item) => (
              <div className="trash-row" key={item.id}>
                <div className="trash-info">
                  <strong title={item.name}>{item.name}</strong>
                  <small title={item.original}>
                    {item.isdir ? "文件夹" : size(item.size)} · {item.original}
                  </small>
                  <small>
                    {item.deletedBy} 删除于{" "}
                    {new Date(item.deletedAt).toLocaleString("zh-CN")}
                  </small>
                </div>
                <button
                  type="button"
                  title="还原到原位置"
                  disabled={!!busy || !item.canManage}
                  onClick={() =>
                    void run(
                      item.id,
                      () => invoke("trash_restore", { id: item.id }),
                      `已还原：${item.name}`,
                    )
                  }
                >
                  <RotateCcw size={15} />
                </button>
                <button
                  type="button"
                  title={item.canManage ? "彻底删除" : "只能清理自己删除的项目"}
                  disabled={!!busy || !item.canManage}
                  onClick={() =>
                    void run(
                      item.id,
                      () => invoke("trash_purge", { ids: [item.id] }),
                      `已彻底删除：${item.name}`,
                    )
                  }
                >
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
