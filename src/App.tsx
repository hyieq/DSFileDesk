import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  invoke,
  isTauri,
  listen,
  getCurrentWebview,
  open,
  uploadOne,
  type WebUser,
} from "./webApi";
import AccountPanel from "./AccountPanel";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ArrowUp,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Folder,
  FolderPlus,
  FolderOpen,
  HardDrive,
  LayoutGrid,
  List,
  LoaderCircle,
  MoreHorizontal,
  PanelRightClose,
  Plus,
  RefreshCw,
  Scissors,
  Search,
  Server,
  Star,
  Trash2,
  Upload,
  X,
  Link,
  Pencil,
  Grip,
  LogOut,
  CheckCircle2,
  History,
} from "lucide-react";
import {
  Account,
  Entry,
  Transfer,
  blankAccount,
  parent,
  size,
  sortedEntries,
} from "./model";
import { clearMediaCache, mediaKind } from "./media";
import ImageViewer from "./ImageViewer";
import ThemeControl from "./ThemeControl";
import DirectoryTree from "./DirectoryTree";
import ThumbnailMenu from "./ThumbnailMenu";
import ChoiceMenu from "./ChoiceMenu";
import useMarquee from "./useMarquee";
import VideoViewer from "./VideoViewer";
import FileIcon from "./FileIcon";
import FileEntry from "./FileEntry";
import TrashPanel from "./TrashPanel";
import AuditPanel from "./AuditPanel";

import { restoreSession } from "./session";

const desktop = isTauri();

/* 双击这些扩展名时打开独立预览页 /preview.html，其余类型仍然弹"属性"面板 */
const PREVIEW_EXTENSIONS = new Set([
  "pdf",
  "xlsx",
  "xlsm",
  "csv",
  "docx",
  "txt",
  "md",
  "json",
  "log",
  "xml",
  "yml",
  "yaml",
  "js",
  "mjs",
  "css",
  "html",
  "py",
  "sh",
  "conf",
  "ini",
]);

function previewable(name: string) {
  const ext = (String(name || "").split(".").pop() || "").toLowerCase();
  return PREVIEW_EXTENSIONS.has(ext);
}

/* crypto.randomUUID 只在安全上下文（HTTPS / localhost）可用，
   局域网 http://IP:端口 访问时是 undefined，调用会抛 TypeError。 */
function newTaskId() {
  return crypto.randomUUID
    ? crypto.randomUUID()
    : Date.now().toString(36) + Math.random().toString(36).slice(2);
}

type Dialog = {
  type: "mkdir" | "rename" | "delete" | "properties" | "share";
  item?: Entry;
  value: string;
};
export default function App() {
  const [treeRevision, setTreeRevision] = useState(0);
  const [treeListing, setTreeListing] = useState<{
    id: string;
    path: string;
    entries: Entry[];
  } | null>(null);
  const [video, setVideo] = useState<Entry | null>(null);
  const [preview, setPreview] = useState<{
    id: string;
    path: string;
    files: Entry[];
  } | null>(null);
  const [mediaRevision, setMediaRevision] = useState(0);
  const [starting, setStarting] = useState(true);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [active, setActive] = useState("");
  const [connected, setConnected] = useState<string[]>([]);
  const [path, setPath] = useState("/");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [roots, setRoots] = useState<Entry[]>([]);
  const [history, setHistory] = useState(["/"]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [view, setView] = useState("grid");
  const [gridSize, setGridSize] = useState(
    () => localStorage.getItem("filedesk-grid-size") || "medium",
  );
  const [sort, setSort] = useState("name");
  const [asc, setAsc] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [accountOpen, setAccountOpen] = useState(false);
  const [editing, setEditing] = useState<Account>({ ...blankAccount });
  const [authUser, setAuthUser] = useState<WebUser | null>(null);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [accountError, setAccountError] = useState("");
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [transferOpen, setTransferOpen] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [context, setContext] = useState<{ x: number; y: number } | null>(null);
  const [clipboard, setClipboard] = useState<{
    id: string;
    paths: string[];
    action: string;
  } | null>(null);
  const [addressEdit, setAddressEdit] = useState(false);
  const [address, setAddress] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [prepared, setPrepared] = useState<Record<string, string>>({});
  const [favorites, setFavorites] = useState<{ id: string; path: string }[]>(
    () => {
      try {
        return JSON.parse(
          localStorage.getItem("filedesk-favorites-v2") || "[]",
        );
      } catch {
        return [];
      }
    },
  );
  const request = useRef(0);
  const anchor = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const pathRef = useRef(path);
  pathRef.current = path;
  const account = accounts.find((a) => a.id === active);
  const online = !!active && connected.includes(active);
  const visible = useMemo(
    () => sortedEntries(entries, query, sort, asc),
    [entries, query, sort, asc],
  );
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const clipboardSet = useMemo(
    () => new Set(clipboard?.paths || []),
    [clipboard],
  );
  const marquee = useMarquee(
    selected,
    setSelected,
    active + path + query + view,
  );
  // 选中态直接同步到 DOM：上千个条目时避免整棵列表重新渲染。
  useLayoutEffect(() => {
    const area = marquee.ref.current;
    if (!area) return;
    const cutMode = clipboard?.action === "move";
    for (const node of area.querySelectorAll<HTMLElement>("[data-file-path]")) {
      const target = node.dataset.filePath!;
      const on = selectedSet.has(target);
      if (node.classList.contains("selected") !== on)
        node.classList.toggle("selected", on);
      const cut = cutMode && clipboardSet.has(target);
      if (node.classList.contains("cut") !== cut)
        node.classList.toggle("cut", cut);
      const aria = on ? "true" : "false";
      if (node.getAttribute("aria-selected") !== aria)
        node.setAttribute("aria-selected", aria);
    }
  }, [selectedSet, clipboard, clipboardSet, visible, view]);
  useEffect(() => {
    const dismiss = (event: Event) => {
      if (!(event.target as Element)?.closest?.(".context-menu"))
        setContext(null);
    };
    const close = () => setContext(null);
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("click", dismiss, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("click", dismiss, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, []);
  function openEntry(entry: Entry) {
    if (entry.isdir) navigate(entry.path);
    else if (mediaKind(entry) === "image")
      setPreview({
        id: active,
        path: entry.path,
        files: visible.filter((e) => mediaKind(e) === "image"),
      });
    else if (mediaKind(entry) === "video") setVideo(entry);
    else if (previewable(entry.name))
      window.open(
        `/preview.html?path=${encodeURIComponent(entry.path)}`,
        "_blank",
      );
    else setDialog({ type: "properties", item: entry, value: "" });
  }
  useEffect(() => {
    setPreview(null);
    setVideo(null);
    clearMediaCache();
  }, [active, online]);
  const picked = useMemo(
    () => entries.filter((e) => selectedSet.has(e.path)),
    [entries, selectedSet],
  );
  const currentName = path === "/" ? "挂载目录" : path.split("/").pop();
  const running = transfers.filter((t) => t.status === "running").length;
  const reloadAccounts = async () => {
    const items = desktop ? await invoke<Account[]>("accounts") : [];
    setAccounts(items);
    return items;
  };
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const items = desktop ? await invoke<Account[]>("accounts") : [];
        if (!alive) return;
        setAccounts(items);
        const auth = await invoke<{
          user: WebUser | null;
          needsSetup: boolean;
        }>("auth_state");
        if (!alive) return;
        setAuthUser(auth.user);
        setNeedsSetup(auth.needsSetup);
        const restored = await restoreSession(
          items,
          localStorage.getItem("filedesk-last-account"),
          async (account) => {
            await invoke("reconnect", { account });
            return account.id;
          },
        );
        if (!alive) return;
        if (restored.connectedId) {
          setConnected((c) => [...new Set([...c, restored.connectedId!])]);
          switchAccount(restored.connectedId);
        } else {
          setActive(restored.account?.id || "");
          editAccount(restored.account || blankAccount);
          if (restored.error)
            setAccountError("自动登录失败，请重新登录：" + restored.error);
        }
      } catch (e) {
        if (alive) {
          editAccount(blankAccount);
          setAccountError("读取账号失败：" + String(e));
        }
      } finally {
        if (alive) setStarting(false);
      }
    };
    void load();
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), 4000);
    return () => clearTimeout(t);
  }, [toast]);
  useEffect(() => {
    localStorage.setItem("filedesk-favorites-v2", JSON.stringify(favorites));
  }, [favorites]);
  const read = useCallback(
    async (id: string, target: string) =>
      invoke<Entry[]>("list_files", { id, path: target }),
    [],
  );
  const refresh = useCallback(async () => {
    const n = ++request.current;
    if (!online) {
      setEntries([]);
      setTreeListing(null);
      setBusy(false);
      setError("");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const data = await read(active, path);
      if (n === request.current) {
        setEntries(data);
        setTreeListing({ id: active, path, entries: data });
        setSelected([]);
      }
    } catch (e) {
      if (n === request.current) {
        setError(String(e));
        setEntries([]);
      }
    } finally {
      if (n === request.current) setBusy(false);
    }
  }, [active, path, read, online]);
  function refreshMedia() {
    setTreeRevision((v) => v + 1);
    clearMediaCache();
    setMediaRevision((v) => v + 1);
    void refresh();
  }
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    let alive = true;
    setRoots([]);
    if (!online) return;
    read(active, "/")
      .then((data) => {
        if (alive) setRoots(data);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [active, read, online]);
  function navigate(target: string) {
    if (!target.startsWith("/")) target = "/" + target;
    target = target.replace(/\/+$/, "") || "/";
    const current = history[historyIndex];
    const same = target === path && current === target;
    setPath(target);
    setEntries([]);
    setSelected([]);
    setQuery("");
    setContext(null);
    setAddressEdit(false);
    const next = same
      ? history
      : [...history.slice(0, historyIndex + 1), target];
    setHistory(next);
    setHistoryIndex(same ? historyIndex : next.length - 1);
    // 目标就是当前目录时 React 不会重新触发加载，需要手动刷新一次。
    if (same) void refresh();
  }
  function switchAccount(id: string) {
    ++request.current;
    setActive(id);
    if (id) localStorage.setItem("filedesk-last-account", id);
    else localStorage.removeItem("filedesk-last-account");
    setRoots([]);
    setTreeListing(null);
    setError("");
    setEntries([]);
    setPath("/");
    setHistory(["/"]);
    setHistoryIndex(0);
    setSelected([]);
    setQuery("");
    setClipboard(null);
  }
  async function runOperation(
    action: string,
    name = "",
    target = path,
    extra: Record<string, unknown> = {},
  ) {
    if (busy) return;
    if (!online) {
      editAccount(account || blankAccount);
      return;
    }
    setBusy(true);
    setError("");
    const id = active,
      originalPath = path,
      selectedPaths =
        action === "copy" || action === "move"
          ? clipboard?.paths || []
          : selected;
    try {
      await invoke("operate", {
        id,
        action,
        paths: selectedPaths,
        destination: target,
        name,
        ...extra,
      });
      setTreeRevision((v) => v + 1);
      setTreeListing(null);
      setDialog(null);
      setToast(
        action === "delete"
          ? extra.permanent
            ? "已彻底删除"
            : "已移到回收站"
          : "操作已完成",
      );
      if (action === "move") setClipboard(null);
      if (activeRef.current === id && pathRef.current === originalPath)
        await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  function copySelection(action: string) {
    if (!selected.length) return;
    setClipboard({ id: active, paths: [...selected], action });
    setToast(
      `已${action === "move" ? "剪切" : "复制"} ${selected.length} 个项目`,
    );
    setContext(null);
  }
  function paste() {
    if (clipboard && clipboard.id === active && path !== "/")
      void runOperation(clipboard.action);
  }
  async function task(
    name: string,
    direction: "upload" | "download",
    fn: (id: string) => Promise<unknown>,
    destination?: string,
  ) {
    const id = newTaskId();
    setTransfers((t) => [
      { id, name, direction, done: 0, total: 0, status: "running" },
      ...t,
    ]);
    setTransferOpen(true);
    try {
      const result = await fn(id);
      setTransfers((t) =>
        t.map((x) =>
          x.id === id
            ? {
                ...x,
                status: "done",
                localPath:
                  direction === "download"
                    ? destination ||
                      (typeof result === "string" ? result : undefined)
                    : undefined,
              }
            : x,
        ),
      );
      return result;
    } catch (e) {
      setTransfers((t) =>
        t.map((x) =>
          x.id === id ? { ...x, status: "error", error: String(e) } : x,
        ),
      );
      return null;
    }
  }
  async function uploadPaths(files: File[]) {
    const id = activeRef.current,
      destination = pathRef.current;
    if (!id || !connected.includes(id)) {
      setToast("请先登录后上传");
      return;
    }
    if (destination === "/") {
      setToast("请先进入一个文件夹");
      return;
    }
    if (!files.length) return;
    const name =
      files.length === 1 ? files[0].name : `${files.length} 个上传项目`;
    await task(name, "upload", async () => {
      for (const file of files) {
        const relative =
          (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
          file.name;
        const segments = relative.split("/").filter(Boolean);
        let directory = destination;
        for (const segment of segments.slice(0, -1)) {
          directory = `${directory.replace(/\/+$/, "")}/${segment}`;
          try {
            await invoke("operate", {
              id,
              action: "mkdir",
              paths: [],
              destination: directory,
              name: segment,
            });
          } catch {
            // Directory already exists; keep walking.
          }
        }
        const fileName = segments[segments.length - 1] || file.name;
        const target = `${directory.replace(/\/+$/, "")}/${fileName}`;
        await uploadOne(id, target, fileName, file);
      }
      return undefined;
    });
    if (activeRef.current === id && pathRef.current === destination)
      await refresh();
  }
  const uploadRef = useRef(uploadPaths);
  uploadRef.current = uploadPaths;
  useEffect(() => {
    if (!desktop) return;
    let dead = false;
    const offs: (() => void)[] = [];
    getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over")
          setDragOver(true);
        else setDragOver(false);
        if (payload.type === "drop")
          void uploadRef.current(payload.paths || []);
      })
      .then((off) => {
        if (dead) off();
        else offs.push(off);
      });
    listen<Partial<Transfer> & { id: string }>("transfer-progress", (event) =>
      setTransfers((t) =>
        t.map((x) =>
          x.id === event.payload.id && x.status === "running"
            ? { ...x, ...event.payload, status: "running" }
            : x,
        ),
      ),
    ).then((off) => {
      if (dead) off();
      else offs.push(off);
    });
    return () => {
      dead = true;
      offs.forEach((off) => off());
    };
  }, []);
  async function chooseUpload(directory = false) {
    if (!online) {
      setToast("登录后即可上传文件或文件夹");
      return;
    }
    const files = await open({ multiple: true, directory });
    if (files && files.length) await uploadPaths(files);
  }
  async function downloadSelection() {
    if (!picked.length) return;
    if (!online) {
      setToast("请先登录后下载");
      return;
    }
    const name =
      picked.length === 1 && !picked[0].isdir
        ? picked[0].name
        : `${picked.length === 1 ? picked[0].name : "FileDesk-下载"}.zip`;
    await task(
      name,
      "download",
      (taskId) =>
        invoke("download", {
          id: active,
          paths: selected,
          destination: name,
          taskId,
        }),
      name,
    );
  }
  async function prepare() {
    if (picked.length !== 1 || picked[0].isdir) return;
    if (!online) {
      setToast("原生拖出需要登录并先缓存文件");
      return;
    }
    const item = picked[0],
      key = active + item.path;
    const result = await task(item.name, "download", (taskId) =>
      invoke<string>("prepare_drag", {
        id: active,
        path: item.path,
        name: item.name,
        taskId,
      }),
    );
    if (typeof result === "string") {
      setPrepared((p) => ({ ...p, [key]: result }));
      setToast("文件已就绪，按住文件右侧的拖拽按钮，拖到资源管理器");
    }
  }
  async function share() {
    if (!online) {
      setToast("请登录后创建分享链接");
      return;
    }
    try {
      const result = await invoke<{ links?: { url: string }[] }>("operate", {
        id: active,
        action: "share",
        paths: selected,
        destination: "",
        name: "",
      });
      setDialog({
        type: "share",
        value: result.links?.map((l) => l.url).join("\n") || "未返回链接",
      });
    } catch (e) {
      setError(String(e));
    }
  }
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const preparedRef = useRef(prepared);
  preparedRef.current = prepared;
  const openRef = useRef(openEntry);
  openRef.current = openEntry;
  const handleOpen = useCallback((entry: Entry) => {
    openRef.current(entry);
  }, []);
  const handleSelect = useCallback(
    (entry: Entry, index: number, event: React.MouseEvent) => {
      const list = visibleRef.current;
      if (event.shiftKey) {
        setSelected(
          list
            .slice(
              Math.min(anchor.current, index),
              Math.max(anchor.current, index) + 1,
            )
            .map((item) => item.path),
        );
      } else if (event.ctrlKey || event.metaKey) {
        setSelected((current) =>
          current.includes(entry.path)
            ? current.filter((item) => item !== entry.path)
            : [...current, entry.path],
        );
        anchor.current = index;
      } else {
        setSelected([entry.path]);
        anchor.current = index;
      }
    },
    [],
  );
  const handleMenu = useCallback((entry: Entry, event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!selectedRef.current.includes(entry.path)) setSelected([entry.path]);
    setContext({
      x: Math.min(event.clientX, window.innerWidth - 250),
      y: Math.min(event.clientY, window.innerHeight - 400),
    });
  }, []);
  const handlePrepare = useCallback(
    (entry: Entry, event: React.PointerEvent) => {
      event.stopPropagation();
      const ready = preparedRef.current[activeRef.current + entry.path];
      if (!ready) return;
      void invoke("native_drag", { paths: [ready] }).catch((error) =>
        setError(String(error)),
      );
    },
    [],
  );
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (
      preview ||
      video ||
      accountOpen ||
      trashOpen ||
      auditOpen ||
      dialog ||
      busy ||
      (e.target instanceof Element &&
        e.target.closest("input,textarea,select,[contenteditable='true']"))
    )
      return;
    const cmd = e.ctrlKey || e.metaKey;
    if (e.key === "Backspace" && !cmd && !e.altKey) {
      e.preventDefault();
      if (path !== "/") navigate(parent(path));
      return;
    }
    if (cmd && e.key === "a") {
      e.preventDefault();
      setSelected(visible.map((e) => e.path));
    }
    if (cmd && e.key === "c") {
      e.preventDefault();
      copySelection("copy");
    }
    if (cmd && e.key === "x") {
      e.preventDefault();
      copySelection("move");
    }
    if (cmd && e.key === "v") {
      e.preventDefault();
      paste();
    }
    if (e.key === "F2" && picked.length === 1) {
      e.preventDefault();
      setDialog({ type: "rename", value: picked[0].name });
    }
    if (e.key === "Delete" && picked.length) {
      e.preventDefault();
      setDialog({ type: "delete", value: "" });
    }
    if (e.key === "F5") {
      e.preventDefault();
      refreshMedia();
    }
    if (e.key === "Enter" && picked.length === 1) {
      openEntry(picked[0]);
    }
    if (e.altKey && e.key === "ArrowUp") {
      e.preventDefault();
      navigate(parent(path));
    }
    if (cmd && e.key === "l") {
      e.preventDefault();
      setAddress(path);
      setAddressEdit(true);
    }
    if (e.key === "Escape") {
      setContext(null);
      setSelected([]);
    }
  };
  useEffect(() => {
    const handler = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);
  async function handleSession() {
    const items = await reloadAccounts();
    const auth = await invoke<{ user: WebUser | null; needsSetup: boolean }>(
      "auth_state",
    );
    setAuthUser(auth.user);
    setNeedsSetup(auth.needsSetup);
    setAccountError("");
    if (auth.user) {
      setAccounts(items);
      setConnected([auth.user.username]);
      switchAccount(auth.user.username);
      setAccountOpen(false);
    } else {
      setConnected([]);
      switchAccount("");
    }
  }
  function editAccount(a: Account) {
    setEditing({ ...a });
    setAccountError("");
    setAccountOpen(true);
  }
  const favorite =
    online && favorites.some((f) => f.id === active && f.path === path);
  const menu = (
    <>
      <button
        disabled={!picked.length}
        onClick={() => {
          void downloadSelection();
          setContext(null);
        }}
      >
        <Download />
        下载<span>Ctrl + 保存</span>
      </button>
      <button disabled={!picked.length} onClick={() => copySelection("copy")}>
        <Copy />
        复制<span>Ctrl C</span>
      </button>
      <button disabled={!picked.length} onClick={() => copySelection("move")}>
        <Scissors />
        剪切<span>Ctrl X</span>
      </button>
      <button
        disabled={!clipboard || clipboard.id !== active || path === "/"}
        onClick={() => {
          paste();
          setContext(null);
        }}
      >
        <Copy />
        粘贴<span>Ctrl V</span>
      </button>
      <hr />
      <button
        disabled={picked.length !== 1}
        onClick={() => {
          setDialog({ type: "rename", value: picked[0].name });
          setContext(null);
        }}
      >
        <Pencil />
        重命名<span>F2</span>
      </button>
      <button
        disabled={picked.length !== 1 || picked[0]?.isdir}
        onClick={() => {
          void prepare();
          setContext(null);
        }}
      >
        <Grip />
        准备拖出到桌面
      </button>
      <button
        disabled={!picked.length}
        onClick={() => {
          void share();
          setContext(null);
        }}
      >
        <Link />
        创建分享链接
      </button>
      <button
        disabled={picked.length !== 1}
        onClick={() => {
          setDialog({ type: "properties", item: picked[0], value: "" });
          setContext(null);
        }}
      >
        <FileText />
        属性
      </button>
      <hr />
      <button
        className="danger-text"
        disabled={!picked.length}
        onClick={() => {
          setDialog({ type: "delete", value: "" });
          setContext(null);
        }}
      >
        <Trash2 />
        删除<span>Del</span>
      </button>
    </>
  );
  return (
    <div className="app" onClick={() => context && setContext(null)}>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-icon">
            <Folder size={23} />
          </span>
          <b>FileDesk</b>
        </div>
        <button
          disabled={starting}
          className={`account-card ${online ? "" : "disconnected"}`}
          title="账号管理"
          onClick={() => editAccount(account || blankAccount)}
        >
          <span className="server-badge">
            <Server size={23} />
            <i />
          </span>
          <span>
            <strong>{account?.name || "登录"}</strong>
            <small>
              {account
                ? `${account.username} · ${online ? "已登录" : "未登录"}`
                : "未登录"}
            </small>
          </span>
          <ChevronDown size={15} />
        </button>
        <section className="quick-access" aria-label="快速访问">
          <div className="section-label">
            <Star size={12} />
            快速访问
          </div>
          <div className="favorite-list">
            {favorites
              .filter((f) => f.id === active)
              .map((f) => (
                <div
                  key={f.path}
                  className={`favorite-row ${online && path === f.path ? "current" : ""}`}
                >
                  <button
                    className="favorite-link"
                    title={f.path}
                    disabled={!online}
                    aria-current={
                      online && path === f.path ? "page" : undefined
                    }
                    onClick={() => navigate(f.path)}
                  >
                    <Star size={15} />
                    <span>{f.path.split("/").pop() || "挂载目录"}</span>
                  </button>
                  <button
                    className="favorite-remove"
                    title="从快速访问移除"
                    aria-label={`移除收藏：${f.path}`}
                    onClick={() =>
                      setFavorites((v) => v.filter((x) => x !== f))
                    }
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            {!favorites.some((f) => f.id === active) && (
              <p className="sidebar-hint">暂无收藏</p>
            )}
          </div>
        </section>
        <nav aria-label="目录导航">
          <div className="section-label">
            挂载目录<span>{roots.length}</span>
          </div>
          <button
            className={online && path === "/" ? "nav-item active" : "nav-item"}
            disabled={!online}
            onClick={() => navigate("/")}
          >
            <HardDrive size={17} />
            全部
          </button>
          <DirectoryTree
            key={`${active}:${treeRevision}`}
            id={active}
            path={path}
            roots={roots}
            listing={treeListing?.id === active ? treeListing : null}
            read={read}
            onNavigate={navigate}
          />
          {!roots.length && (
            <p className="sidebar-hint">{online ? "未挂载目录" : "未登录"}</p>
          )}
          <div className="section-label">工具</div>
          <button
            className="nav-item"
            disabled={!online}
            onClick={() => setTrashOpen(true)}
          >
            <Trash2 size={17} />
            回收站
          </button>
          {authUser?.admin && (
            <button
              className="nav-item"
              disabled={!online}
              onClick={() => setAuditOpen(true)}
            >
              <History size={17} />
              审计日志
            </button>
          )}
        </nav>
      </aside>
      <main>
        <header>
          <div>
            <h1>
              {currentName}
              <span>{account?.name || "未登录"}</span>
            </h1>
          </div>
          <div className="header-actions">
            <ThemeControl />
            <button
              className={`transfer-toggle ${transferOpen ? "on" : ""}`}
              onClick={() => setTransferOpen(!transferOpen)}
            >
              <ArrowDownToLine size={17} />
              传输{running > 0 && <b>{running}</b>}
            </button>
          </div>
        </header>
        <div className="navigation">
          <div className="history">
            <button
              title="后退"
              disabled={historyIndex === 0}
              onClick={() => {
                setHistoryIndex(historyIndex - 1);
                setPath(history[historyIndex - 1]);
                setQuery("");
              }}
            >
              <ArrowLeft />
            </button>
            <button
              title="前进"
              disabled={historyIndex === history.length - 1}
              onClick={() => {
                setHistoryIndex(historyIndex + 1);
                setPath(history[historyIndex + 1]);
                setQuery("");
              }}
            >
              <ArrowRight />
            </button>
            <button
              title="上一级 Alt+↑"
              disabled={!online || path === "/"}
              onClick={() => navigate(parent(path))}
            >
              <ArrowUp />
            </button>
          </div>
          <div
            className="breadcrumbs"
            onDoubleClick={() => {
              setAddress(path);
              setAddressEdit(true);
            }}
          >
            <HardDrive size={16} />
            {addressEdit ? (
              <input
                autoFocus
                aria-label="文件路径"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                onBlur={() => setAddressEdit(false)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") navigate(address);
                  if (e.key === "Escape") setAddressEdit(false);
                }}
              />
            ) : (
              <>
                <button onClick={() => navigate("/")}>挂载目录</button>
                {path
                  .split("/")
                  .filter(Boolean)
                  .map((part, i, parts) => (
                    <span key={i}>
                      <ChevronRight size={13} />
                      <button
                        onClick={() =>
                          navigate("/" + parts.slice(0, i + 1).join("/"))
                        }
                      >
                        {part}
                      </button>
                    </span>
                  ))}
              </>
            )}
            <button
              className={`star ${favorite ? "saved" : ""}`}
              title="收藏当前目录"
              disabled={!online}
              onClick={() =>
                setFavorites((f) =>
                  favorite
                    ? f.filter((x) => !(x.id === active && x.path === path))
                    : [...f, { id: active, path }],
                )
              }
            >
              <Star size={17} />
            </button>
          </div>
          <label className="search">
            <Search size={17} />
            <input
              placeholder={`搜索 ${currentName}`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button onClick={() => setQuery("")}>
                <X size={14} />
              </button>
            )}
          </label>
        </div>
        <div className="toolbar">
          <button
            className="primary"
            disabled={path === "/" || busy}
            onClick={() => void chooseUpload()}
          >
            <Upload />
            上传文件
          </button>
          <button
            className="upload-folder"
            title="上传文件夹"
            disabled={path === "/" || busy}
            onClick={() => void chooseUpload(true)}
          >
            <ChevronDown />
          </button>
          <button
            disabled={path === "/" || busy}
            onClick={() => setDialog({ type: "mkdir", value: "新建文件夹" })}
          >
            <FolderPlus />
            新建文件夹
          </button>
          <span className="divider" />
          <button
            disabled={!selected.length}
            onClick={() => void downloadSelection()}
          >
            <Download />
            下载
          </button>
          <button
            disabled={!selected.length}
            title="复制"
            onClick={() => copySelection("copy")}
          >
            <Copy />
          </button>
          <button
            disabled={!selected.length}
            title="剪切"
            onClick={() => copySelection("move")}
          >
            <Scissors />
          </button>
          <button
            disabled={!clipboard || clipboard.id !== active || path === "/"}
            title="粘贴"
            onClick={paste}
          >
            <FileText />
          </button>
          <button
            disabled={!selected.length}
            title="删除"
            onClick={() => setDialog({ type: "delete", value: "" })}
          >
            <Trash2 />
          </button>
          <button
            title="更多操作"
            onClick={(e) => {
              e.stopPropagation();
              setContext({
                x: Math.min(e.clientX, window.innerWidth - 250),
                y: e.clientY + 16,
              });
            }}
          >
            <MoreHorizontal />
          </button>
          <div className="toolbar-right">
            <ChoiceMenu
              label="排序"
              heading="文件排序"
              value={sort}
              onChange={setSort}
              triggerClass="sort-choice-trigger"
              options={[
                {
                  value: "name",
                  label: "名称排序",
                  hint: "按文件与文件夹名称排列",
                  icon: <FileText size={16} />,
                },
                {
                  value: "time",
                  label: "修改时间",
                  hint: "按最后修改时间排列",
                  icon: <RefreshCw size={16} />,
                },
                {
                  value: "size",
                  label: "文件大小",
                  hint: "按文件占用空间排列",
                  icon: <HardDrive size={16} />,
                },
              ]}
            />
            <button title="切换升降序" onClick={() => setAsc(!asc)}>
              <ArrowUp className={asc ? "" : "rotate"} />
            </button>
            <div className="view-switch">
              {view === "grid" && (
                <ThumbnailMenu
                  value={gridSize}
                  onChange={(value) => {
                    setGridSize(value);
                    localStorage.setItem("filedesk-grid-size", value);
                  }}
                />
              )}
              <button
                title="网格视图"
                className={view === "grid" ? "selected" : ""}
                onClick={() => setView("grid")}
              >
                <LayoutGrid />
              </button>
              <button
                title="列表视图"
                className={view === "list" ? "selected" : ""}
                onClick={() => setView("list")}
              >
                <List />
              </button>
            </div>
          </div>
        </div>
        {error && (
          <div className="error-banner">
            <span>{error}</span>
            <button onClick={() => void refresh()}>重试</button>
            <button onClick={() => setError("")}>
              <X size={16} />
            </button>
          </div>
        )}
        <div className="content-wrap">
          <section
            ref={marquee.ref}
            tabIndex={-1}
            onPointerDown={marquee.onPointerDown}
            onClickCapture={(e) => {
              if (marquee.suppressClick.current) {
                e.stopPropagation();
                e.preventDefault();
              }
            }}
            className={`file-area ${dragOver ? "drag-over" : ""}`}
            onContextMenu={(e) => {
              e.preventDefault();
              setContext({
                x: Math.min(e.clientX, window.innerWidth - 250),
                y: Math.min(e.clientY, window.innerHeight - 400),
              });
            }}
          >
            <div className="file-section-heading">
              <span>
                {query ? "搜索结果" : "文件与文件夹"}
                <small>{visible.length}</small>
              </span>
              <button title="刷新 F5" onClick={refreshMedia}>
                <RefreshCw className={busy ? "spin" : ""} size={15} />
              </button>
            </div>
            {view === "list" && (
              <div className="list-heading">
                <span>名称</span>
                <span>修改时间</span>
                <span>类型</span>
                <span>大小</span>
              </div>
            )}
            {marquee.box && <div className="marquee-box" style={marquee.box} />}
            <div
              className={
                view === "grid" ? `file-grid grid-${gridSize}` : "file-list"
              }
            >
              {visible.map((entry, index) => (
                <FileEntry
                  key={entry.path}
                  id={active}
                  entry={entry}
                  index={index}
                  grid={view === "grid"}
                  thumb={view === "grid" && gridSize !== "small"}
                  thumbWidth={
                    gridSize === "huge" ? 560 : gridSize === "large" ? 420 : 360
                  }
                  prepared={!!prepared[active + entry.path]}
                  mediaRevision={mediaRevision}
                  onOpen={handleOpen}
                  onSelect={handleSelect}
                  onMenu={handleMenu}
                  onPrepare={handlePrepare}
                />
              ))}
            </div>
            {!visible.length && !busy && online && (
              <div className="empty">
                <Folder size={52} strokeWidth={1} />
                <h3>{query ? "无匹配结果" : "暂无文件"}</h3>
                {!query && path !== "/" && (
                  <button
                    className="primary"
                    onClick={() => void chooseUpload()}
                  >
                    <Upload size={16} />
                    上传文件
                  </button>
                )}
              </div>
            )}
            {starting && !online && (
              <div className="empty" role="status">
                <LoaderCircle className="spin" size={32} />
                <h3>正在登录…</h3>
              </div>
            )}
            {!starting && !online && !busy && (
              <div className="empty">
                <Server size={40} />
                <h3>未登录</h3>
              </div>
            )}
            {busy && !entries.length && (
              <div className="empty">
                <LoaderCircle className="spin" />
                <h3>正在读取…</h3>
              </div>
            )}
            {dragOver && (
              <div className="drop-overlay">
                <Upload size={42} />
                <h2>松开即可上传</h2>
                <p>上传到 {path}</p>
              </div>
            )}
          </section>
          {transferOpen && (
            <aside className="transfer-panel">
              <div className="panel-heading">
                <h3>
                  传输任务 <small>{transfers.length}</small>
                </h3>
                <button
                  title="关闭传输面板"
                  onClick={() => setTransferOpen(false)}
                >
                  <PanelRightClose size={18} />
                </button>
              </div>
              {!transfers.length ? (
                <div className="transfer-empty">
                  <ArrowDownToLine size={35} />
                  <p>暂无传输</p>
                </div>
              ) : (
                transfers.map((t) => (
                  <div className="transfer-item" key={t.id}>
                    <span className="transfer-icon">
                      {t.direction === "upload" ? (
                        <ArrowUpFromLine size={19} />
                      ) : (
                        <ArrowDownToLine size={19} />
                      )}
                    </span>
                    <div>
                      <strong title={t.name}>{t.name}</strong>
                      <p>
                        {t.status === "done"
                          ? "已完成"
                          : t.status === "error"
                            ? t.error
                            : `${size(t.done)} / ${t.total ? size(t.total) : "计算中"}`}
                      </p>
                      {t.status === "running" && (
                        <div className="progress">
                          <i
                            style={{
                              width: t.total
                                ? `${Math.min(99, (t.done / t.total) * 100)}%`
                                : "20%",
                            }}
                          />
                        </div>
                      )}
                    </div>
                    {t.status === "done" ? (
                      t.direction === "download" && t.localPath ? (
                        <button
                          className="reveal-download"
                          title="打开文件位置"
                          aria-label={`打开文件位置：${t.name}`}
                          onClick={() =>
                            void invoke("reveal_download", {
                              path: t.localPath,
                            }).catch((e) => setToast(String(e)))
                          }
                        >
                          <FolderOpen size={16} />
                          <span>打开文件位置</span>
                        </button>
                      ) : (
                        <CheckCircle2 size={17} className="success" />
                      )
                    ) : t.status === "running" ? (
                      <button
                        title="取消传输"
                        onClick={() =>
                          void invoke("cancel_transfer", { taskId: t.id })
                        }
                      >
                        <X size={15} />
                      </button>
                    ) : (
                      <X size={16} className="danger-text" />
                    )}
                  </div>
                ))
              )}
              {transfers.some((t) => t.status !== "running") && (
                <button
                  className="clear-tasks"
                  onClick={() =>
                    setTransfers((t) => t.filter((x) => x.status === "running"))
                  }
                >
                  清除已结束任务
                </button>
              )}
            </aside>
          )}
        </div>
        <footer>
          <span>
            {entries.length} 个项目
            {selected.length > 0 && (
              <>
                {" "}
                <i />
                已选择 {selected.length} 项
              </>
            )}
          </span>
          <span>
            {clipboard &&
              `${clipboard.paths.length} 项待${clipboard.action === "move" ? "移动" : "复制"} · Ctrl V 粘贴`}
            {online && <span className="footer-dot" />}
            <span className="footer-tag">fnOS</span>
          </span>
        </footer>
      </main>
      {context && (
        <div
          className="context-menu"
          style={{ left: context.x, top: Math.max(10, context.y) }}
          onClick={(e) => e.stopPropagation()}
        >
          {menu}
        </div>
      )}
      {toast && (
        <div className="toast">
          <CheckCircle2 size={17} />
          {toast}
        </div>
      )}
      {video && (
        <VideoViewer id={active} entry={video} onClose={() => setVideo(null)} />
      )}
      {preview && (
        <ImageViewer
          id={preview.id}
          files={preview.files}
          initialPath={preview.path}
          onClose={() => setPreview(null)}
        />
      )}
      {trashOpen && (
        <TrashPanel
          admin={!!authUser?.admin}
          onClose={() => setTrashOpen(false)}
          onChanged={() => {
            setTreeRevision((v) => v + 1);
            setTreeListing(null);
            void refresh();
          }}
          toast={setToast}
        />
      )}
      {auditOpen && <AuditPanel onClose={() => setAuditOpen(false)} />}
      {accountOpen && (
        <AccountPanel
          user={authUser}
          needsSetup={needsSetup}
          onClose={() => setAccountOpen(false)}
          onSession={handleSession}
          toast={setToast}
        />
      )}
      {dialog && (
        <div className="modal-backdrop">
          <form
            className="small-modal"
            onSubmit={(e) => {
              e.preventDefault();
              void runOperation(dialog.type, dialog.value);
            }}
          >
            <div className="modal-heading">
              <h2>
                {
                  {
                    mkdir: "新建文件夹",
                    rename: "重命名",
                    delete: "删除所选项目",
                    properties: "文件属性",
                    share: "分享链接",
                  }[dialog.type]
                }
              </h2>
              <button type="button" onClick={() => setDialog(null)}>
                <X size={20} />
              </button>
            </div>
            {dialog.type === "delete" ? (
              <p>
                确定删除所选的 {selected.length} 个项目？默认移入回收站，30
                天内可还原。
              </p>
            ) : dialog.type === "properties" ? (
              <div className="properties">
                <FileIcon entry={dialog.item!} large />
                <h3>{dialog.item?.name}</h3>
                <dl>
                  <dt>路径</dt>
                  <dd>{dialog.item?.path}</dd>
                  <dt>类型</dt>
                  <dd>{dialog.item?.isdir ? "文件夹" : "文件"}</dd>
                  <dt>大小</dt>
                  <dd>
                    {dialog.item?.isdir
                      ? "—"
                      : size(dialog.item?.additional?.size)}
                  </dd>
                  <dt>修改时间</dt>
                  <dd>
                    {dialog.item?.additional?.time?.mtime
                      ? new Date(
                          dialog.item.additional.time.mtime * 1000,
                        ).toLocaleString("zh-CN")
                      : "—"}
                  </dd>
                </dl>
              </div>
            ) : dialog.type === "share" ? (
              <textarea
                readOnly
                value={dialog.value}
                onFocus={(e) => e.target.select()}
              />
            ) : (
              <input
                autoFocus
                required
                value={dialog.value}
                onChange={(e) =>
                  setDialog({ ...dialog, value: e.target.value })
                }
                onFocus={(e) => e.target.select()}
              />
            )}
            <div className="modal-actions">
              <button type="button" onClick={() => setDialog(null)}>
                {["properties", "share"].includes(dialog.type)
                  ? "关闭"
                  : "取消"}
              </button>
              {dialog.type === "delete" ? (
                <>
                  <button
                    type="button"
                    className="danger"
                    disabled={busy}
                    onClick={() =>
                      void runOperation("delete", "", path, {
                        permanent: true,
                      })
                    }
                  >
                    彻底删除
                  </button>
                  <button type="submit" className="primary" disabled={busy}>
                    {busy ? "处理中…" : "移到回收站"}
                  </button>
                </>
              ) : (
                !["properties", "share"].includes(dialog.type) && (
                  <button type="submit" disabled={busy} className="primary">
                    {busy ? "处理中…" : "确定"}
                  </button>
                )
              )}
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
