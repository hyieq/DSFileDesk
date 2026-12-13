import { useEffect, useState } from "react";

/* 与 mobile.css 的断点保持一致：竖屏手机、以及横放后仍窄于 760px 的窗口 */
const QUERY = "(max-width: 760px)";

/**
 * Android 壳（WebView）一律按移动端跑。
 *
 * 正常情况下 viewport meta 会让 layout viewport 等于设备宽度，断点自己就命中了。
 * 但个别 WebView 会按宽视口（≈980px）排版，那时断点失效、整站退回桌面版，
 * 在手机上表现为"页面缩放成一坨、列表拖不动"。UA 里有 FileDeskApp 就直接认移动端。
 */
function isAppShell() {
  return typeof navigator !== "undefined" && /FileDeskApp/.test(navigator.userAgent || "");
}

export default function useIsMobile() {
  const [mobile, setMobile] = useState(
    () =>
      typeof window !== "undefined" &&
      (window.matchMedia(QUERY).matches || isAppShell()),
  );
  useEffect(() => {
    const media = window.matchMedia(QUERY);
    const sync = () => setMobile(media.matches || isAppShell());
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  return mobile;
}
