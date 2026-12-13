import { useCallback, useEffect, useState } from "react";
import { LoaderCircle, RefreshCw, X } from "lucide-react";
import { invoke, type AuditEntry } from "./webApi";

type Props = {
  onClose: () => void;
};

function detail(entry: AuditEntry): string {
  const parts: string[] = [];
  if (entry.paths?.length) parts.push(entry.paths.join("、"));
  if (entry.destination) parts.push(`→ ${entry.destination}`);
  if (entry.name) parts.push(entry.name);
  if (entry.target) parts.push(entry.target);
  if (entry.count) parts.push(`${entry.count} 项`);
  if (entry.error) parts.push(entry.error);
  if (entry.retryAfter) parts.push(`锁定 ${entry.retryAfter}s`);
  return parts.join(" ");
}

export default function AuditPanel({ onClose }: Props) {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setEntries(await invoke<AuditEntry[]>("audit_log", { limit: 200 }));
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="audit-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-heading">
          <h2>审计日志</h2>
          <div className="trash-head-actions">
            <button type="button" aria-label="刷新" onClick={() => void load()}>
              <RefreshCw size={15} />
            </button>
            <button type="button" aria-label="关闭" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </div>

        {error && <div className="form-error">{error}</div>}

        {loading ? (
          <div className="trash-empty">
            <LoaderCircle className="spin" size={18} />
            加载中…
          </div>
        ) : !entries.length ? (
          <div className="trash-empty">暂无记录</div>
        ) : (
          <div className="audit-list">
            {entries.map((entry, index) => (
              <div
                className={`audit-row ${entry.action === "error" || entry.result === "fail" ? "bad" : ""}`}
                key={`${entry.t}-${index}`}
              >
                <time>{new Date(entry.t).toLocaleString("zh-CN")}</time>
                <span className="audit-user">
                  {entry.user || "-"}
                  <small>{entry.ip || ""}</small>
                </span>
                <span className="audit-action">
                  {entry.action}
                  {entry.result ? ` · ${entry.result}` : ""}
                  {entry.status ? ` · ${entry.status}` : ""}
                </span>
                <span className="audit-detail" title={detail(entry)}>
                  {detail(entry)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
