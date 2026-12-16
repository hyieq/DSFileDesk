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

/** 进行中的上传任务：taskId → 该任务下所有并发文件的中止器，供「取消」真正打断请求。 */
const activeUploads = new Map<string, Set<AbortController>>();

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
  }>("/api/auth/me");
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

/** 当前登录用户在账号列表里的唯一一条记录（Web 版没有多账号）。 */
export function accountsOf(auth: { user: WebUser | null }): Account[] {
  return auth.user ? [accountOf(auth.user)] : [];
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
      /*
       * 浏览器走「一次性票据 + 原生导航下载」：
       * 服务端直接流式回写响应，浏览器自己落盘，不再 fetch().blob() 整包进内存
       * （大 ZIP 会把标签页撑爆）。
       */
      const ticket = await post<{ id: string; name: string }>(
        "/api/fs/download/ticket",
        { paths: args.paths || [], name },
      );
      triggerDownload(`/api/fs/download/ticket?id=${encodeURIComponent(ticket.id)}`);
      return name as T;
    }
    case "cancel_transfer": {
      const taskId = String(args.taskId || "");
      cancelUpload(taskId);
      cancelledTasks.add(taskId);
      return undefined as T;
    }
    default:
      throw new Error("未知命令：" + cmd);
  }
}

/**
 * 用一个隐藏的 <a> 触发浏览器原生流式下载（同源，会自动带 Cookie）。
 * 响应带 Content-Disposition: attachment，浏览器会在后台落盘而不会离开当前页面；
 * 大文件/大 ZIP 不再经 blob 整包进 JS 内存。
 */
function triggerDownload(url: string) {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export type UploadOptions = {
  taskId?: string;
  onProgress?: (loaded: number, total: number) => void;
};

export function uploadOne(
  id: string,
  target: string,
  name: string,
  file: File,
  options: UploadOptions = {},
) {
  const directory = target.replace(/\/[^/]*$/, "") || "/";
  const taskId = options.taskId || id;
  return new Promise<{ name: string; size: number }>((resolve, reject) => {
    const controller = new AbortController();
    let group = activeUploads.get(taskId);
    if (!group) {
      group = new Set();
      activeUploads.set(taskId, group);
    }
    group.add(controller);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/fs/upload?path=${encodeURIComponent(directory)}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("x-fn-name", encodeURIComponent(name));
    xhr.setRequestHeader("x-fn-size", String(file.size));
    xhr.setRequestHeader("x-fn-mtime", String(Math.floor(file.lastModified / 1000) || 0));
    const cleanup = () => {
      const current = activeUploads.get(taskId);
      if (current) {
        current.delete(controller);
        if (!current.size) activeUploads.delete(taskId);
      }
      controller.signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      xhr.abort();
      cleanup();
      const error = new Error("已取消");
      error.name = "AbortError";
      reject(error);
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    xhr.upload.onprogress = (event) => {
      if (options.onProgress)
        options.onProgress(event.loaded, event.total || file.size);
    };
    xhr.onload = () => {
      cleanup();
      let payload: { ok?: boolean; error?: string; result?: { name: string; size: number } } | null =
        null;
      try {
        payload = JSON.parse(xhr.responseText || "{}");
      } catch {
        payload = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && payload?.ok) {
        resolve(payload.result as { name: string; size: number });
      } else {
        reject(new Error(payload?.error || `上传失败（${xhr.status}）`));
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(new Error("上传中断，请检查网络"));
    };
    xhr.onabort = () => {
      cleanup();
      if (!controller.signal.aborted) reject(new Error("上传已取消"));
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(new Error("上传超时"));
    };
    xhr.send(file);
  });
}

/** 取消一个正在进行的上传任务（下载票据是一次性短请求，无法中途取消）。 */
export function cancelUpload(taskId: string) {
  const group = activeUploads.get(taskId);
  if (!group) return;
  for (const controller of [...group]) controller.abort();
}

/** 已点过取消的任务：批量上传在文件之间检查，避免取消后又开始传下一个文件。 */
const cancelledTasks = new Set<string>();

export function isTaskCancelled(taskId: string) {
  return cancelledTasks.has(taskId);
}

export function clearTaskCancelled(taskId: string) {
  cancelledTasks.delete(taskId);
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
