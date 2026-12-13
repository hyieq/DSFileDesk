/**
 * 沉浸式全屏桥。
 *
 * 网页里的 Fullscreen API 在 Android WebView 里不会隐藏系统状态栏/导航栏，
 * 只有原生 `setSystemUiVisibility` 能真正做到。所以这里做两件事：
 *
 *   1. 在原生壳里调 FileDeskBridge.setImmersive(true/false)
 *   2. 在浏览器里退化用 Fullscreen API（桌面浏览器看照片时也能全屏）
 *
 * 参考计数是必要的：照片查看器和视频查看器可能同时要求全屏（视频接管时照片仍在），
 * 谁先退出不能把另一个的全屏也撤掉。
 */

type Bridge = {
  setImmersive?: (on: boolean) => void;
  isNativeShell?: () => boolean;
};

function bridge(): Bridge | null {
  const raw = (window as unknown as { FileDeskBridge?: Bridge }).FileDeskBridge;
  return raw || null;
}

/** 是否运行在原生壳里（决定要不要显示"全屏"按钮） */
export function isNativeShell() {
  try {
    return !!bridge()?.isNativeShell?.();
  } catch {
    return false;
  }
}

/** 当前到底有没有全屏能力（原生壳体 或 浏览器支持 Fullscreen API） */
export function canFullscreen() {
  if (isNativeShell()) return true;
  return typeof document.documentElement.requestFullscreen === "function";
}

let depth = 0;
let domFullscreen = false;

function applyDomFullscreen(on: boolean) {
  if (on === domFullscreen) return;
  domFullscreen = on;
  if (on) {
    /* 失败就算了：iOS Safari 对这两个 API 支持不全，不应该影响看图 */
    void document.documentElement.requestFullscreen?.().catch(() => {
      domFullscreen = false;
    });
  } else if (document.fullscreenElement) {
    void document.exitFullscreen?.().catch(() => {});
  }
}

/**
 * 申请进入沉浸式。返回一个"退出"函数，调用即释放这一层引用。
 * 同一层重复调用是幂等的。
 */
export function enterImmersive(): () => void {
  depth += 1;
  if (depth === 1) {
    try {
      bridge()?.setImmersive?.(true);
    } catch {
      /* 桥调用失败不影响浏览器全屏 */
    }
    if (!isNativeShell()) applyDomFullscreen(true);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    depth = Math.max(0, depth - 1);
    if (depth === 0) {
      try {
        bridge()?.setImmersive?.(false);
      } catch {
        /* 忽略 */
      }
      if (!isNativeShell()) applyDomFullscreen(false);
    }
  };
}

/** 页面被系统打断（切后台、来电）时把引用清零，避免回来还挂在全屏 */
export function resetImmersive() {
  depth = 0;
  try {
    bridge()?.setImmersive?.(false);
  } catch {
    /* 忽略 */
  }
  if (!isNativeShell()) applyDomFullscreen(false);
}
