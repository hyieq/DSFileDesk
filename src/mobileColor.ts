/**
 * 手机端主题色（4 种素色）。
 *
 * Web 侧通过 :root[data-m-color] 交给 CSS 变量切换，原生侧（保存位置面板）
 * 通过 FileDeskBridge.setThemeColor 同步一份，两边颜色保持一致。
 */
export type MobileColorKey = "blue" | "brick" | "violet" | "gray";

export const MOBILE_COLORS: {
  key: MobileColorKey;
  label: string;
  hint: string;
  hex: string;
}[] = [
  { key: "blue", label: "蓝", hint: "清爽", hex: "#4d86e8" },
  { key: "brick", label: "砖", hint: "温和", hex: "#c05a3c" },
  { key: "violet", label: "紫", hint: "安静", hex: "#6a55c9" },
  { key: "gray", label: "灰", hint: "素净", hex: "#5f6675" },
];

const STORAGE_KEY = "filedesk-mobile-color";

export function readMobileColor(): MobileColorKey {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (
      saved === "blue" ||
      saved === "brick" ||
      saved === "violet" ||
      saved === "gray"
    ) {
      return saved;
    }
  } catch {
    // 隐私模式等场景 localStorage 可能不可用，回退默认蓝
  }
  return "blue";
}

export function applyMobileColor(value: MobileColorKey) {
  try {
    document.documentElement.dataset.mColor = value;
    localStorage.setItem(STORAGE_KEY, value);
  } catch {
    document.documentElement.dataset.mColor = value;
  }
  try {
    const bridge = (
      window as unknown as {
        FileDeskBridge?: { setThemeColor?: (value: string) => void };
      }
    ).FileDeskBridge;
    bridge?.setThemeColor?.(value);
  } catch {
    // 原生桥不存在（浏览器）或调用失败都不影响 Web 端主题
  }
}
