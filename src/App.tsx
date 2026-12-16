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
  open,
  uploadOne,
  isTaskCancelled,
  clearTaskCancelled,
  accountsOf,
  fetchAuth,
  type WebUser,
} from "./webApi";
import AccountPanel from "./AccountPanel";
import Album from "./Album";
import AlbumSettings from "./AlbumSettings";
import type { AlbumItem } from "./albumApi";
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
  ListChecks,
  Images,
  Palette,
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
  LogOut,
  CheckCircle2,
  History,
  ChevronLeft,
  MoreVertical,
  User,
  Camera,
  ClipboardPaste,
  FolderInput,
  Info,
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
import ThemeControl from "./ThemeControl";
import DirectoryTree from "./DirectoryTree";
import ThumbnailMenu from "./ThumbnailMenu";
import ChoiceMenu from "./ChoiceMenu";
import useMarquee from "./useMarquee";
import MediaViewer, { fromEntry } from "./MediaViewer";
import FileIcon from "./FileIcon";
import FileEntry from "./FileEntry";
import TrashPanel from "./TrashPanel";
import AuditPanel from "./AuditPanel";

import { restoreSession } from "./session";
import useIsMobile from "./useIsMobile";
import MobileTabIcon from "./MobileTabIcon";
import {
  MOBILE_COLORS,
  applyMobileColor,
  readMobileColor,
  type MobileColorKey,
} from "./mobileColor";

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
  const mobile = useIsMobile();
  const [mobileTab, setMobileTab] = useState<
    "files" | "album" | "star" | "transfer" | "me"
  >("files");
  /* 桌面端相册是盖在文件区上的覆盖层 */
  const [albumOpen, setAlbumOpen] = useState(false);
  const [albumSettings, setAlbumSettings] = useState(false);
  const albumBack = useRef<(() => boolean) | null>(null);
  const [sheet, setSheet] = useState<null | {
    kind: "entry" | "page" | "create" | "color";
  }>(null);
  const [mobileColor, setMobileColor] = useState<MobileColorKey>(() =>
    readMobileColor(),
  );
  const [searchOpen, setSearchOpen] = useState(false);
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
  /* 长按刚结束的保护窗口：抬起时的那次 click 不该落到多选条按钮上 */
  const selectArmedAt = useRef(0);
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
  useEffect(() => {
    applyMobileColor(mobileColor);
  }, [mobileColor]);
  /* 首屏就绪后收起启动过渡页（index.html 的 #boot 和安卓原生过渡页） */
  useEffect(() => {
    if (starting) return;
    const w = window as unknown as {
      __fdBootStatus?: (text: string) => void;
      __fdBootDone?: () => void;
      FileDeskBridge?: { hideBoot?: () => void };
    };
    const timer = setTimeout(() => {
      w.__fdBootDone?.();
      try {
        w.FileDeskBridge?.hideBoot?.();
      } catch {
        /* 桥不可用无所谓 */
      }
    }, 80);
    return () => clearTimeout(timer);
  }, [starting]);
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
    else if (previewable(entry.name)) {
      const url = `/preview.html?path=${encodeURIComponent(entry.path)}`;
      /* 手机上不开新标签：同页打开，返回键能回到列表 */
      if (mobile) location.href = url + "&embed=1";
      else window.open(url, "_blank");
    } else setDialog({ type: "properties", item: entry, value: "" });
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
    const auth = await fetchAuth();
    const items = accountsOf(auth);
    setAccounts(items);
    return items;
  };
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const auth = await fetchAuth();
        if (!alive) return;
        const items = accountsOf(auth);
        setAccounts(items);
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
        const message = String(e instanceof Error ? e.message : e);
        setError(message);
        setEntries([]);
        /* 会话失效（改了密码/退出全部设备/管理员删号）时不留在假在线状态，直接回登录 */
        if (message.includes("请先登录")) {
          setConnected([]);
          setAccountOpen(true);
          setToast("登录已过期，请重新登录");
        }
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
  function cancelTransfer(taskId: string) {
    void invoke("cancel_transfer", { taskId }).then(() =>
      setTransfers((list) =>
        list.map((x) =>
          x.id === taskId && x.status === "running"
            ? { ...x, status: "error", error: "已取消" }
            : x,
        ),
      ),
    );
  }
  async function task(
    name: string,
    direction: "upload" | "download",
    fn: (id: string) => Promise<unknown>,
  ) {
    const id = newTaskId();
    clearTaskCancelled(id);
    setTransfers((t) => [
      { id, name, direction, done: 0, total: 0, status: "running" },
      ...t,
    ]);
    setTransferOpen(true);
    try {
      const result = await fn(id);
      setTransfers((t) =>
        t.map((x) => (x.id === id ? { ...x, status: "done" } : x)),
      );
      return result;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setTransfers((t) =>
        t.map((x) =>
          x.id === id ? { ...x, status: "error", error: message } : x,
        ),
      );
      return null;
    } finally {
      clearTaskCancelled(id);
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
    const perFile = files.map((file) => ({
      file,
      relative:
        (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
        file.name,
    }));
    const totalBytes = perFile.reduce((sum, item) => sum + item.file.size, 0);
    /* 已完成的字节 + 当前并发批次正在上传的字节，用来算整体进度 */
    const doneBytes = new Map<number, number>();
    const publishProgress = (taskId: string) => {
      let loaded = 0;
      for (const value of doneBytes.values()) loaded += value;
      setTransfers((t) =>
        t.map((x) =>
          x.id === taskId && x.status === "running"
            ? { ...x, done: loaded, total: totalBytes }
            : x,
        ),
      );
    };
    await task(name, "upload", async (taskId) => {
      const ensureDir = async (directory: string, segment: string) => {
        try {
          await invoke("operate", {
            id,
            action: "mkdir",
            paths: [],
            destination: directory,
            name: segment,
          });
        } catch {
          // 目录已存在，继续往下一级
        }
      };
      /** 先把整个批次的目录结构建好，再并发上传文件，避免并发 mkdir 互相打架 */
      const plans: { file: File; directory: string; fileName: string }[] = [];
      const created = new Set<string>();
      for (const item of perFile) {
        const segments = item.relative.split("/").filter(Boolean);
        let directory = destination;
        for (const segment of segments.slice(0, -1)) {
          const parentDir = directory;
          directory = `${directory.replace(/\/+$/, "")}/${segment}`;
          if (created.has(directory)) continue;
          created.add(directory);
          await ensureDir(parentDir, segment);
        }
        plans.push({
          file: item.file,
          directory,
          fileName: segments[segments.length - 1] || item.file.name,
        });
      }
      let cursor = 0;
      const worker = async () => {
        while (cursor < plans.length) {
          if (isTaskCancelled(taskId)) throw new Error("已取消");
          const index = cursor++;
          const plan = plans[index];
          const target = `${plan.directory.replace(/\/+$/, "")}/${plan.fileName}`;
          await uploadOne(id, target, plan.fileName, plan.file, {
            taskId,
            onProgress: (loaded) => {
              doneBytes.set(index, Math.min(loaded, plan.file.size));
              publishProgress(taskId);
            },
          });
          doneBytes.set(index, plan.file.size);
          publishProgress(taskId);
        }
      };
      /* 并发 3 路：NAS 上行有限，太多并发反而互相抢带宽、增加内存占用 */
      const concurrency = Math.min(3, plans.length);
      const results = await Promise.allSettled(
        Array.from({ length: concurrency }, () => worker()),
      );
      const failed = results.find((r) => r.status === "rejected");
      if (failed) throw (failed as PromiseRejectedResult).reason;
      return undefined;
    });
    if (activeRef.current === id && pathRef.current === destination)
      await refresh();
  }
  /* 桌面浏览器拖拽上传：直接监听 window 的 drag 事件（早先套在 Tauri 桥里，Web 版用的就是这套 DOM 实现） */
  const uploadRef = useRef(uploadPaths);
  uploadRef.current = uploadPaths;
  useEffect(() => {
    let depth = 0;
    const inside = (event: DragEvent) =>
      Boolean((event.target as Element | null)?.closest?.(".app"));
    const enter = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      depth++;
      if (online) setDragOver(true);
    };
    const over = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      if (online) setDragOver(true);
    };
    const leave = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0 || (!event.relatedTarget && inside(event) === false))
        setDragOver(false);
    };
    const drop = (event: DragEvent) => {
      if (!event.dataTransfer?.files?.length) return;
      event.preventDefault();
      depth = 0;
      setDragOver(false);
      void uploadRef.current(Array.from(event.dataTransfer.files));
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, [online]);
  async function chooseUpload(directory = false) {
    if (!online) {
      setToast("登录后即可上传文件或文件夹");
      return;
    }
    const files = await open({ multiple: true, directory });
    if (files && files.length) await uploadPaths(files);
  }
  /* 手机拍照直传：capture 会让系统直接打开相机而不是相册 */
  async function capturePhoto() {
    if (!online) {
      setToast("登录后即可上传");
      return;
    }
    const files = await open({ multiple: false, capture: true });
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
    await task(name, "download", (taskId) =>
      invoke("download", {
        id: active,
        paths: selected,
        destination: name,
        taskId,
      }),
    );
  }
  /* 相册多选下载：路径由相册给，不经过文件列表的选中态 */
  async function downloadPaths(paths: string[]) {
    if (!paths.length) return;
    if (!online) {
      setToast("请先登录后下载");
      return;
    }
    const name =
      paths.length === 1
        ? paths[0].split("/").pop() || "download"
        : `FileDesk-相册-${paths.length}项.zip`;
    await task(name, "download", (taskId) =>
      invoke("download", {
        id: active,
        paths,
        destination: name,
        taskId,
      }),
    );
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
  /* 触屏：单击打开，已在多选态时单击改为勾选/取消；长按进多选 */
  const handleTap = useCallback((entry: Entry) => {
    /* 长按抬起时那一次 click 会落到新出现的多选条上，短暂忽略 */
    if (Date.now() < selectArmedAt.current) return;
    if (!selectedRef.current.length) {
      openRef.current(entry);
      return;
    }
    setSelected((current) =>
      current.includes(entry.path)
        ? current.filter((item) => item !== entry.path)
        : [...current, entry.path],
    );
  }, []);
  /* 长按 = 选中这一项并进入多选；下载就在底部操作条上，比弹面板少一步 */
  const handleLongPress = useCallback((entry: Entry) => {
    selectArmedAt.current = Date.now() + 420;
    setSheet(null);
    setSelected((current) =>
      current.includes(entry.path) ? current : [entry.path],
    );
    navigator.vibrate?.(15);
  }, []);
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
  /* Android 壳的返回键：浮层逐层关掉 → 浏览界面逐级返回到根 → 根目录交给原生提示退出 */
  useEffect(() => {
    const host = window as unknown as { __fdBack?: () => string };
    host.__fdBack = () => {
      if (context) {
        setContext(null);
        return "1";
      }
      if (sheet) {
        setSheet(null);
        return "1";
      }
      if (dialog) {
        setDialog(null);
        return "1";
      }
      if (accountOpen) {
        setAccountOpen(false);
        return "1";
      }
      if (trashOpen) {
        setTrashOpen(false);
        return "1";
      }
      if (auditOpen) {
        setAuditOpen(false);
        return "1";
      }
      if (transferOpen) {
        setTransferOpen(false);
        return "1";
      }
      if (
        (window as unknown as { __fdMediaViewerBack?: () => boolean })
          .__fdMediaViewerBack?.()
      )
        return "1";
      if (preview) {
        setPreview(null);
        return "1";
      }
      if (video) {
        setVideo(null);
        return "1";
      }
      /* 相册自己的浮层：查看器、多选。
         必须先判前台 —— 相册组件切换 Tab 后不卸载，它的浮层状态还留着，
         不判断就会被一个用户看不见的相册把返回键吃掉。 */
      if (mobile && mobileTab === "album" && albumBack.current && albumBack.current())
        return "1";
      if (!mobile && albumOpen && albumBack.current && albumBack.current())
        return "1";
      if (albumSettings) {
        setAlbumSettings(false);
        return "1";
      }
      if (albumOpen) {
        setAlbumOpen(false);
        return "1";
      }
      if (mobileTab === "album" || mobileTab === "star") {
        setMobileTab("files");
        return "1";
      }
      if (searchOpen) {
        setSearchOpen(false);
        return "1";
      }
      if (addressEdit) {
        setAddressEdit(false);
        return "1";
      }
      if (selected.length) {
        setSelected([]);
        return "1";
      }
      /* 文件浏览界面：返回 = 退到上一级目录 */
      if (mobileTab === "files" && path !== "/") {
        navigate(parent(path));
        return "1";
      }
      /* 已经在上溯到顶：明确告诉原生"该提示退出了" */
      if (mobileTab === "files") {
        return "exit";
      }
      /* 其他 Tab（收藏/传输/我的）也在最外层：同样给 exit，
         别返回 0 —— 那会让原生走 goBack()，单页应用里等于空转一页，
         用户按返回键看起来像"刷新了一下"却没退出。 */
      if (mobile) return "exit";
      return "0";
    };
    return () => {
      delete host.__fdBack;
    };
  }, [
    context,
    sheet,
    dialog,
    accountOpen,
    trashOpen,
    auditOpen,
    transferOpen,
    preview,
    video,
    searchOpen,
    addressEdit,
    selected,
    mobileTab,
    path,
    albumOpen,
    albumSettings,
  ]);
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
  const closeSheet = () => setSheet(null);
  const canPaste = clipboard && clipboard.id === active && path !== "/";
  const mobileTop = (
    <div className="m-top">
      <div className="m-head">
        {selected.length > 0 ? (
          <>
            <button
              className="m-icon"
              aria-label="取消选择"
              onClick={() => setSelected([])}
            >
              <X size={22} />
            </button>
            <div className="m-title">
              <b>已选 {selected.length} 项</b>
              <span>
                {picked.filter((item) => item.isdir).length > 0
                  ? `${picked.filter((item) => item.isdir).length} 个文件夹 · ${picked.filter((item) => !item.isdir).length} 个文件`
                  : `${visible.length} 项可选`}
              </span>
            </div>
            <button
              className="m-textbtn"
              onClick={() =>
                setSelected(
                  selected.length === visible.length
                    ? []
                    : visible.map((item) => item.path),
                )
              }
            >
              {selected.length === visible.length ? "取消全选" : "全选"}
            </button>
          </>
        ) : (
          <>
            <button
              className="m-icon"
              aria-label={path === "/" ? "收藏" : "返回上级"}
              onClick={() => {
                if (path === "/") setMobileTab("star");
                else navigate(parent(path));
              }}
            >
              {path === "/" ? <Star size={21} fill="currentColor" strokeWidth={1.4} /> : <ChevronLeft size={24} />}
            </button>
            <div className="m-title">
              <b>{currentName}</b>
              <span>
                {online
                  ? `${visible.length} 项`
                  : starting
                    ? "正在登录…"
                    : "未登录"}
              </span>
            </div>
            <button
              className="m-icon"
              aria-label="全选当前目录"
              title="全选"
              disabled={!visible.length}
              onClick={() => {
                selectArmedAt.current = 0;
                setSelected(visible.map((item) => item.path));
              }}
            >
              <ListChecks size={20} />
            </button>
            <button
              className="m-icon"
              aria-label="搜索"
              onClick={() => {
                setSearchOpen((value) => !value);
                if (searchOpen) setQuery("");
              }}
            >
              <Search size={20} />
            </button>
            <button
              className="m-icon"
              aria-label="更多"
              onClick={() => setSheet({ kind: "page" })}
            >
              <MoreVertical size={20} />
            </button>
          </>
        )}
      </div>
      {searchOpen && (
        <div className="m-search">
          <Search size={15} />
          <input
            autoFocus
            value={query}
            placeholder={`搜索 ${currentName}`}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button aria-label="清除搜索" onClick={() => setQuery("")}>
              <X size={15} />
            </button>
          )}
        </div>
      )}
      <div className="m-chips">
        <button
          className={`m-chip ${path === "/" ? "on" : ""}`}
          onClick={() => navigate("/")}
        >
          挂载目录
        </button>
        {path
          .split("/")
          .filter(Boolean)
          .map((part, i, parts) => (
            <button
              key={i}
              className={`m-chip ${i === parts.length - 1 ? "on" : ""}`}
              onClick={() =>
                navigate("/" + parts.slice(0, i + 1).join("/"))
              }
            >
              {part}
            </button>
          ))}
        {canPaste && (
          <button className="m-paste" onClick={paste}>
            <ClipboardPaste size={13} />
            粘贴 {clipboard!.paths.length}
          </button>
        )}
      </div>
    </div>
  );

  const registerAlbumBack = useCallback(
    (handler: (() => boolean) | null) => {
      albumBack.current = handler;
    },
    [],
  );
  const albumView = (
    <Album
      admin={!!authUser?.admin}
      active={mobile ? mobileTab === "album" : albumOpen}
      onDownload={(paths) => void downloadPaths(paths)}
      onOpenVideo={(item) =>
        setVideo({
          name: item.name,
          path: item.path,
          isdir: false,
          additional: {
            size: 0,
            time: { mtime: item.takenAt },
            type: item.name.split(".").pop() || "file",
          },
        })
      }
      onRegisterBack={registerAlbumBack}
      onOpenSettings={() => setAlbumSettings(true)}
    />
  );

  const mobileStarPage = (
    <div className="m-page">
      <div className="m-page-head m-page-head-back">
        <button
          className="m-icon"
          aria-label="返回文件"
          onClick={() => setMobileTab("files")}
        >
          <ChevronLeft size={24} />
        </button>
        <h2>收藏与位置</h2>
      </div>
      <div className="m-page-body">
        <div className="m-group">快速访问</div>
        {favorites
          .filter((f) => f.id === active)
          .map((f) => (
            <button
              key={f.path}
              className="m-row"
              onClick={() => {
                navigate(f.path);
                setMobileTab("files");
              }}
            >
              <Star size={18} />
              <span className="m-row-text">
                <b>{f.path.split("/").pop() || "挂载目录"}</b>
                <span>{f.path}</span>
              </span>
              <ChevronRight size={16} />
            </button>
          ))}
        {!favorites.some((f) => f.id === active) && (
          <p className="m-hint">
            还没有收藏。进入某个目录后点右上角 ⋯ → 收藏目录，就会出现在这里。
          </p>
        )}
        <div className="m-group">挂载目录</div>
        {roots.map((r) => (
          <button
            key={r.path}
            className="m-row"
            onClick={() => {
              navigate(r.path);
              setMobileTab("files");
            }}
          >
            <HardDrive size={18} />
            <span className="m-row-text">
              <b>{r.name}</b>
              <span>{r.path}</span>
            </span>
            <ChevronRight size={16} />
          </button>
        ))}
        {!roots.length && (
          <p className="m-hint">
            {online ? "未挂载目录" : "登录后这里会列出所有挂载目录"}
          </p>
        )}
      </div>
    </div>
  );

  const mobileTransferPage = (
    <div className="m-page">
      <div className="m-page-head">
        <h2>传输</h2>
      </div>
      <div className="m-page-body">
        {!transfers.length && <p className="m-hint">暂无传输任务。</p>}
        {transfers.map((t) => (
          <div className="m-job" key={t.id}>
            <div className="m-job-head">
              <b title={t.name}>{t.name}</b>
              <span>
                {t.status === "done"
                  ? "已完成"
                  : t.status === "error"
                    ? "失败"
                    : t.total
                      ? `${Math.min(99, Math.round((t.done / t.total) * 100))}%`
                      : "进行中"}
              </span>
              {t.status === "running" && (
                <button
                  className="m-icon"
                  aria-label="取消传输"
                  onClick={() => cancelTransfer(t.id)}
                >
                  <X size={16} />
                </button>
              )}
            </div>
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
            {t.status === "error" && (
              <p className="m-hint" style={{ padding: "6px 0 0" }}>
                {t.error}
              </p>
            )}
          </div>
        ))}
        {transfers.some((t) => t.status !== "running") && (
          <button
            className="m-row"
            style={{ justifyContent: "center" }}
            onClick={() =>
              setTransfers((list) =>
                list.filter((x) => x.status === "running"),
              )
            }
          >
            清除已结束任务
          </button>
        )}
      </div>
    </div>
  );

  /* Android 壳注入的原生桥；纯浏览器里为 null，相关入口整块不渲染 */
  const appBridge = useMemo(() => {
    const bridge = (
      window as unknown as {
        FileDeskBridge?: {
          checkUpdate?: () => void;
          openSettings?: () => void;
          setThemeColor?: (value: string) => void;
          getVersion?: () => string;
          getServerUrl?: () => string;
        };
      }
    ).FileDeskBridge;
    return bridge || null;
  }, []);
  const appMeta = useMemo(() => {
    if (!appBridge) {
      return null;
    }
    let version = "";
    let server = "";
    try {
      version = appBridge.getVersion?.() || "";
    } catch {
      version = "";
    }
    try {
      server = appBridge.getServerUrl?.() || "";
    } catch {
      server = "";
    }
    return { version: version || "1.0.0", server };
  }, [appBridge]);

  const mobileMePage = (
    <div className="m-page">
      <div className="m-page-head">
        <h2>我的</h2>
      </div>
      <div className="m-page-body">
        <button
          className="m-account-card"
          onClick={() => editAccount(account || blankAccount)}
        >
          <span className="server-badge">
            <Server size={22} />
            <i />
          </span>
          <span className="m-row-text">
            <b>{account?.name || authUser?.username || "未登录"}</b>
            <span>
              {account
                ? `${account.username} · ${online ? "已连接" : "未连接"}`
                : "点按登录"}
            </span>
          </span>
          <ChevronRight size={16} />
        </button>
        <button
          className="m-row"
          disabled={!online}
          onClick={() => setTrashOpen(true)}
        >
          <Trash2 size={18} />
          <span className="m-row-text">
            <b>回收站</b>
            <span>删除的文件 30 天内可还原</span>
          </span>
          <ChevronRight size={16} />
        </button>
        {authUser?.admin && (
          <button className="m-row" onClick={() => setAuditOpen(true)}>
            <History size={18} />
            <span className="m-row-text">
              <b>审计日志</b>
              <span>登录与文件操作记录</span>
            </span>
            <ChevronRight size={16} />
          </button>
        )}
        {authUser?.admin && (
          <button className="m-row" onClick={() => setAlbumSettings(true)}>
            <Images size={18} />
            <span className="m-row-text">
              <b>相册设置</b>
              <span>目录、扫描与缩略图预生成</span>
            </span>
            <ChevronRight size={16} />
          </button>
        )}
        {appBridge && appMeta && (
          <>
            <div className="m-group">应用</div>
            <button className="m-row" onClick={() => appBridge.checkUpdate?.()}>
              <RefreshCw size={18} />
              <span className="m-row-text">
                <b>检查更新</b>
                <span>安卓客户端 {appMeta.version}</span>
              </span>
              <ChevronRight size={16} />
            </button>
            <button className="m-row" onClick={() => appBridge.openSettings?.()}>
              <Server size={18} />
              <span className="m-row-text">
                <b>服务器地址</b>
                <span>{appMeta.server || location.host}</span>
              </span>
              <ChevronRight size={16} />
            </button>
          </>
        )}
        <div className="m-group">外观</div>
        <button
          className="m-row m-row-color"
          onClick={() => setSheet({ kind: "color" })}
        >
          <Palette size={18} />
          <span className="m-row-text">
            <b>主题颜色</b>
            <span>
              {MOBILE_COLORS.find((c) => c.key === mobileColor)?.label || "蓝"} ·
              当前
            </span>
          </span>
          <span
            className="m-color-dot"
            style={{
              background:
                MOBILE_COLORS.find((c) => c.key === mobileColor)?.hex ||
                "#4d86e8",
            }}
          />
          <ChevronRight size={16} />
        </button>
        <div className="m-group">关于</div>
        <div className="m-row">
          <Info size={18} />
          <span className="m-row-text">
            <b>蓝乔文件</b>
            <span>{online ? location.host : "未连接服务器"}</span>
          </span>
        </div>
      </div>
    </div>
  );

  const mobileTabs = (
    <div className="m-tabs">
      <button
        className={`m-tab ${mobileTab === "files" ? "on" : ""}`}
        onClick={() => {
          setMobileTab("files");
          setSheet(null);
        }}
      >
        <MobileTabIcon name="files" active={mobileTab === "files"} />
        <span>文件</span>
      </button>
      <button
        className={`m-tab ${mobileTab === "album" ? "on" : ""}`}
        onClick={() => {
          setMobileTab("album");
          setSheet(null);
          setSelected([]);
        }}
      >
        <MobileTabIcon name="album" active={mobileTab === "album"} />
        <span>相册</span>
      </button>
      <button
        className={`m-tab ${mobileTab === "transfer" ? "on" : ""}`}
        onClick={() => {
          setMobileTab("transfer");
          setSheet(null);
          setSelected([]);
        }}
      >
        <MobileTabIcon name="transfer" active={mobileTab === "transfer"} />
        <span>传输</span>
        {running > 0 && <b>{running}</b>}
      </button>
      <button
        className={`m-tab ${mobileTab === "me" ? "on" : ""}`}
        onClick={() => {
          setMobileTab("me");
          setSheet(null);
          setSelected([]);
        }}
      >
        <MobileTabIcon name="me" active={mobileTab === "me"} />
        <span>我的</span>
      </button>
    </div>
  );

  /* 长按抬起的那一次点击不能触发操作条上的按钮，否则会误删/误下载 */
  const guarded = (action: () => void) => () => {
    if (Date.now() < selectArmedAt.current) return;
    action();
  };
  const mobileSelectBar =
    mobile && selected.length > 0 && !sheet ? (
      <div className="m-selectbar">
        <div className="m-selectbar-body">
          <button onClick={guarded(() => void downloadSelection())}>
            <Download size={19} />
            下载
          </button>
          <button onClick={guarded(() => copySelection("copy"))}>
            <Copy size={19} />
            复制
          </button>
          <button onClick={guarded(() => copySelection("move"))}>
            <Scissors size={19} />
            移动
          </button>
          <button
            disabled={picked.length !== 1}
            onClick={guarded(() => {
              if (picked[0]) setDialog({ type: "rename", value: picked[0].name });
            })}
          >
            <Pencil size={19} />
            重命名
          </button>
          <button onClick={guarded(() => setSheet({ kind: "entry" }))}>
            <MoreHorizontal size={19} />
            更多
          </button>
          <button
            className="danger"
            onClick={guarded(() => setDialog({ type: "delete", value: "" }))}
          >
            <Trash2 size={19} />
            删除
          </button>
        </div>
      </div>
    ) : null;

  const mobileFab =
    mobile && mobileTab === "files" && !selected.length && !sheet && path !== "/" ? (
      <button
        className="m-fab"
        aria-label="添加内容"
        onClick={() => setSheet({ kind: "create" })}
      >
        <Plus size={24} />
      </button>
    ) : null;

  const sheetView = (() => {
    if (!sheet) return null;
    if (sheet.kind === "create") {
      return (
        <>
          <div className="m-sheet-head">
            <span className="m-sheet-icon">
              <Plus size={20} />
            </span>
            <span className="m-sheet-title">
              <b>添加内容</b>
              <span>{path === "/" ? "先进入一个文件夹" : `到 ${currentName}`}</span>
            </span>
          </div>
          <div className="m-actions">
            <button
              disabled={path === "/"}
              onClick={() => {
                closeSheet();
                void chooseUpload();
              }}
            >
              <span className="m-act-icon">
                <Upload size={19} />
              </span>
              上传文件
            </button>
            <button
              disabled={path === "/"}
              onClick={() => {
                closeSheet();
                void capturePhoto();
              }}
            >
              <span className="m-act-icon">
                <Camera size={19} />
              </span>
              拍照上传
            </button>
            <button
              disabled={path === "/"}
              onClick={() => {
                closeSheet();
                void chooseUpload(true);
              }}
            >
              <span className="m-act-icon">
                <FolderInput size={19} />
              </span>
              上传文件夹
            </button>
            <button
              disabled={path === "/"}
              onClick={() => {
                closeSheet();
                setDialog({ type: "mkdir", value: "新建文件夹" });
              }}
            >
              <span className="m-act-icon">
                <FolderPlus size={19} />
              </span>
              新建文件夹
            </button>
          </div>
        </>
      );
    }
    if (sheet.kind === "color") {
      return (
        <>
          <div className="m-sheet-head">
            <span className="m-sheet-icon">
              <Palette size={20} />
            </span>
            <span className="m-sheet-title">
              <b>主题颜色</b>
              <span>只改强调色，米白底色保持不变</span>
            </span>
          </div>
          <div className="m-colors">
            {MOBILE_COLORS.map((color) => (
              <button
                key={color.key}
                className={`m-color ${mobileColor === color.key ? "on" : ""}`}
                aria-pressed={mobileColor === color.key}
                onClick={() => {
                  setMobileColor(color.key);
                  setSheet(null);
                }}
              >
                <span
                  className="m-color-circle"
                  style={{ background: color.hex }}
                >
                  {mobileColor === color.key && <CheckCircle2 size={20} />}
                </span>
                <b>{color.label}</b>
                <i>{color.hint}</i>
              </button>
            ))}
          </div>
          <button
            className="m-colors-done"
            onClick={closeSheet}
          >
            完成
          </button>
        </>
      );
    }
    if (sheet.kind === "entry" && picked.length) {
      const one = picked.length === 1 ? picked[0] : null;
      return (
        <>
          <div className="m-sheet-head">
            <span className="m-sheet-icon">
              {one ? <FileIcon entry={one} /> : <Copy size={20} />}
            </span>
            <span className="m-sheet-title">
              <b>{one ? one.name : `已选 ${picked.length} 项`}</b>
              <span>
                {one
                  ? one.isdir
                    ? "文件夹"
                    : size(one.additional?.size)
                  : "批量操作"}
              </span>
            </span>
          </div>
          <div className="m-actions">
            <button
              disabled={!one}
              onClick={() => {
                closeSheet();
                if (one) openEntry(one);
              }}
            >
              <span className="m-act-icon">
                <FolderOpen size={19} />
              </span>
              打开
            </button>
            <button
              onClick={() => {
                closeSheet();
                void downloadSelection();
              }}
            >
              <span className="m-act-icon">
                <Download size={19} />
              </span>
              下载
            </button>
            <button
              onClick={() => {
                closeSheet();
                void share();
              }}
            >
              <span className="m-act-icon">
                <Link size={19} />
              </span>
              分享
            </button>
            <button
              disabled={!one}
              onClick={() => {
                closeSheet();
                if (one) setDialog({ type: "rename", value: one.name });
              }}
            >
              <span className="m-act-icon">
                <Pencil size={19} />
              </span>
              重命名
            </button>
            <button
              onClick={() => {
                closeSheet();
                copySelection("copy");
              }}
            >
              <span className="m-act-icon">
                <Copy size={19} />
              </span>
              复制
            </button>
            <button
              onClick={() => {
                closeSheet();
                copySelection("move");
              }}
            >
              <span className="m-act-icon">
                <Scissors size={19} />
              </span>
              剪切
            </button>
            <button
              disabled={!one}
              onClick={() => {
                closeSheet();
                if (one) setDialog({ type: "properties", item: one, value: "" });
              }}
            >
              <span className="m-act-icon">
                <Info size={19} />
              </span>
              属性
            </button>
            <button
              className="danger"
              onClick={() => {
                closeSheet();
                setDialog({ type: "delete", value: "" });
              }}
            >
              <span className="m-act-icon">
                <Trash2 size={19} />
              </span>
              删除
            </button>
          </div>
        </>
      );
    }
    return (
      <>
        <div className="m-sheet-head">
          <span className="m-sheet-icon">
            <MoreVertical size={20} />
          </span>
          <span className="m-sheet-title">
            <b>{currentName}</b>
            <span>{path}</span>
          </span>
        </div>
        <div className="m-actions">
          <button
            disabled={path === "/"}
            onClick={() => {
              closeSheet();
              setDialog({ type: "mkdir", value: "新建文件夹" });
            }}
          >
            <span className="m-act-icon">
              <FolderPlus size={19} />
            </span>
            新建文件夹
          </button>
          <button
            disabled={!visible.length}
            onClick={() => {
              closeSheet();
              setSelected(visible.map((e) => e.path));
            }}
          >
            <span className="m-act-icon">
              <CheckCircle2 size={19} />
            </span>
            全选
          </button>
          <button
            onClick={() => {
              closeSheet();
              refreshMedia();
            }}
          >
            <span className="m-act-icon">
              <RefreshCw size={19} />
            </span>
            刷新
          </button>
          <button
            disabled={!online}
            onClick={() => {
              closeSheet();
              setFavorites((list) =>
                favorite
                  ? list.filter((x) => !(x.id === active && x.path === path))
                  : [...list, { id: active, path }],
              );
            }}
          >
            <span className="m-act-icon">
              <Star size={19} />
            </span>
            {favorite ? "取消收藏" : "收藏目录"}
          </button>
        </div>
        <div className="m-sheet-label">排序</div>
        <div className="m-sheet-row">
          {(
            [
              ["name", "名称"],
              ["time", "时间"],
              ["size", "大小"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              className={sort === value ? "on" : ""}
              onClick={() => setSort(value)}
            >
              {label}
            </button>
          ))}
          <button onClick={() => setAsc(!asc)}>{asc ? "升序 ↑" : "降序 ↓"}</button>
        </div>
        <div className="m-sheet-label">视图</div>
        <div className="m-sheet-row">
          <button
            className={view === "grid" ? "on" : ""}
            onClick={() => setView("grid")}
          >
            <LayoutGrid size={15} />
            网格
          </button>
          <button
            className={view === "list" ? "on" : ""}
            onClick={() => setView("list")}
          >
            <List size={15} />
            列表
          </button>
        </div>
      </>
    );
  })();

  const mobileSheetLayer = sheet ? (
    /* 用 pointerdown 而不是 click：长按抬手产生的那次 click 不会命中已打开的遮罩 */
    <div
      className="m-sheet-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) closeSheet();
      }}
    >
      <div
        className="m-sheet"
        role="dialog"
        aria-modal="true"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="m-grab" />
        {sheetView}
        {sheet.kind !== "color" && (
          <button className="m-sheet-cancel" onClick={closeSheet}>
            取消
          </button>
        )}
      </div>
    </div>
  ) : null;

  return (
    <div
      className={`app${mobile ? " mobile" : ""}`}
      data-tab={mobileTab}
      onClick={() => context && setContext(null)}
    >
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-icon">
            <Folder size={23} />
          </span>
          <b>蓝乔文件</b>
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
            className={albumOpen ? "nav-item active" : "nav-item"}
            disabled={!online}
            onClick={() => setAlbumOpen(true)}
          >
            <Images size={17} />
            相册
          </button>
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
        {mobile && mobileTop}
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
            onPointerDown={mobile ? undefined : marquee.onPointerDown}
            onClickCapture={(e) => {
              if (marquee.suppressClick.current) {
                e.stopPropagation();
                e.preventDefault();
              }
            }}
            className={`file-area ${dragOver ? "drag-over" : ""}`}
            onContextMenu={(e) => {
              e.preventDefault();
              if (mobile) return;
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
                  thumb={view === "grid" && (mobile || gridSize !== "small")}
                  thumbWidth={
                    gridSize === "huge" ? 560 : gridSize === "large" ? 420 : 360
                  }
                  mediaRevision={mediaRevision}
                  onOpen={handleOpen}
                  onSelect={handleSelect}
                  onMenu={handleMenu}
                  touch={mobile}
                  selecting={selected.length > 0}
                  onTap={handleTap}
                  onLongPress={handleLongPress}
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
                      <CheckCircle2 size={17} className="success" />
                    ) : t.status === "running" ? (
                      <button
                        title="取消传输"
                        onClick={() => cancelTransfer(t.id)}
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
      {/* 相册常驻挂载：切 Tab 只隐藏，不卸载，回来还在原来的位置 */}
      {mobile && (
        <div
          className="album-page"
          style={mobileTab === "album" ? undefined : { display: "none" }}
        >
          {albumView}
        </div>
      )}
      {mobile && albumSettings && (
        <div className="album-settings-page">
          <AlbumSettings onClose={() => setAlbumSettings(false)} />
        </div>
      )}
      {mobile && mobileTab === "star" && mobileStarPage}
      {mobile && mobileTab === "transfer" && mobileTransferPage}
      {mobile && mobileTab === "me" && mobileMePage}
      {mobile &&
        !(mobileTab === "files" && selected.length > 0) &&
        mobileTabs}
      {mobileTab === "files" && mobileFab}
      {mobileTab === "files" && mobileSelectBar}
      {mobile && mobileSheetLayer}
      {!mobile && albumOpen && <div className="album-overlay">{albumView}</div>}
      {!mobile && albumSettings && (
        <div
          className="album-settings-dialog"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) setAlbumSettings(false);
          }}
        >
          <AlbumSettings onClose={() => setAlbumSettings(false)} />
        </div>
      )}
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
        <MediaViewer
          id={active}
          items={[fromEntry(video)]}
          initialPath={video.path}
          onClose={() => setVideo(null)}
        />
      )}
      {preview && (
        <MediaViewer
          id={preview.id}
          items={preview.files.map(fromEntry)}
          initialPath={preview.path}
          source="fs"
          onClose={() => setPreview(null)}
          onDownload={(one) => void downloadPaths([one.path])}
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
