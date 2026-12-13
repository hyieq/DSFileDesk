import { useEffect, useState } from "react";
import {
  KeyRound,
  LoaderCircle,
  LogOut,
  ShieldCheck,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import { invoke, type WebUser } from "./webApi";

type Props = {
  user: WebUser | null;
  needsSetup: boolean;
  onClose: () => void;
  onSession: () => Promise<void> | void;
  toast: (message: string) => void;
};

export default function AccountPanel({
  user,
  needsSetup,
  onClose,
  onSession,
  toast,
}: Props) {
  const [username, setUsername] = useState(user?.username || "");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [newUser, setNewUser] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [users, setUsers] = useState<WebUser[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!user?.admin) return;
    void invoke<WebUser[]>("list_users")
      .then(setUsers)
      .catch(() => {});
  }, [user]);

  async function run(fn: () => Promise<unknown>, done?: () => void) {
    setBusy(true);
    setError("");
    try {
      await fn();
      done?.();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  }

  const signIn = (event: React.FormEvent) => {
    event.preventDefault();
    if (needsSetup && password.length < 8) {
      setError("密码至少 8 位");
      return;
    }
    if (needsSetup && password !== confirm) {
      setError("两次输入的密码不一致");
      return;
    }
    void run(
      () =>
        invoke(needsSetup ? "create_admin" : "connect", {
          account: { username, password } as never,
          password,
        }),
      async () => {
        await onSession();
        setPassword("");
        setConfirm("");
        toast(needsSetup ? "管理员已创建" : `已登录：${username}`);
      },
    );
  };

  const submitPassword = (event: React.FormEvent) => {
    event.preventDefault();
    void run(
      () => invoke("change_password", { current, next }),
      () => {
        setCurrent("");
        setNext("");
        toast("密码已更新");
      },
    );
  };

  const submitUser = (event: React.FormEvent) => {
    event.preventDefault();
    void run(
      () => invoke("create_user", { username: newUser, password: newPassword }),
      async () => {
        setNewUser("");
        setNewPassword("");
        setUsers(await invoke<WebUser[]>("list_users"));
        toast("用户已创建");
      },
    );
  };

  return (
    <div className="modal-backdrop">
      <div className="account-panel">
        <div className="modal-heading">
          <h2>{user ? "我的账号" : needsSetup ? "创建管理员" : "登录"}</h2>
          <button type="button" aria-label="关闭" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        {!user && (
          <form className="account-form" onSubmit={signIn}>
            <label>
              用户名
              <input
                required
                autoFocus
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="admin"
              />
            </label>
            <label>
              密码
              <input
                required
                type="password"
                autoComplete={needsSetup ? "new-password" : "current-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={needsSetup ? "至少 8 位" : "请输入密码"}
              />
            </label>
            {needsSetup && (
              <label>
                确认密码
                <input
                  required
                  type="password"
                  autoComplete="new-password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  placeholder="再输入一次"
                />
              </label>
            )}
            {error && <div className="form-error">{error}</div>}
            <div className="form-actions">
              <button className="primary" type="submit" disabled={busy}>
                {busy ? (
                  <LoaderCircle className="spin" size={17} />
                ) : (
                  <KeyRound size={17} />
                )}
                {needsSetup ? " 创建并登录" : " 登录"}
              </button>
            </div>
          </form>
        )}

        {user && (
          <>
            <div className="account-identity">
              <span className="account-avatar">
                {(user.name || user.username).slice(0, 1).toUpperCase()}
              </span>
              <div>
                <strong>{user.name || user.username}</strong>
                <small>{user.admin ? "管理员" : "普通用户"}</small>
              </div>
              <button
                type="button"
                className="ghost"
                disabled={busy}
                title="让其他设备上的登录全部失效"
                onClick={() =>
                  void run(
                    () => invoke("logout_all"),
                    async () => {
                      await onSession();
                      onClose();
                      toast("已退出所有设备");
                    },
                  )
                }
              >
                <LogOut size={15} />
                退出全部
              </button>
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() =>
                  void run(
                    () => invoke("disconnect"),
                    async () => {
                      await onSession();
                      onClose();
                      toast("已退出登录");
                    },
                  )
                }
              >
                退出
              </button>
            </div>

            <form className="account-form" onSubmit={submitPassword}>
              <div className="form-row account-fields">
                <label>
                  当前密码
                  <input
                    required
                    type="password"
                    autoComplete="current-password"
                    value={current}
                    onChange={(e) => setCurrent(e.target.value)}
                  />
                </label>
                <label>
                  新密码
                  <input
                    required
                    type="password"
                    autoComplete="new-password"
                    value={next}
                    onChange={(e) => setNext(e.target.value)}
                    placeholder="至少 8 位"
                  />
                </label>
              </div>
              {error && <div className="form-error">{error}</div>}
              <div className="form-actions">
                <button type="submit" disabled={busy}>
                  <ShieldCheck size={16} />
                  修改密码
                </button>
              </div>
            </form>

            {user.admin && (
              <div className="account-users">
                <div className="section-label">用户</div>
                {users.map((item) => (
                  <div className="account-user-row" key={item.username}>
                    <span>{item.username}</span>
                    <small>{item.admin ? "管理员" : "普通用户"}</small>
                    <button
                      type="button"
                      title="删除用户"
                      disabled={busy || item.username === user.username}
                      onClick={() =>
                        void run(
                          () =>
                            invoke("delete_user", { username: item.username }),
                          async () => {
                            setUsers(await invoke<WebUser[]>("list_users"));
                            toast("已删除用户");
                          },
                        )
                      }
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                ))}
                <form className="account-user-add" onSubmit={submitUser}>
                  <input
                    required
                    value={newUser}
                    onChange={(e) => setNewUser(e.target.value)}
                    placeholder="新用户名"
                  />
                  <input
                    required
                    type="password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="至少 8 位"
                  />
                  <button type="submit" disabled={busy} title="添加用户">
                    <UserPlus size={16} />
                  </button>
                </form>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
