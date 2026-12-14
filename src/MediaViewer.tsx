/**
 * 移动端全屏媒体查看器（照片 + 视频）。
 *
 * 目标是与手机原生相册一致的直觉：
 *   - 打开就是沉浸式全屏，没有任何文字 UI 遮挡
 *   - 点一下画面才出现顶栏/底栏，再点一下收起（任何倍率都生效）
 *   - 1 倍横滑：当前图和左右相邻图放在同一条轨道上跟手滑动；纵向完全不动
 *   - 双指缩放跟手，放大后单指平移；拖到横向边缘继续滑才翻页
 *   - 照片默认 2K 预览；只有点「查看原图」才拉原图
 *   - 视频在同一条时间轴里，点开即播，控件也是"点一下才出现"
 *
 * 缩放/平移的数学在 photoGestures.ts，全屏桥在 fullscreen.ts。
 */
import { createPortal } from "react-dom";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Info,
  LoaderCircle,
  Maximize,
  Pause,
  Play,
  RectangleHorizontal,
  RectangleVertical,
  X,
} from "lucide-react";
import {
  IDENTITY,
  clampPan,
  clampPager,
  clampScale,
  distance,
  midpoint,
  settle,
  shouldPager,
  toggleZoom,
  zoomAt,
  type Transform,
} from "./photoGestures";
import { enterImmersive, resetImmersive } from "./fullscreen";
import useIsMobile from "./useIsMobile";
import { size as formatSize } from "./model";
import { mediaKind } from "./media";
import type { AlbumItem } from "./albumApi";

const TAP_MAX_MS = 260;
const TAP_MAX_MOVE = 12;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_DISTANCE = 44;
/** 单击要等这么久才执行，给双击留判定窗口 */
const TAP_CHROME_DELAY = 230;
/** 翻页收尾动画时长，要和 CSS 里的 transition 一致 */
const PAGER_ANIM_MS = 260;

export type MediaKind = "image" | "video";

export type MediaItem = {
  path: string;
  name: string;
  kind: MediaKind;
  /** 拍摄时间，用于底部信息行 */
  takenAt?: number;
  width?: number;
  height?: number;
  duration?: number;
  /** 文件字节数，详情面板用 */
  size?: number;
  /** 时间来源：EXIF / 文件名 / 修改时间 */
  source?: string;
};

export type MediaSource = "album" | "fs";

function previewUrl(item: MediaItem, width: number, source: MediaSource) {
  return source === "album"
    ? `/api/album/photo?path=${encodeURIComponent(item.path)}&w=${width}`
    : `/api/fs/thumb?path=${encodeURIComponent(item.path)}&w=${width}`;
}

function originalUrl(item: MediaItem) {
  return `/api/fs/raw?path=${encodeURIComponent(item.path)}`;
}

function videoUrl(item: MediaItem, id: string) {
  return `/api/video?id=${encodeURIComponent(id)}&path=${encodeURIComponent(item.path)}`;
}

function clock(seconds: number) {
  if (!seconds || !Number.isFinite(seconds)) return "0:00";
  const total = Math.max(0, Math.round(seconds));
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function takenLabel(seconds?: number) {
  if (!seconds) return "";
  const d = new Date(seconds * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const SOURCE_LABEL: Record<string, string> = {
  exif: "照片拍摄时间 (EXIF)",
  name: "文件名中的日期",
  mtime: "文件修改时间",
};

export default function MediaViewer({
  id,
  items,
  initialPath,
  onClose,
  onDownload,
  source = "album",
}: {
  id: string;
  items: MediaItem[];
  initialPath: string;
  onClose: () => void;
  onDownload?: (item: MediaItem) => void;
  /** 相册走预生成缩略图，文件管理器走 /api/fs/thumb */
  source?: MediaSource;
}) {
  const mobile = useIsMobile();
  const [index, setIndex] = useState(() =>
    Math.max(
      0,
      items.findIndex((item) => item.path === initialPath),
    ),
  );
  /** 顶部/底部 UI 是否可见。真机默认全隐藏，点一下才出来 */
  const [chrome, setChrome] = useState(!mobile);
  const [transform, setTransform] = useState<Transform>(IDENTITY);
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  /** 原图状态属于某一张照片，不能在新索引的渲染里沿用上一张的 original。 */
  const [originalPath, setOriginalPath] = useState("");
  /** 按 URL 记录完成状态，避免缓存图片的 load 与换图 effect 竞态。 */
  const [loadedSrc, setLoadedSrc] = useState("");
  const [error, setError] = useState("");
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [videoProgress, setVideoProgress] = useState({ now: 0, total: 0 });
  /** 短暂提示（比如跳过了坏格式），2 秒后自动消失，不打断浏览 */
  const [notice, setNotice] = useState("");
  /** 详情面板 */
  const [showInfo, setShowInfo] = useState(false);
  /** 跟手翻页位移：ref 存真值，state 只负责渲染 */
  const [pager, setPager] = useState(0);
  /** 轨道是否走过渡动画。跟手拖动时必须关掉，收尾时打开 */
  const [trackAnim, setTrackAnim] = useState(false);
  /** 图片 transform 是否走过渡。同样只在收尾时打开 */
  const [imgAnim, setImgAnim] = useState(true);

  const stage = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const release = useRef<(() => void) | null>(null);
  const pagerRef = useRef(0);
  const tapRef = useRef<{ at: number; x: number; y: number } | null>(null);
  const tapTimer = useRef(0);
  /** 手指按下时的触点，用来判「这一下算不算点击」 */
  const tapOrigin = useRef<{ x: number; y: number; at: number } | null>(null);
  const gesture = useRef<{
    mode: "none" | "pan" | "pinch" | "pager";
    startX: number;
    startY: number;
    baseX: number;
    baseY: number;
    startAt: number;
    startScale: number;
    startDist: number;
    anchorX: number;
    anchorY: number;
    pagerBase: number;
    lastX: number;
    lastT: number;
    velocity: number;
    moved: boolean;
    /** 本次手势出现过第二根手指：抬手不算点击 */
    multi: boolean;
  }>({
    mode: "none",
    startX: 0,
    startY: 0,
    baseX: 0,
    baseY: 0,
    startAt: 0,
    startScale: 1,
    startDist: 0,
    anchorX: 0,
    anchorY: 0,
    pagerBase: 0,
    lastX: 0,
    lastT: 0,
    velocity: 0,
    moved: false,
    multi: false,
  });
  const item = items[index];
  const prev = items[index - 1];
  const next = items[index + 1];
  const isVideo = item?.kind === "video";
  const quality = item && originalPath === item.path ? "original" : "preview";
  const imageSrc = item
    ? quality === "original"
      ? originalUrl(item)
      : previewUrl(item, 2048, source)
    : "";
  const currentImage = useRef<HTMLImageElement>(null);
  const loading = !!imageSrc && loadedSrc !== imageSrc && !error;

  /* ---------------------------------------------------------------- 生命周期 */

  useEffect(() => {
    release.current = enterImmersive();
    return () => {
      release.current?.();
      release.current = null;
    };
  }, []);

  /* 手机被拿走/切后台时先退出全屏，回来重新进，避免系统栏卡在奇怪状态 */
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") resetImmersive();
    };
    const onShow = () => {
      if (document.visibilityState === "visible") {
        release.current?.();
        release.current = enterImmersive();
      }
    };
    document.addEventListener("visibilitychange", onHide);
    document.addEventListener("visibilitychange", onShow);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, []);

  /* 每次换图都复位；质量按 item.path 派生，避免先发新图原图再由 effect 恢复预览。 */
  useEffect(() => {
    setTransform(IDENTITY);
    setNatural({ width: 0, height: 0 });
    setError("");
    setShowInfo(false);
    setVideoProgress({ now: 0, total: 0 });
  }, [index]);

  /* 布局阶段同步接住已完成的缓存图片；不能在 ref 回调里 setState，
     否则 React 每次提交都执行回调，容易形成无限更新。 */
  useLayoutEffect(() => {
    const node = currentImage.current;
    if (
      node?.complete &&
      node.naturalWidth > 0 &&
      node.getAttribute("src") === imageSrc
    ) {
      setLoadedSrc(imageSrc);
      setNatural({ width: node.naturalWidth, height: node.naturalHeight });
    }
  }, [imageSrc]);

  /* 提示自动消失 */
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 2200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!mobile) setChrome(true);
  }, [mobile]);

  /* 返回键先关详情面板，再关查看器（原生相册的层级） */
  useEffect(() => {
    const scope = window as unknown as { __fdMediaViewerBack?: () => boolean };
    scope.__fdMediaViewerBack = () => {
      if (!showInfo) return false;
      setShowInfo(false);
      return true;
    };
    return () => {
      if (scope.__fdMediaViewerBack) delete scope.__fdMediaViewerBack;
    };
  }, [showInfo]);

  /* 卸载时别把单击定时器留在页面上 */
  useEffect(
    () => () => {
      if (tapTimer.current) window.clearTimeout(tapTimer.current);
      tapTimer.current = 0;
      tapRef.current = null;
      tapOrigin.current = null;
    },
    [],
  );

  /* 键盘：桌面端仍然好用 */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (showInfo) setShowInfo(false);
        else onClose();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        step(1);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        step(-1);
      } else if (event.key === " ") {
        if (!isVideo) return;
        event.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVideo, index, showInfo]);

  /* 相邻两张预先拉好，翻页才不白屏 */
  useEffect(() => {
    if (!mobile) return;
    const near = [prev, next].filter(Boolean);
    for (const one of near) {
      if (one.kind !== "image") continue;
      const pre = new Image();
      pre.src = previewUrl(one, 2048, source);
    }
  }, [index, prev, next, mobile, source]);

  const step = useCallback(
    (delta: number) => {
      setIndex((current) => {
        const target = current + delta;
        if (target < 0 || target >= items.length) return current;
        return target;
      });
    },
    [items.length],
  );

  const togglePlay = useCallback(() => {
    const node = video.current;
    if (!node) return;
    if (node.paused) void node.play().catch(() => {});
    else node.pause();
  }, []);

  /**
   * 横竖屏切换（铺满 / 完整）。
   *
   * 不旋转画面，只在两种显示方式之间切：
   *   - 竖屏（默认）：完整显示整张照片，留黑边也不裁切
   *   - 横屏：放大到铺满整个屏幕，可能裁掉边缘
   * 切到铺满时按 contain 的实际显示比例算出刚好盖满屏幕的倍率，
   * 并用 clampPan 收一次边界，避免放大后立刻被拖出空白。
   */
  const toggleOrientation = useCallback(() => {
    setTransform((t) => {
      if (t.scale > 1.02) return { ...IDENTITY, rotate: t.rotate };
      const box = stageSize();
      if (!natural.width || !natural.height || !box.width || !box.height)
        return { ...IDENTITY, rotate: t.rotate };
      /* 1 倍时 contain 的显示尺寸，铺满需要在此基础上再放大 */
      const fit = Math.min(
        box.width / natural.width,
        box.height / natural.height,
        1,
      );
      const cover = Math.max(
        box.width / (natural.width * fit),
        box.height / (natural.height * fit),
      );
      /* 最多放大到原图像素本身：1×1 这类小图铺满只会糊成一团，
         正常大图（6000px）远达不到这个上限，不受影响。 */
      const limited = Math.min(cover, 1 / fit);
      if (limited <= 1.02) return { ...IDENTITY, rotate: t.rotate };
      return clampPan(
        { ...IDENTITY, scale: clampScale(limited), rotate: t.rotate },
        box,
        natural,
      );
    });
  }, [natural]);

  /* ---------------------------------------------------------------- 手势 */

  const stageSize = () => {
    const node = stage.current;
    if (!node) return { width: 0, height: 0 };
    const rect = node.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  };

  /** 触点相对 stage 中心的坐标 */
  const localPoint = (clientX: number, clientY: number) => {
    const node = stage.current;
    if (!node) return { x: 0, y: 0 };
    const rect = node.getBoundingClientRect();
    return {
      x: clientX - rect.left - rect.width / 2,
      y: clientY - rect.top - rect.height / 2,
    };
  };

  const setPagerValue = (value: number) => {
    pagerRef.current = value;
    setPager(value);
  };

  const cancelTap = () => {
    if (tapTimer.current) window.clearTimeout(tapTimer.current);
    tapTimer.current = 0;
    tapRef.current = null;
  };

  /**
   * 单击切 UI，双击缩放。
   *
   * 之前的写法把「是否点击」绑在手的移动/多指状态上，只要捏合过一次
   * 或从放大态翻过页，之后所有点击都会被判成多指操作 —— 表现就是
   * 「点了没反应，不知道什么时候能点成功」。现在只用一个独立判据：
   * 按下到抬起位移很小、没出现第二根手指、时长合理，就是一次点击。
   */
  const registerTap = (point: { x: number; y: number }) => {
    const now = Date.now();
    const last = tapRef.current;
    if (tapTimer.current) {
      window.clearTimeout(tapTimer.current);
      tapTimer.current = 0;
    }
    /* 双击：撤销待执行的单击，只缩放 */
    if (
      last &&
      now - last.at < DOUBLE_TAP_MS &&
      Math.hypot(point.x - last.x, point.y - last.y) < DOUBLE_TAP_DISTANCE
    ) {
      tapRef.current = null;
      setImgAnim(true);
      setTransform((t) => toggleZoom(t, point.x, point.y));
      return;
    }
    tapRef.current = { at: now, x: point.x, y: point.y };
    tapTimer.current = window.setTimeout(() => {
      tapTimer.current = 0;
      tapRef.current = null;
      setChrome((value) => !value);
    }, TAP_CHROME_DELAY);
  };

  /** 这一下抬手算不算点击：位移小、没多指、时间不长 */
  const isTapRelease = (event: React.TouchEvent, multiSeen: boolean) => {
    const origin = tapOrigin.current;
    if (!origin || multiSeen || event.touches.length > 0) return null;
    const touch = event.changedTouches[0];
    if (!touch) return null;
    const moved = Math.hypot(
      touch.clientX - origin.x,
      touch.clientY - origin.y,
    );
    if (moved > TAP_MAX_MOVE) return null;
    if (Date.now() - origin.at > TAP_MAX_MS * 2) return null;
    return localPoint(touch.clientX, touch.clientY);
  };

  const onTouchStart = (event: React.TouchEvent) => {
    if (isVideo) return;
    const touches = event.touches;
    const g = gesture.current;
    g.startAt = Date.now();
    g.moved = false;
    g.velocity = 0;
    /* 每一轮手势都重新判：多指标记绝不能跨手势残留，否则点一次就废了 */
    g.multi = false;
    if (touches.length === 1) {
      tapOrigin.current = {
        x: touches[0].clientX,
        y: touches[0].clientY,
        at: Date.now(),
      };
    } else {
      tapOrigin.current = null;
    }

    if (touches.length >= 2) {
      /* 双指：锁定为缩放，绝不翻页。第二根手指落下时取消待执行的单击 */
      g.multi = true;
      tapOrigin.current = null;
      cancelTap();
      const a = localPoint(touches[0].clientX, touches[0].clientY);
      const b = localPoint(touches[1].clientX, touches[1].clientY);
      const mid = midpoint(a, b);
      g.mode = "pinch";
      g.startDist = distance(a, b);
      g.startScale = transform.scale;
      g.anchorX = mid.x;
      g.anchorY = mid.y;
      g.baseX = transform.x;
      g.baseY = transform.y;
      return;
    }

    if (touches.length !== 1) return;
    const point = localPoint(touches[0].clientX, touches[0].clientY);

    if (g.mode === "pinch") {
      /* 双指松开一根：剩下这根继续平移，避免跳变；这轮不算点击 */
      g.mode = "pan";
      g.startX = point.x;
      g.startY = point.y;
      g.baseX = transform.x;
      g.baseY = transform.y;
      g.lastT = Date.now();
      return;
    }

    g.startX = point.x;
    g.startY = point.y;
    g.lastX = point.x;
    g.lastT = Date.now();
    g.baseX = transform.x;
    g.baseY = transform.y;
    g.startScale = transform.scale;
    g.pagerBase = pagerRef.current;
    /* 放大状态下拖动是平移，1 倍时是跟手翻页；纵向在 1 倍时完全不动 */
    g.mode = transform.scale > 1.02 ? "pan" : "pager";
  };

  const onTouchMove = (event: React.TouchEvent) => {
    if (isVideo) return;
    const g = gesture.current;
    const touches = event.touches;

    if (g.mode === "pinch" && touches.length >= 2) {
      const a = localPoint(touches[0].clientX, touches[0].clientY);
      const b = localPoint(touches[1].clientX, touches[1].clientY);
      const now = distance(a, b);
      if (!g.startDist) return;
      g.moved = true;
      setImgAnim(false);
      const ratio = now / g.startDist;
      const scale = clampScale(g.startScale * ratio);
      /* 手指中点也会移动，把这段位移一并算进平移，缩放才跟手 */
      const mid = midpoint(a, b);
      const shifted = {
        ...transform,
        scale: g.startScale,
        x: g.baseX + (mid.x - g.anchorX),
        y: g.baseY + (mid.y - g.anchorY),
      };
      setTransform(zoomAt(shifted, scale, mid.x, mid.y));
      return;
    }

    if (touches.length !== 1) return;
    const point = localPoint(touches[0].clientX, touches[0].clientY);
    const dx = point.x - g.startX;
    const dy = point.y - g.startY;

    if (g.mode === "pager") {
      /* 拖动过程中必须关掉过渡，否则跟手会拖出一段延迟 */
      setPagerValue(
        clampPager(g.pagerBase + dx, stageSize().width, !!prev, !!next),
      );
      setTrackAnim(false);
      const now = Date.now();
      const elapsed = now - g.lastT;
      if (elapsed > 0) g.velocity = (point.x - g.lastX) / elapsed;
      g.lastX = point.x;
      g.lastT = now;
      return;
    }

    if (g.mode === "pan") {
      const rawX = g.baseX + dx;
      const nextTransform = clampPan(
        { ...transform, x: rawX, y: g.baseY + dy },
        stageSize(),
        natural,
      );
      /* 横向已经顶到边缘，而且这一下明显是横滑：交给跟手翻页 */
      const atEdge = Math.abs(nextTransform.x - rawX) > 1;
      if (atEdge && Math.abs(dx) > Math.abs(dy) * 1.2) {
        g.mode = "pager";
        cancelTap();
        tapOrigin.current = null;
        setImgAnim(false);
        setTrackAnim(false);
        setTransform({ ...IDENTITY, rotate: transform.rotate });
        /* pagerBase=0，令 dx' 从当前位移接着算，视觉上不跳 */
        g.pagerBase = 0;
        g.startX = point.x - nextTransform.x;
        setPagerValue(nextTransform.x);
        return;
      }
      g.moved = true;
      setImgAnim(false);
      setTransform(nextTransform);
    }
  };

  const onTouchEnd = (event: React.TouchEvent) => {
    if (isVideo) return;
    const g = gesture.current;
    const remaining = event.touches.length;
    const point = localPoint(
      event.changedTouches[0]?.clientX ?? 0,
      event.changedTouches[0]?.clientY ?? 0,
    );
    const quickTap =
      !g.moved && !g.multi && Date.now() - g.startAt < TAP_MAX_MS * 2;

    if (g.mode === "pinch") {
      if (remaining === 0) {
        g.mode = "none";
        setTransform((t) => settle(t, stageSize(), natural));
      } else {
        const finger = event.touches[0];
        const kept = localPoint(finger.clientX, finger.clientY);
        g.mode = "pan";
        g.startX = kept.x;
        g.startY = kept.y;
        g.baseX = transform.x;
        g.baseY = transform.y;
      }
      return;
    }

    if (g.mode === "pager") {
      const offset = pagerRef.current;
      const dir = shouldPager(offset, 0, g.velocity);
      const hasTarget = dir < 0 ? !!prev : !!next;
      g.mode = "none";

      if (dir !== 0 && hasTarget) {
        /* 翻页：先把剩下的位移用动画滑完，动画结束再换图。
           直接换索引会让照片「闪一下」就跳过去，非常生硬。 */
        const width = stageSize().width || 1;
        setTrackAnim(true);
        setPagerValue(dir > 0 ? -width : width);
        window.setTimeout(() => {
          /* 换图那一帧关掉过渡：新轨道的起始位置必须立刻生效 */
          setTrackAnim(false);
          setPagerValue(0);
          step(dir);
        }, PAGER_ANIM_MS);
      } else {
        /* 不够翻页：带过渡滑回原位 */
        if (offset) {
          setTrackAnim(true);
          setPagerValue(0);
          window.setTimeout(() => setTrackAnim(false), PAGER_ANIM_MS);
        }
        /* 1 倍下的轻点走的就是这个分支，必须在这里上报点击 */
        if (quickTap) {
          const tapped = isTapRelease(event, g.multi);
          if (tapped) registerTap(tapped);
        }
      }
      return;
    }

    if (g.mode === "pan") {
      g.mode = "none";
      setImgAnim(true);
      setTransform((t) => settle(t, stageSize(), natural));
      if (quickTap) registerTap(point);
      return;
    }

    /* mode 已经是 none（单指轻点直接抬手）：任何倍率下都判一次单击 */
    const tapped = isTapRelease(event, g.multi);
    if (tapped) registerTap(tapped);
  };

  const onDoubleClick = (event: React.MouseEvent) => {
    if (isVideo || mobile) return;
    const point = localPoint(event.clientX, event.clientY);
    setTransform((t) => toggleZoom(t, point.x, point.y));
  };

  /* 桌面端滚轮缩放 */
  const onWheel = (event: React.WheelEvent) => {
    if (isVideo) return;
    const point = localPoint(event.clientX, event.clientY);
    setTransform((t) =>
      zoomAt(t, t.scale + (event.deltaY < 0 ? 0.2 : -0.2), point.x, point.y),
    );
  };

  const onImageLoad = (event: React.SyntheticEvent<HTMLImageElement>) => {
    const node = event.currentTarget;
    setLoadedSrc(node.getAttribute("src") || imageSrc);
    setNatural({ width: node.naturalWidth, height: node.naturalHeight });
    setTransform((t) =>
      clampPan(t, stageSize(), {
        width: node.naturalWidth,
        height: node.naturalHeight,
      }),
    );
  };

  const openOriginal = () => {
    if (!item || originalPath === item.path) return;
    setOriginalPath(item.path);
  };

  const sizeLabel = useMemo(() => {
    const parts = [`${index + 1} / ${items.length}`];
    const when = takenLabel(item?.takenAt);
    if (when) parts.push(when);
    if (item?.width && item?.height)
      parts.push(`${item.width} × ${item.height}`);
    if (isVideo && item?.duration) parts.push(clock(item.duration));
    return parts.join(" · ");
  }, [index, items.length, item, isVideo]);

  const zoomed = transform.scale > 1.02;
  const details: [string, string][] = [
    ["文件名", item?.name || ""],
    ["拍摄时间", takenLabel(item?.takenAt) || "未知"],
    ["时间来源", item?.source ? SOURCE_LABEL[item.source] || item.source : "—"],
    [
      "尺寸",
      natural.width && natural.height
        ? `${natural.width} × ${natural.height}`
        : item?.width && item?.height
          ? `${item.width} × ${item.height}`
          : "—",
    ],
    ...(isVideo && item?.duration
      ? ([["时长", clock(item.duration)]] as [string, string][])
      : []),
    ["大小", item?.size ? formatSize(item.size) : "—"],
    ["路径", item?.path || ""],
  ];

  const shell = (
    <div
      className="mv"
      data-chrome={chrome ? "on" : "off"}
      onDoubleClick={onDoubleClick}
      onWheel={onWheel}
      onClickCapture={(event) => {
        /* 触摸手势结束后浏览器会补发一次 click。查看器是 portal 到 body 的，
           那次 click 的 target 可能仍指向底下的相册图块 —— 图块的 onClick 会
           把 viewing 置空，表现为"点一下照片查看器就没了"。
           这里直接截断整个查看器内的 click 冒泡：查看器自己用触摸事件处理交互。 */
        const inChrome =
          event.target instanceof Element &&
          !!event.target.closest(".mv-head, .mv-foot, .mv-nav, .mv-info");
        if (!inChrome) event.stopPropagation();
      }}
    >
      <div
        className="mv-stage"
        ref={stage}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
      >
        {isVideo ? (
          <video
            ref={video}
            className="mv-video"
            src={videoUrl(item, id)}
            playsInline
            autoPlay
            preload="metadata"
            onClick={() => setChrome((value) => !value)}
            onPlay={() => setVideoPlaying(true)}
            onPause={() => setVideoPlaying(false)}
            onTimeUpdate={(e) =>
              setVideoProgress({
                now: e.currentTarget.currentTime,
                total: e.currentTarget.duration || 0,
              })
            }
            onError={() =>
              setError("这个视频格式浏览器播不了，可以下载后用本地播放器打开。")
            }
          />
        ) : error ? (
          <div className="mv-empty">
            <p>{error}</p>
            <button onClick={onClose}>关闭</button>
          </div>
        ) : (
          <div
            className="mv-track"
            style={{
              transform: `translate3d(calc(-33.3333% + ${pager}px), 0, 0)`,
              transition: trackAnim
                ? `transform ${PAGER_ANIM_MS}ms cubic-bezier(0.22, 0.61, 0.36, 1)`
                : "none",
            }}
          >
            <div className="mv-slot">
              {prev?.kind === "image" && (
                <img
                  className="mv-image mv-image-side"
                  src={previewUrl(prev, 2048, source)}
                  alt=""
                  draggable={false}
                />
              )}
            </div>
            <div className="mv-slot">
              <img
                key={item.path}
                ref={currentImage}
                className="mv-image"
                src={imageSrc}
                alt={item.name}
                draggable={false}
                style={{
                  transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale}) rotate(${transform.rotate}deg)`,
                  transition: imgAnim ? "transform 0.22s ease-out" : "none",
                }}
                onLoad={onImageLoad}
                onError={() => {
                  if (quality === "original") {
                    /* 原图失败（RAW/HEIC 这类浏览器解不了）就退回预览，别把画面弄成空白 */
                    setOriginalPath("");
                    return;
                  }
                  /* 预览也失败：服务端和浏览器都解不了。时间轴里还有别的图就跳下一张 */
                  const other = items.findIndex(
                    (one, at) => at !== index && one.kind === "image",
                  );
                  if (other >= 0) {
                    setNotice(`${item.name} 的格式解不了，已跳到下一张`);
                    step(other > index ? 1 : -1);
                    return;
                  }
                  setError(
                    "这个格式服务端和浏览器都解不了，可以下载后用本地应用打开。",
                  );
                }}
              />
              {loading && (
                <div className="mv-spinner">
                  <LoaderCircle className="spin" size={26} />
                </div>
              )}
            </div>
            <div className="mv-slot">
              {next?.kind === "image" && (
                <img
                  className="mv-image mv-image-side"
                  src={previewUrl(next, 2048, source)}
                  alt=""
                  draggable={false}
                />
              )}
            </div>
          </div>
        )}
      </div>

      {mobile && !chrome && !isVideo && (
        <div className="mv-pager" style={{ opacity: pager ? 1 : 0 }}>
          {transform.scale <= 1.02 && items.length > 1
            ? `${index + 1} / ${items.length}`
            : ""}
        </div>
      )}

      {notice && <div className="mv-notice">{notice}</div>}

      {/* 顶栏和底栏始终挂载，靠 CSS 淡入淡出：
          条件渲染会让每次点击都重建节点，动画和焦点都会丢 */}
      <header className="mv-head" onPointerDown={(e) => e.stopPropagation()}>
        <button aria-label="关闭" className="mv-icon" onClick={onClose}>
          <X size={21} />
        </button>
        <div className="mv-meta">
          <b>{item?.name || ""}</b>
          <span>{sizeLabel}</span>
        </div>
        {zoomed && (
          <span className="mv-zoom">{transform.scale.toFixed(1)}×</span>
        )}
      </header>

      <footer className="mv-foot" onPointerDown={(e) => e.stopPropagation()}>
        {isVideo && (
          <div className="mv-video-bar">
            <button
              aria-label={videoPlaying ? "暂停" : "播放"}
              className="mv-icon"
              onClick={togglePlay}
            >
              {videoPlaying ? <Pause size={19} /> : <Play size={19} />}
            </button>
            <span className="mv-time">{clock(videoProgress.now)}</span>
            <input
              className="mv-seek"
              type="range"
              min={0}
              max={Math.max(1, Math.round(videoProgress.total))}
              value={Math.round(videoProgress.now)}
              onChange={(e) => {
                const node = video.current;
                if (!node) return;
                node.currentTime = Number(e.currentTarget.value);
              }}
              aria-label="播放进度"
            />
            <span className="mv-time">{clock(videoProgress.total)}</span>
          </div>
        )}
        <div className="mv-tools">
          {!isVideo && (
            <button
              className={`mv-tool${quality === "original" ? " on" : ""}`}
              onClick={openOriginal}
              disabled={quality === "original"}
            >
              <Maximize size={17} />
              {quality === "original" ? "已显示原图" : "查看原图"}
            </button>
          )}
          {!isVideo && (
            <button
              className={`mv-tool${zoomed ? " on" : ""}`}
              onClick={toggleOrientation}
              aria-label={zoomed ? "切换为竖屏完整显示" : "切换为横屏铺满"}
            >
              {zoomed ? (
                <RectangleVertical size={17} />
              ) : (
                <RectangleHorizontal size={17} />
              )}
              {zoomed ? "竖屏" : "横屏"}
            </button>
          )}
          {onDownload && (
            <button
              className="mv-tool"
              onClick={() => item && onDownload(item)}
            >
              <Download size={17} />
              下载
            </button>
          )}
          <button className="mv-tool" onClick={() => setShowInfo(true)}>
            <Info size={17} />
            详情
          </button>
        </div>
      </footer>

      {showInfo &&
        createPortal(
          <div
            className="mv-info-mask"
            onPointerDown={() => setShowInfo(false)}
          >
            <div
              className="mv-info"
              role="dialog"
              aria-label="照片详情"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <header>
                <b>详情</b>
                <button
                  aria-label="关闭详情"
                  onClick={() => setShowInfo(false)}
                >
                  <X size={18} />
                </button>
              </header>
              <dl>
                {details.map(([key, value]) => (
                  <div key={key}>
                    <dt>{key}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>,
          document.body,
        )}

      {!mobile && (
        <>
          {index > 0 && (
            <button
              className="mv-nav prev"
              aria-label="上一张"
              onClick={() => step(-1)}
            >
              <ChevronLeft size={22} />
            </button>
          )}
          {index < items.length - 1 && (
            <button
              className="mv-nav next"
              aria-label="下一张"
              onClick={() => step(1)}
            >
              <ChevronRight size={22} />
            </button>
          )}
        </>
      )}
    </div>
  );

  return createPortal(shell, document.body);
}

/** 从相册条目转换，省去调用方拼字段 */
export function toMediaItem(item: AlbumItem): MediaItem {
  return {
    path: item.path,
    name: item.name,
    kind: item.kind === "video" ? "video" : "image",
    takenAt: item.takenAt,
    width: item.width,
    height: item.height,
    duration: item.duration,
    size: item.size,
    source: item.source,
  };
}

/** 从文件管理器条目转换 */
export function fromEntry(entry: {
  name: string;
  path: string;
  isdir: boolean;
  additional?: { time?: { mtime?: number }; size?: number };
}): MediaItem {
  const kind = mediaKind(entry as Parameters<typeof mediaKind>[0]);
  return {
    path: entry.path,
    name: entry.name,
    kind: kind === "video" ? "video" : "image",
    takenAt: entry.additional?.time?.mtime,
    size: entry.additional?.size,
    source: "mtime",
  };
}
