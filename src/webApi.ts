import type { Account } from "./model";

export type WebUser = {
  username: string;
  name: string;
  admin: boolean;
};

export type TrashItem = {
  id: string;
  name: string;
  original: string;
  stored: string;
  isdir: boolean;
  size: number;
  deletedAt: number;
  deletedBy: string;
  canManage: boolean;
};

export type AuditEntry = {
  t: string;
  ip?: string;
  user?: string;
  action: string;
  result?: string;
  method?: string;
  route?: string;
  status?: number;
  error?: string;
  paths?: string[];
  destination?: string;
  name?: string;
  target?: string;
  [key: string]: unknown;
};

type ApiState = { needsSetup: boolean; users: WebUser[] };

const state: ApiState = { needsSetup: false, users: [] };

export function isTauri() {
  return true;
}

export function authState() {
  return state;
}

async function request<T = unknown>(
  pathname: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(pathname, {
    credentials: "same-origin",
    ...init,
  });
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json")
    ? await response.json()
    : null;
  if (!response.ok || payload?.ok === false)
    throw new Error(payload?.error || `请求失败（${response.status}）`);
  return (payload?.result ?? null) as T;
}

function post<T = unknown>(pathname: string, body: unknown) {
  return request<T>(pathname, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
}

export function fetchAuth() {
  return request<{
    user: WebUser | null;
    needsSetup: boolean;
    users?: WebUser[];
  }>("/api/auth/me").then((data) => {
    state.needsSetup = !!data.needsSetup;
    state.users = data.users || [];
    return data;
  });
}

export function login(username: string, password: string) {
  return post<{ user: WebUser }>("/api/auth/login", { username, password });
}

export function setupAdmin(username: string, password: string) {
  return post<{ user: WebUser }>("/api/auth/setup", { username, password });
}

export function logout() {
  return post("/api/auth/logout", {});
}

export function changePassword(current: string, next: string) {
  return post("/api/auth/password", { current, next });
}

export function listUsers() {
  return request<WebUser[]>("/api/users");
}

export function addUser(username: string, password: string, admin = false) {
  return post<WebUser[]>("/api/users", { username, password, admin });
}

export function removeUser(username: string) {
  return request(`/api/users?username=${encodeURIComponent(username)}`, {
    method: "DELETE",
  });
}

function accountOf(user: WebUser): Account {
  return {
    id: user.username,
    name: user.name || user.username,
    address: "本地挂载",
    username: user.username,
    mode: "local",
    fallback: "",
    insecure: false,
    remember: true,
  };
}

export async function invoke<T = unknown>(
  cmd: string,
  args: any = {},
): Promise<T> {
  switch (cmd) {
    case "auth_state": {
      const data = await fetchAuth();
      return {
        user: data.user,
        needsSetup: data.needsSetup,
        users: data.users || [],
      } as T;
    }
    case "accounts": {
      const data = await fetchAuth();
      return (data.user ? [accountOf(data.user)] : []) as T;
    }
    case "connect": {
      const account = (args.account || {}) as Account;
      const data = await login(account.username, String(args.password || ""));
      await fetchAuth();
      return data.user.username as T;
    }
    case "create_admin": {
      const account = (args.account || {}) as Account;
      const data = await setupAdmin(
        account.username,
        String(args.password || ""),
      );
      await fetchAuth();
      return data.user.username as T;
    }
    case "reconnect": {
      const data = await fetchAuth();
      if (!data.user) throw new Error("登录已过期，请重新登录");
      return data.user.username as T;
    }
    case "disconnect":
    case "remove_account":
      await logout();
      return undefined as T;
    case "list_users":
      return (await listUsers()) as T;
    case "create_user":
      return (await addUser(
        String(args.username || ""),
        String(args.password || ""),
        !!args.admin,
      )) as T;
    case "delete_user":
      await removeUser(String(args.username || ""));
      return undefined as T;
    case "change_password":
      await changePassword(String(args.current || ""), String(args.next || ""));
      return undefined as T;
    case "list_files":
      return request<T>(
        `/api/fs/list?path=${encodeURIComponent(args.path || "/")}`,
      );
    case "operate":
      return post<T>("/api/fs/operate", {
        action: args.action,
        paths: args.paths || [],
        destination: args.destination || "",
        name: args.name || "",
        permanent: !!args.permanent,
      });
    case "trash_list":
      return request<T>("/api/fs/trash");
    case "trash_restore":
      return post<T>("/api/fs/trash/restore", { id: args.id });
    case "trash_purge":
      return post<T>("/api/fs/trash/purge", {
        ids: args.ids || [],
        all: !!args.all,
      });
    case "audit_log":
      return request<T>(`/api/audit?limit=${Number(args.limit) || 200}`);
    case "logout_all":
      return post<T>("/api/auth/logout-all", {});
    case "rotate_secret":
      return post<T>("/api/auth/rotate-secret", {});
    case "load_media": {
      const stamp = args.entry?.additional?.time?.mtime || args.mtime || 0;
      return {
        dataUrl: `/api/fs/raw?path=${encodeURIComponent(args.path)}&v=${stamp}`,
        original: true,
      } as T;
    }
    case "download": {
      const name = String(args.destination || args.name || "download");
      /* Android 壳里交给系统下载管理器：有通知、能续传、不占 WebView 内存 */
      const bridge = (
        window as unknown as {
          FileDeskBridge?: {
            download?: (paths: string, name: string) => void;
          };
        }
      ).FileDeskBridge;
      if (bridge?.download) {
        bridge.download(JSON.stringify(args.paths || []), name);
        return name as T;
      }
      const response = await fetch("/api/fs/download", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths: args.paths || [], name }),
      });
      if (response.headers.get("content-type")?.includes("application/json")) {
        const payload = await response.json();
        if (!payload?.ok) throw new Error(payload?.error || "下载失败");
        return name as T;
      }
      const blob = await response.blob();
      saveBlob(blob, name);
      return name as T;
    }
    case "open_url": {
      const url = String(args.url || "");
      if (!/^https?:\/\//i.test(url))
        throw new Error("只能打开 HTTP/HTTPS 链接");
      window.open(url, "_blank", "noopener,noreferrer");
      return undefined as T;
    }
    case "check_update":
      return null as T;
    case "set_appearance":
    case "cancel_transfer":
    case "native_drag":
    case "prepare_drag":
    case "reveal_download":
    case "video_open":
    case "video_command":
      return undefined as T;
    default:
      throw new Error("未知命令：" + cmd);
  }
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function uploadOne(
  _id: string,
  target: string,
  name: string,
  file: File,
) {
  const directory = target.replace(/\/[^/]*$/, "") || "/";
  const response = await fetch(
    `/api/fs/upload?path=${encodeURIComponent(directory)}`,
    {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-fn-name": encodeURIComponent(name),
        "x-fn-size": String(file.size),
        "x-fn-mtime": String(Math.floor(file.lastModified / 1000) || 0),
      },
      body: file,
    },
  );
  const payload = await response.json();
  if (!payload?.ok) throw new Error(payload?.error || "上传失败");
  return payload.result;
}

export function listen<T = unknown>(
  _event: string,
  _handler: (event: { payload: T }) => void,
): Promise<() => void> {
  return Promise.resolve(() => {});
}

export function getCurrentWebview() {
  return {
    onDragDropEvent(
      handler: (event: { payload: { type: string; paths?: File[] } }) => void,
    ): Promise<() => void> {
      const enter = (event: DragEvent) => {
        event.preventDefault();
        handler({ payload: { type: "enter" } });
      };
      const over = (event: DragEvent) => {
        event.preventDefault();
        handler({ payload: { type: "over" } });
      };
      const leave = (event: DragEvent) => {
        event.preventDefault();
        handler({ payload: { type: "leave" } });
      };
      const drop = (event: DragEvent) => {
        event.preventDefault();
        handler({
          payload: {
            type: "drop",
            paths: Array.from(event.dataTransfer?.files || []),
          },
        });
      };
      window.addEventListener("dragenter", enter);
      window.addEventListener("dragover", over);
      window.addEventListener("dragleave", leave);
      window.addEventListener("drop", drop);
      return Promise.resolve(() => {
        window.removeEventListener("dragenter", enter);
        window.removeEventListener("dragover", over);
        window.removeEventListener("dragleave", leave);
        window.removeEventListener("drop", drop);
      });
    },
  };
}

export function open(
  options: { multiple?: boolean; directory?: boolean; capture?: boolean } = {},
) {
  return new Promise<File[]>((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = !!options.multiple;
    if (options.directory) {
      (input as unknown as { webkitdirectory: string }).webkitdirectory =
        "true";
    }
    if (options.capture) {
      input.accept = "image/*";
      (input as unknown as { capture: string }).capture = "environment";
    }
    input.onchange = () => resolve(Array.from(input.files || []));
    input.click();
  });
}

export function save(options: { defaultPath?: string } = {}) {
  return Promise.resolve(options.defaultPath || "");
}
