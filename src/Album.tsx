import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  Download,
  Images,
  LoaderCircle,
  Play,
  Settings,
  X,
} from "lucide-react";
import {
  albumMonths,
  albumPhotoUrl,
  albumStatus,
  albumTimeline,
  type AlbumGroup,
  type AlbumItem,
  type AlbumMonth,
  type AlbumStatus,
} from "./albumApi";
import MediaViewer, { toMediaItem } from "./MediaViewer";
import {
  clampCols,
  colsFromPinch,
  exactDateLabel,
  monthIndexAtRatio,
  monthScale,
  ratioAtMonth,
  scrubLabel,
} from "./albumGestures";
import type { Entry } from "./model";

const PAGE = 300;
/** 已加载条目上限：3 万张全量塞进 DOM 会把手机 WebView 拖死 */
const MAX_ITEMS = 4000;
const LONG_PRESS_MS = 450;
/** 手指抖动容差：小于它不算移动，否则长按永远等不到 450ms */
const MOVE_TOLERANCE = 14;
const THUMB = 400;
const PREVIEW = 2048;

const WEEK = "日一二三四五六";

function dayStart(value: Date) {
  return new Date(
    value.getFullYear(),
    value.getMonth(),
    value.getDate(),
  ).getTime();
}

function dateLabel(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  const target = new Date(year, month - 1, day);
  const now = new Date();
  const diff = Math.round((dayStart(now) - dayStart(target)) / 86_400_000);
  const week = `周${WEEK[target.getDay()]}`;
  if (diff === 0) return `今天 · ${month}月${day}日 ${week}`;
  if (diff === 1) return `昨天 · ${month}月${day}日 ${week}`;
  if (year === now.getFullYear()) return `${month}月${day}日 ${week}`;
  return `${year}年${month}月${day}日 ${week}`;
}

function duration(seconds: number) {
  if (!seconds) return "";
  const minutes = Math.floor(seconds / 60);
  const rest = String(Math.round(seconds % 60)).padStart(2, "0");
  return `${minutes}:${rest}`;
}

function extension(name: string) {
  const ext = name.split(".").pop() || "";
  return ext.length <= 5 ? ext.toUpperCase() : "";
}

/** 服务端游标格式：拍摄时间|路径 */
function cursorOf(item: AlbumItem) {
  return `${item.takenAt}|${item.path}`;
}

function countItems(groups: AlbumGroup[]) {
  let total = 0;
  for (const group of groups) total += group.items.length;
  return total;
}

/** 接上另一页，跨页时同一天合并成一组 */
function joinGroups(
  base: AlbumGroup[],
  incoming: AlbumGroup[],
  at: "end" | "start",
): AlbumGroup[] {
  if (!base.length) return incoming;
  if (!incoming.length) return base;
  if (at === "end") {
    const out = [...base];
    for (const group of incoming) {
      const last = out[out.length - 1];
      if (last.date === group.date)
        out[out.length - 1] = {
          date: last.date,
          items: [...last.items, ...group.items],
        };
      else out.push(group);
    }
    return out;
  }
  const out = [...incoming];
  for (let i = base.length - 1; i >= 0; i--) {
    const group = base[i];
    const first = out[0];
    if (first.date === group.date)
      out[0] = { date: first.date, items: [...group.items, ...first.items] };
    else out.unshift(group);
  }
  return out;
}

/** 超出上限时从远端丢整组，保留正在看的那一侧 */
function trimWindow(groups: AlbumGroup[], grow: "down" | "up") {
  let total = countItems(groups);
  if (total <= MAX_ITEMS) return groups;
  if (grow === "down") {
    let from = 0;
    while (from < groups.length - 1 && total > MAX_ITEMS) {
      total -= groups[from].items.length;
      from++;
    }
    return groups.slice(from);
  }
  let to = groups.length;
  while (to > 1 && total > MAX_ITEMS) {
    to--;
    total -= groups[to].items.length;
  }
  return groups.slice(0, to);
}

function toEntry(item: AlbumItem): Entry {
  return {
    name: item.name,
    path: item.path,
    isdir: false,
    additional: {
      size: 0,
      time: { mtime: item.takenAt },
      type: item.name.split(".").pop() || "file",
    },
  };
}

/** 只给可见区域附近的图发请求，避免快速跨年后旧位置的大量 lazy 请求堵住当前屏。 */
function TileImage({ item }: { item: AlbumItem }) {
  const ref = useRef<HTMLSpanElement>(null);
  const visible = useRef(false);
  const retryTimer = useRef(0);
  const [nearby, setNearby] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const url = albumPhotoUrl(item.path, THUMB);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        const inside = entry.isIntersecting;
        visible.current = inside;
        setNearby(inside);
      },
      /* 只预加载前后一小段，不把 4000 条窗口都变成网络请求 */
      { rootMargin: "280px 0px", threshold: 0.01 },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      visible.current = false;
      if (retryTimer.current) window.clearTimeout(retryTimer.current);
    };
  }, []);

  if (failed)
    return (
      <span
        ref={ref}
        className="album-fallback"
        role="button"
        aria-label={`重新加载 ${item.name} 的缩略图`}
        onClick={(event) => {
          event.stopPropagation();
          setFailed(false);
          setLoaded(false);
          setAttempt((value) => value + 1);
        }}
      >
        <i>
          {extension(item.name) || (item.kind === "video" ? "视频" : "图片")}
        </i>
        <small>轻触重试</small>
      </span>
    );
  return (
    <span
      ref={ref}
      className={`album-thumb${nearby && !loaded ? " loading" : ""}`}
    >
      {nearby && (
        <img
          key={attempt}
          decoding="async"
          src={url}
          alt=""
          draggable={false}
          onLoad={() => setLoaded(true)}
          onError={() => {
            if (retryTimer.current) window.clearTimeout(retryTimer.current);
            /* 弱网或服务正在生成时自动再试一次，不永久留下一块空白 */
            if (attempt === 0) {
              retryTimer.current = window.setTimeout(() => {
                if (visible.current) setAttempt(1);
              }, 700);
            } else setFailed(true);
          }}
        />
      )}
    </span>
  );
}

export default function Album({
  admin,
  active = true,
  onDownload,
  onOpenVideo,
  onOpenSettings,
  onRegisterBack,
}: {
  admin?: boolean;
  /** 切走别的 Tab 时为 false：组件不卸载，只是隐藏，回来还在原位 */
  active?: boolean;
  onDownload: (paths: string[]) => void;
  onOpenVideo: (item: AlbumItem) => void;
  onOpenSettings?: () => void;
  /** 返回键接管：相册有浮层时先关浮层，返回 true 表示已消化 */
  onRegisterBack?: (handler: (() => boolean) | null) => void;
}) {
  const [groups, setGroups] = useState<AlbumGroup[]>([]);
  const [moreUp, setMoreUp] = useState(false);
  const [moreDown, setMoreDown] = useState(false);
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState<AlbumStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [viewing, setViewing] = useState<string | null>(null);
  const [jumping, setJumping] = useState(false);
  const [months, setMonths] = useState<AlbumMonth[]>([]);
  const [openedAt, setOpenedAt] = useState(0);
  const [cols, setCols] = useState(() => {
    try {
      const saved = Number(localStorage.getItem("fd.album.cols"));
      return clampCols(saved || 3);
    } catch {
      return 3;
    }
  });
  const [colHint, setColHint] = useState(0);
  /** 滑块按住时显示的日期气泡；null 表示没有在拖 */
  const [scrubInfo, setScrubInfo] = useState<{
    title: string;
    sub: string;
  } | null>(null);
  const [scrubbingUI, setScrubbingUI] = useState(false);

  const busy = useRef(false);
  const requestVersion = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const activeAt = useRef<string | null>(null);
  const queuedJump = useRef<string | null>(null);
  /** 定位当帧不自动补页；一旦用户滚动过，顶部恢复正常双向分页。 */
  const autoUpReady = useRef(true);
  const scroller = useRef<HTMLDivElement>(null);
  const scrubBar = useRef<HTMLDivElement>(null);
  const colsRef = useRef(cols);
  const scrubbing = useRef(false);
  const scrubPoint = useRef({ x: 0, y: 0 });
  const scrubMonth = useRef("");
  const scrubRaf = useRef(0);
  const scrubText = useRef<HTMLDivElement>(null);
  const colHintTimer = useRef(0);
  const topSentinel = useRef<HTMLDivElement>(null);
  const bottomSentinel = useRef<HTMLDivElement>(null);
  const press = useRef({ timer: 0, x: 0, y: 0, firedAt: 0 });
  /** 增删内容前后锚定同一张图，用它的位移来稳住滚动位置 */
  const anchor = useRef<{ path: string; top: number } | { reset: true } | null>(
    null,
  );
  const windowRef = useRef<AlbumGroup[]>([]);

  const commit = useCallback((next: AlbumGroup[]) => {
    windowRef.current = next;
    setGroups(next);
  }, []);

  /** 提交前记下视口顶部那张图，提交后按它的位移补 scrollTop */
  const captureAnchor = useCallback((reset: boolean) => {
    const node = scroller.current;
    if (!node) return;
    if (reset) {
      anchor.current = { reset: true };
      return;
    }
    const top = node.getBoundingClientRect().top;
    for (const el of node.querySelectorAll<HTMLElement>(".album-tile")) {
      if (el.getBoundingClientRect().bottom > top + 4) {
        anchor.current = {
          path: el.dataset.path || "",
          top: el.getBoundingClientRect().top,
        };
        return;
      }
    }
    anchor.current = null;
  }, []);

  const stopPress = useCallback(() => {
    if (press.current.timer) {
      clearTimeout(press.current.timer);
      press.current.timer = 0;
    }
  }, []);

  /** 列数变化会让整页重排，提交前锚定视口顶部那张图 */
  const applyCols = useCallback(
    (value: number) => {
      const next = clampCols(value);
      if (next === colsRef.current) return;
      captureAnchor(false);
      colsRef.current = next;
      setCols(next);
      setColHint(next);
      navigator.vibrate?.(8);
      try {
        localStorage.setItem("fd.album.cols", String(next));
      } catch {
        /* 隐私模式下写不进去，不影响使用 */
      }
      if (colHintTimer.current) window.clearTimeout(colHintTimer.current);
      colHintTimer.current = window.setTimeout(() => setColHint(0), 900);
    },
    [captureAnchor],
  );

  useEffect(() => {
    colsRef.current = cols;
  }, [cols]);

  const load = useCallback(
    async (mode: "reset" | "down" | "up", at = ""): Promise<void> => {
      if (mode === "reset") {
        /* 拖回正在加载的月份不再重新发请求，避免最后目标反复被中止 */
        if (activeAt.current === at || queuedJump.current === at) return;
        const version = ++requestVersion.current;
        /* 快滑只保留最后一个目标月。中止旧请求，避免 2023 的响应覆盖 2024。 */
        if (busy.current) {
          queuedJump.current = at;
          activeRequest.current?.abort();
          return;
        }
        /* 与触屏类型无关：所有设备跳转后都能向上补回较新的照片。 */
        autoUpReady.current = !at;
        busy.current = true;
        setLoading(true);
        const controller = new AbortController();
        activeRequest.current = controller;
        activeAt.current = at;
        try {
          const page = await albumTimeline(
            { at, limit: PAGE },
            controller.signal,
          );
          if (version !== requestVersion.current) return;
          captureAnchor(true);
          commit(page.groups);
          /* 关键：跳到旧月份不代表它前面没有照片，向上游标必须保留。 */
          setMoreUp(!!page.nextAfter);
          setMoreDown(!!page.nextBefore);
          setTotal(page.total);
          setError("");
        } catch (e) {
          if (
            !controller.signal.aborted &&
            version === requestVersion.current
          ) {
            anchor.current = null;
            setError(String(e));
          }
        } finally {
          if (activeRequest.current === controller) {
            activeRequest.current = null;
            activeAt.current = null;
          }
          busy.current = false;
          setLoading(false);
          if (queuedJump.current !== null) {
            const nextAt = queuedJump.current;
            queuedJump.current = null;
            void load("reset", nextAt);
          }
        }
        return;
      }

      if (busy.current || queuedJump.current !== null || scrubbing.current)
        return;
      const current = windowRef.current;
      const first = current[0]?.items[0];
      const last = current[current.length - 1]?.items.slice(-1)[0];
      if (mode === "down" && !last) return;
      if (mode === "up" && !first) return;

      busy.current = true;
      setLoading(true);
      const version = requestVersion.current;
      const controller = new AbortController();
      activeRequest.current = controller;
      activeAt.current = null;
      try {
        const page = await albumTimeline(
          mode === "up"
            ? { after: cursorOf(first), limit: PAGE }
            : { before: cursorOf(last), limit: PAGE },
          controller.signal,
        );
        if (version !== requestVersion.current) return;
        let next: AlbumGroup[];
        if (mode === "up") {
          const merged = joinGroups(page.groups, current, "start");
          next = trimWindow(merged, "up");
          setMoreUp(!!page.nextAfter);
          if (next.length < merged.length) setMoreDown(true);
        } else {
          const merged = joinGroups(current, page.groups, "end");
          next = trimWindow(merged, "down");
          setMoreDown(!!page.nextBefore);
          if (next.length < merged.length) setMoreUp(true);
        }
        /* 提交前锚定：此刻 DOM 还是旧的，量出来的位置才准 */
        captureAnchor(false);
        commit(next);
        setTotal(page.total);
        setError("");
      } catch (e) {
        if (!controller.signal.aborted && version === requestVersion.current) {
          anchor.current = null;
          setError(String(e));
        }
      } finally {
        if (activeRequest.current === controller) {
          activeRequest.current = null;
          activeAt.current = null;
        }
        busy.current = false;
        setLoading(false);
        if (queuedJump.current !== null) {
          const nextAt = queuedJump.current;
          queuedJump.current = null;
          void load("reset", nextAt);
        }
      }
    },
    [captureAnchor, commit],
  );

  /* 增删分组后把滚动位置补回去，否则往上翻会瞬间跳走 */
  useLayoutEffect(() => {
    const node = scroller.current;
    const pending = anchor.current;
    anchor.current = null;
    if (!node || !pending) return;
    if ("reset" in pending) {
      node.scrollTop = 0;
      return;
    }
    if (!pending.path) return;
    const el = node.querySelector<HTMLElement>(
      `[data-path="${CSS.escape(pending.path)}"]`,
    );
    if (!el) return;
    const delta = el.getBoundingClientRect().top - pending.top;
    if (delta) node.scrollTop += delta;
  }, [groups, cols]);

  /** 切走 Tab 时记住滚动位置，回来按原位恢复 */
  const savedScroll = useRef(0);
  const scrollRaf = useRef(0);
  /** 全局月份刻度：右侧滑块用它做比例 ↔ 月份映射 */
  const scale = useMemo(() => monthScale(months), [months]);

  /** 滑块位置直接写 CSS 变量，避免每滚一帧都让整页重渲染 */
  const updateThumb = useCallback(
    (ratio?: number) => {
      const node = scroller.current;
      const bar = scrubBar.current;
      if (!node || !bar) return;
      let value = ratio;
      if (value === undefined) {
        const top = node.getBoundingClientRect().top;
        let date = "";
        for (const el of node.querySelectorAll<HTMLElement>(
          "section[data-date]",
        )) {
          if (el.getBoundingClientRect().bottom > top + 2) {
            date = el.dataset.date || "";
            break;
          }
        }
        const at = scale.months.findIndex((m) => m.month === date.slice(0, 7));
        value = at >= 0 ? ratioAtMonth(scale, at) : 0;
      }
      bar.style.setProperty(
        "--thumb",
        `${Math.min(100, Math.max(0, (value || 0) * 100))}%`,
      );
    },
    [scale],
  );

  useEffect(() => {
    updateThumb();
  }, [updateThumb, groups, cols]);

  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const onScroll = () => {
      savedScroll.current = node.scrollTop;
      /* 用户离开定位点后，恢复顶部可见时的自动预取；
         跳转布局产生的 scrollTop=0 事件不会误开门。 */
      if (node.scrollTop > 2) autoUpReady.current = true;
      if (scrollRaf.current) return;
      scrollRaf.current = requestAnimationFrame(() => {
        scrollRaf.current = 0;
        if (!scrubbing.current) updateThumb();
      });
    };
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      node.removeEventListener("scroll", onScroll);
      if (scrollRaf.current) cancelAnimationFrame(scrollRaf.current);
    };
  }, [updateThumb]);

  /* 双指捏合改列数。必须用非被动监听才能 preventDefault 阻止页面缩放；
     第二根手指落下时取消长按，避免捏合误进多选。 */
  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    let baseDist = 0;
    let baseCols = 3;
    let active = false;
    const dist = (touches: TouchList) =>
      Math.hypot(
        touches[0].clientX - touches[1].clientX,
        touches[0].clientY - touches[1].clientY,
      );
    const start = (event: TouchEvent) => {
      if (event.touches.length !== 2) return;
      active = true;
      baseDist = dist(event.touches);
      baseCols = colsRef.current;
      stopPress();
    };
    const move = (event: TouchEvent) => {
      if (!active || event.touches.length < 2) return;
      event.preventDefault();
      applyCols(colsFromPinch(baseCols, baseDist, dist(event.touches)));
    };
    const end = (event: TouchEvent) => {
      if (event.touches.length < 2) active = false;
    };
    node.addEventListener("touchstart", start, { passive: false });
    node.addEventListener("touchmove", move, { passive: false });
    node.addEventListener("touchend", end);
    node.addEventListener("touchcancel", end);
    return () => {
      node.removeEventListener("touchstart", start);
      node.removeEventListener("touchmove", move);
      node.removeEventListener("touchend", end);
      node.removeEventListener("touchcancel", end);
      if (colHintTimer.current) window.clearTimeout(colHintTimer.current);
    };
  }, [applyCols, stopPress]);

  useLayoutEffect(() => {
    const node = scroller.current;
    if (!active || !node) return;
    if (savedScroll.current && node.scrollTop === 0)
      node.scrollTop = savedScroll.current;
  }, [active]);

  /* 月份跳转落在真正的顶部。触屏下拉、鼠标向上滚或 PageUp 时再补更新的照片，
     不能靠一个刚挂载就必定可见的哨兵自动补，否则会把定位锚点改掉。 */
  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    let startY = 0;
    const touchStart = (event: TouchEvent) => {
      if (event.touches.length === 1) startY = event.touches[0].clientY;
    };
    const touchMove = (event: TouchEvent) => {
      if (scrubbing.current || event.touches.length !== 1) return;
      const delta = event.touches[0].clientY - startY;
      /* 手动上拉不依赖自动预取门控。即使触摸/滚动事件在 WebView 中
         丢失了一部分，只要到顶部继续上拉，就一定能取回较新照片。 */
      if (delta > 8) {
        autoUpReady.current = true;
        if (node.scrollTop <= 2) void load("up");
      }
    };
    const wheel = (event: WheelEvent) => {
      if (event.deltaY >= 0 || scrubbing.current) return;
      autoUpReady.current = true;
      if (node.scrollTop <= 2) void load("up");
    };
    const key = (event: KeyboardEvent) => {
      if (!["ArrowUp", "PageUp", "Home"].includes(event.key)) return;
      autoUpReady.current = true;
      if (node.scrollTop <= 2) void load("up");
    };
    node.addEventListener("touchstart", touchStart, { passive: true });
    node.addEventListener("touchmove", touchMove, { passive: true });
    node.addEventListener("wheel", wheel, { passive: true });
    node.addEventListener("keydown", key);
    return () => {
      node.removeEventListener("touchstart", touchStart);
      node.removeEventListener("touchmove", touchMove);
      node.removeEventListener("wheel", wheel);
      node.removeEventListener("keydown", key);
    };
  }, [load, moreUp]);

  const started = useRef(false);

  useEffect(() => {
    /* 组件常驻（切 Tab 不卸载），所以首页数据等第一次真正显示时再拉 */
    if (!active || started.current) return;
    started.current = true;
    let disposed = false;
    void (async () => {
      try {
        const state = await albumStatus();
        if (disposed) return;
        setStatus(state);
        if (!state.enabled) {
          setLoading(false);
          return;
        }
      } catch (e) {
        if (!disposed) {
          setError(String(e));
          setLoading(false);
        }
        return;
      }
      if (disposed) return;
      void albumMonths()
        .then((list) => {
          if (!disposed) setMonths(list);
        })
        .catch(() => {
          /* 月份跳转只是增强，拿不到就当没有 */
        });
      await load("reset");
    })();
    return () => {
      disposed = true;
      activeRequest.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  /* 滚到两头继续加载 */
  useEffect(() => {
    const down = bottomSentinel.current;
    const up = topSentinel.current;
    if (!down && !up) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          if (entry.target === down && moreDown) void load("down");
          if (entry.target === up && moreUp && autoUpReady.current)
            void load("up");
        }
      },
      { root: scroller.current, rootMargin: "600px" },
    );
    if (down) observer.observe(down);
    if (up) observer.observe(up);
    return () => observer.disconnect();
  }, [load, moreDown, moreUp, groups.length]);

  /* 返回键：查看器 → 多选 → 年月面板 */
  useEffect(() => {
    if (!onRegisterBack) return;
    onRegisterBack(() => {
      if (
        (
          window as unknown as { __fdMediaViewerBack?: () => boolean }
        ).__fdMediaViewerBack?.()
      )
        return true;
      if (viewing) {
        setViewing(null);
        return true;
      }
      if (jumping) {
        setJumping(false);
        return true;
      }
      if (selecting) {
        setSelecting(false);
        setSelected([]);
        return true;
      }
      return false;
    });
    return () => onRegisterBack(null);
  }, [onRegisterBack, viewing, selecting, jumping]);

  const items = useMemo(() => groups.flatMap((group) => group.items), [groups]);
  const viewerItems = useMemo(() => items.map(toMediaItem), [items]);

  const toggle = useCallback((path: string) => {
    setSelected((current) =>
      current.includes(path)
        ? current.filter((item) => item !== path)
        : [...current, path],
    );
  }, []);

  const open = useCallback(
    (item: AlbumItem) => {
      if (selecting) {
        toggle(item.path);
        return;
      }
      /* 照片和视频走同一个查看器：原生相册里它们本来就在同一条时间轴 */
      setViewing(item.path);
    },
    [selecting, toggle],
  );

  const startPress = (item: AlbumItem, x: number, y: number) => {
    stopPress();
    press.current.x = x;
    press.current.y = y;
    press.current.timer = window.setTimeout(() => {
      press.current.timer = 0;
      press.current.firedAt = Date.now();
      setSelecting(true);
      setSelected((current) =>
        current.includes(item.path) ? current : [...current, item.path],
      );
      navigator.vibrate?.(15);
    }, LONG_PRESS_MS);
  };

  const movePress = (x: number, y: number) => {
    if (!press.current.timer) return;
    const dx = x - press.current.x;
    const dy = y - press.current.y;
    if (dx * dx + dy * dy > MOVE_TOLERANCE * MOVE_TOLERANCE) stopPress();
  };

  const range = useMemo(() => {
    if (!status?.range.from || !status.range.to) return "";
    const from = new Date(status.range.from * 1000).getFullYear();
    const to = new Date(status.range.to * 1000).getFullYear();
    return from === to ? `${from}` : `${from} – ${to}`;
  }, [status]);

  /** 年份分组：[{ year, count, months }] */
  const years = useMemo(() => {
    const map = new Map<
      string,
      { year: string; count: number; months: AlbumMonth[] }
    >();
    for (const item of months) {
      const year = item.month.slice(0, 4);
      let bucket = map.get(year);
      if (!bucket) {
        bucket = { year, count: 0, months: [] };
        map.set(year, bucket);
      }
      bucket.count += item.count;
      bucket.months.push(item);
    }
    return [...map.values()];
  }, [months]);

  /** 当前窗口最新那张所在月份，用来在面板里标出来 */
  const currentMonth = useMemo(() => {
    const head = groups[0]?.items[0];
    if (!head) return "";
    const d = new Date(head.takenAt * 1000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }, [groups]);

  /** 把某个自然月的第一个分组滚到顶；不在当前窗口里就返回 false */
  const scrollToMonth = useCallback((month: string) => {
    const node = scroller.current;
    if (!node || !month) return false;
    const el = node.querySelector<HTMLElement>(
      `section[data-date^="${month}"]`,
    );
    if (!el) return false;
    const delta =
      el.getBoundingClientRect().top - node.getBoundingClientRect().top;
    if (delta) node.scrollTop += delta + 2;
    return true;
  }, []);

  const updateScrubText = useCallback(
    (info: { title: string; sub: string }) => {
      const node = scrubText.current;
      if (!node) return;
      /* 拖动帧只改两个文本节点，不让 300～4000 张图跟着 React 重渲染 */
      if (node.querySelector("b")?.textContent !== info.title)
        node.querySelector("b")!.textContent = info.title;
      if (node.querySelector("i")?.textContent !== info.sub)
        node.querySelector("i")!.textContent = info.sub;
    },
    [],
  );

  const applyScrub = useCallback(
    (clientY: number) => {
      const bar = scrubBar.current;
      if (!bar) return;
      const rect = bar.getBoundingClientRect();
      const ratio = Math.min(
        1,
        Math.max(0, (clientY - rect.top) / Math.max(1, rect.height)),
      );
      updateThumb(ratio);

      if (!scale.months.length) {
        const node = scroller.current;
        if (node)
          node.scrollTop =
            ratio * Math.max(0, node.scrollHeight - node.clientHeight);
        updateScrubText({ title: "按位置浏览", sub: "" });
        return;
      }

      const at = monthIndexAtRatio(scale, ratio);
      const month = scale.months[at]?.month || "";
      const found = scrollToMonth(month);
      const exact = found
        ? exactDateLabel(
            windowRef.current.find((g) => g.date.startsWith(month))?.date || "",
          )
        : "";
      updateScrubText(scrubLabel(scale, at, exact));
      /* 目标月不在已加载窗口：load 会取消旧目标，只保留最新一个 */
      if (!found && month && month !== scrubMonth.current) {
        scrubMonth.current = month;
        void load("reset", month).finally(() => {
          if (scrubbing.current) applyScrub(scrubPoint.current.y);
        });
      }
    },
    [load, scale, scrollToMonth, updateScrubText, updateThumb],
  );

  const finishScrub = useCallback(() => {
    scrubbing.current = false;
    scrubMonth.current = "";
    if (scrubRaf.current) cancelAnimationFrame(scrubRaf.current);
    scrubRaf.current = 0;
    setScrubbingUI(false);
    setScrubInfo(null);
    const month = queuedJump.current || activeAt.current;
    if (month) {
      const index = scale.months.findIndex((item) => item.month === month);
      if (index >= 0) updateThumb(ratioAtMonth(scale, index));
    } else updateThumb();
  }, [scale, updateThumb]);

  /* 监听 window，并合并到每帧最多一次：手指划出轨道、跨多个月也不中断。
     不使用 setPointerCapture，避开部分 WebView 抬起后仍吞图块点击的问题。 */
  useEffect(() => {
    if (!scrubbingUI) return;
    const move = (event: PointerEvent) => {
      scrubPoint.current = { x: event.clientX, y: event.clientY };
      if (scrubRaf.current) return;
      scrubRaf.current = requestAnimationFrame(() => {
        scrubRaf.current = 0;
        if (scrubbing.current) applyScrub(scrubPoint.current.y);
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finishScrub);
    window.addEventListener("pointercancel", finishScrub);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finishScrub);
      window.removeEventListener("pointercancel", finishScrub);
      if (scrubRaf.current) cancelAnimationFrame(scrubRaf.current);
      scrubRaf.current = 0;
    };
  }, [scrubbingUI, applyScrub, finishScrub]);

  const onScrubDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (
      !event.isPrimary ||
      (event.pointerType === "mouse" && event.button !== 0)
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    scrubbing.current = true;
    scrubPoint.current = { x: event.clientX, y: event.clientY };
    setScrubbingUI(true);
    setScrubInfo({ title: "", sub: "" });
    applyScrub(event.clientY);
    navigator.vibrate?.(8);
  };

  const openPicker = () => {
    setOpenedAt(Date.now());
    setJumping(true);
  };

  const jump = (month: string) => {
    setJumping(false);
    setSelecting(false);
    setSelected([]);
    void load("reset", month);
  };

  if (status && !status.enabled) {
    return (
      <div className="album">
        <div className="album-empty">
          <Images size={38} />
          <h3>相册还没有启用</h3>
          <p>
            {admin
              ? "在「我的 → 相册设置」里添加要纳入相册的目录，保存后点「开始扫描」。"
              : "管理员还没有配置相册目录。"}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className={`album${selecting ? " selecting" : ""}`}>
      <header className="album-top">
        <button
          className="album-title album-title-button"
          aria-label="选择年月"
          onClick={openPicker}
        >
          <b>
            相册 <ChevronDown size={13} />
          </b>
          <span>
            {total ? `${total.toLocaleString("zh-CN")} 项` : "按拍摄时间"}
          </span>
        </button>
        <div className="album-top-actions">
          {admin && onOpenSettings && (
            <button
              className="album-pick album-pick-icon"
              aria-label="相册设置"
              onClick={onOpenSettings}
            >
              <Settings size={17} />
            </button>
          )}
          <button
            className="album-pick"
            onClick={() => {
              setSelecting((value) => !value);
              setSelected([]);
            }}
          >
            {selecting ? "取消" : "选择"}
          </button>
        </div>
      </header>

      <div className="album-scroll" ref={scroller} tabIndex={-1}>
        <div ref={topSentinel} className="album-edge" />
        {groups.map((group) => (
          <section key={group.date} data-date={group.date}>
            <h3 className="album-date">
              {dateLabel(group.date)}
              <i>{group.items.length}</i>
            </h3>
            <div
              className="album-grid"
              style={{ "--cols": cols } as React.CSSProperties}
            >
              {group.items.map((item) => (
                <button
                  key={item.path}
                  data-path={item.path}
                  className={`album-tile${selected.includes(item.path) ? " selected" : ""}`}
                  aria-label={item.name}
                  onClick={() => {
                    /* 长按抬手那一次点击不该再触发打开 */
                    if (Date.now() - press.current.firedAt < 900) return;
                    open(item);
                  }}
                  onTouchStart={(event) => {
                    if (event.touches.length !== 1) return;
                    startPress(
                      item,
                      event.touches[0].clientX,
                      event.touches[0].clientY,
                    );
                  }}
                  onTouchMove={(event) => {
                    const point = event.touches[0];
                    if (point) movePress(point.clientX, point.clientY);
                  }}
                  onTouchEnd={stopPress}
                  onTouchCancel={stopPress}
                >
                  <TileImage item={item} />
                  {item.kind === "video" && (
                    <span className="album-video">
                      <Play size={11} />
                      {duration(item.duration)}
                    </span>
                  )}
                  {selecting && <span className="album-check" />}
                </button>
              ))}
            </div>
          </section>
        ))}

        <div ref={bottomSentinel} className="album-more">
          {loading ? (
            <>
              <LoaderCircle className="spin" size={18} />
              加载中…
            </>
          ) : error ? (
            <button onClick={() => void load(moreDown ? "down" : "reset")}>
              加载失败，重试
            </button>
          ) : !total ? (
            "相册里还没有照片"
          ) : moreDown ? (
            ""
          ) : (
            "已经到底了"
          )}
        </div>
      </div>

      {colHint > 0 && <div className="album-col-hint">每行 {colHint} 列</div>}

      {total > 0 && (
        <div
          ref={scrubBar}
          className={`album-scrub${scrubbingUI ? " active" : ""}`}
          role="slider"
          tabIndex={0}
          aria-label="按日期快速定位"
          aria-orientation="vertical"
          aria-valuemin={0}
          aria-valuemax={Math.max(0, months.length - 1)}
          aria-valuenow={Math.max(
            0,
            months.findIndex((item) => item.month === currentMonth),
          )}
          aria-valuetext={scrubInfo?.title || currentMonth}
          onPointerDown={onScrubDown}
          onKeyDown={(event) => {
            const current = Math.max(
              0,
              months.findIndex((item) => item.month === currentMonth),
            );
            let next = current;
            if (["ArrowUp", "ArrowLeft"].includes(event.key)) next--;
            else if (["ArrowDown", "ArrowRight"].includes(event.key)) next++;
            else if (event.key === "Home") next = 0;
            else if (event.key === "End") next = months.length - 1;
            else return;
            event.preventDefault();
            next = Math.min(months.length - 1, Math.max(0, next));
            const rect = event.currentTarget.getBoundingClientRect();
            scrubbing.current = true;
            setScrubbingUI(true);
            setScrubInfo({ title: "", sub: "" });
            applyScrub(rect.top + ratioAtMonth(scale, next) * rect.height);
          }}
          onKeyUp={finishScrub}
          onBlur={() => {
            if (scrubbing.current) finishScrub();
          }}
          onTouchStart={(event) => event.stopPropagation()}
        >
          <div className="album-scrub-track" />
          <div className="album-scrub-thumb" />
        </div>
      )}
      {scrubbingUI && (
        <div className="album-scrub-bubble" ref={scrubText} role="status">
          <b />
          <i />
        </div>
      )}

      {selecting && selected.length > 0 && (
        <div className="album-bar">
          <button aria-label="取消选择" onClick={() => setSelected([])}>
            <X size={19} />
            取消
          </button>
          <span>已选 {selected.length} 项</span>
          <button onClick={() => onDownload(selected)}>
            <Download size={19} />
            下载
          </button>
        </div>
      )}

      {jumping &&
        /* 面板必须挂到 body：相册页是 fixed 容器，自带层叠上下文，
           留在里面会被底部 Tab 盖住最后一排月份 */
        createPortal(
          <div
            className="album-sheet-mask"
            onPointerDown={() => {
              /* 面板刚弹出时别被抬手那一下关掉 */
              if (Date.now() - openedAt < 250) return;
              setJumping(false);
            }}
          >
            <div
              className="album-sheet"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <header>
                <b>跳到某个月</b>
                <button aria-label="关闭" onClick={() => setJumping(false)}>
                  <X size={18} />
                </button>
              </header>
              <div className="album-cols">
                <span>每行</span>
                {[3, 4, 5, 6].map((n) => (
                  <button
                    key={n}
                    className={cols === n ? "on" : ""}
                    onClick={() => applyCols(n)}
                  >
                    {n}
                  </button>
                ))}
                {range && <i>{range}</i>}
              </div>
              <div className="album-sheet-body">
                {years.length === 0 && (
                  <p className="album-hint">正在统计月份…</p>
                )}
                {years.map((year) => (
                  <section key={year.year}>
                    <h4>
                      {year.year} 年
                      <i>{year.count.toLocaleString("zh-CN")} 张</i>
                    </h4>
                    <div className="album-months">
                      {year.months.map((item) => (
                        <button
                          key={item.month}
                          className={item.month === currentMonth ? "on" : ""}
                          onClick={() => jump(item.month)}
                        >
                          {Number(item.month.slice(5))} 月<i>{item.count}</i>
                        </button>
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            </div>
          </div>,
          document.body,
        )}

      {viewing && items.length > 0 && (
        <MediaViewer
          id="album"
          items={viewerItems}
          initialPath={viewing}
          onClose={() => setViewing(null)}
          onDownload={(one) => onDownload([one.path])}
        />
      )}
    </div>
  );
}
