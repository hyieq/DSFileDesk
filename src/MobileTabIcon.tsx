/**
 * 手机底部导航的扁平风格图标（5 个）。
 *
 * 不走线性描边图标：用带圆角的实心块 + 少量留白开孔，当前 Tab 用主色、
 * 其余用暖灰。颜色全部由 currentColor 驱动，随 [data-m-color] 切换。
 */
export type MobileTabKey = "files" | "album" | "star" | "transfer" | "me";

export default function MobileTabIcon({
  name,
  active,
}: {
  name: MobileTabKey;
  active: boolean;
}) {
  const className = `m-tab-icon${active ? " on" : ""}`;
  switch (name) {
    case "files":
      return (
        <svg
          className={`${className} m-tab-icon-folder`}
          viewBox="0 0 48 40"
          aria-hidden="true"
        >
          {/* 与文件列表里的文件夹图标同形：整块后片（含左上标签页）+ 前盖 */}
          <path
            d="M4 32.5V9C4 6.2 6.2 4 9 4h7.8c1.3 0 2.5.6 3.3 1.7l2.1 2.7h16.6c2.8 0 5 2.2 5 5v19.1c0 2.9-2.3 5.2-5.2 5.2H9.2C6.3 37.7 4 35.4 4 32.5Z"
            fill="currentColor"
            opacity={active ? 0.55 : 0.42}
          />
          <path
            d="M4 17.4c0-2.7 2.2-4.9 4.9-4.9h30c2.7 0 4.9 2.2 4.9 4.9v15.1c0 2.9-2.3 5.2-5.2 5.2H9.2C6.3 37.7 4 35.4 4 32.5V17.4Z"
            fill="currentColor"
          />
        </svg>
      );
    case "album":
      return (
        <svg className={className} viewBox="0 0 28 28" aria-hidden="true">
          <rect x="2.5" y="5.5" width="23" height="17.5" rx="5" fill="currentColor" opacity={active ? 1 : 0.85} />
          <circle cx="9.5" cy="11.5" r="2.4" fill="#fffdf8" opacity="0.92" />
          <path d="M4.5 21.5 11 14.6a1.6 1.6 0 0 1 2.3 0l2.6 2.7 2.3-2.2a1.6 1.6 0 0 1 2.2 0l3.1 3.1.1 1.5a2 2 0 0 1-2 2H7a2.4 2.4 0 0 1-2.5-2.2Z" fill="#fffdf8" opacity="0.88" />
        </svg>
      );
    case "star":
      return (
        <svg className={className} viewBox="0 0 28 28" aria-hidden="true">
          <path
            d="M14 3.4c.5 0 1 .3 1.2.8l2.5 5.1 5.6.8c1.1.2 1.5 1.5.8 2.3l-4.1 4 1 5.6c.2 1.1-.9 1.9-1.9 1.4L14 20.7l-5.1 2.7c-1 .5-2.1-.3-1.9-1.4l1-5.6-4.1-4c-.7-.8-.3-2.1.8-2.3l5.6-.8 2.5-5.1c.2-.5.7-.8 1.2-.8Z"
            fill="currentColor"
            opacity={active ? 1 : 0.85}
          />
        </svg>
      );
    case "transfer":
      return (
        <svg className={className} viewBox="0 0 28 28" aria-hidden="true">
          {/* 传输：一右一左双向实心箭头 */}
          <path
            d="M3 6.3H14.2V3.4L21.6 8.4L14.2 13.4V10.5H3A1.5 1.5 0 0 1 1.5 9V7.8A1.5 1.5 0 0 1 3 6.3Z"
            fill="currentColor"
            opacity={active ? 1 : 0.85}
          />
          <path
            d="M25 17.5H13.8V14.6L6.4 19.6L13.8 24.6V21.7H25A1.5 1.5 0 0 0 26.5 20.2V19A1.5 1.5 0 0 0 25 17.5Z"
            fill="currentColor"
            opacity={active ? 1 : 0.85}
          />
        </svg>
      );
    case "me":
      return (
        <svg className={className} viewBox="0 0 28 28" aria-hidden="true">
          <circle cx="14" cy="9.4" r="5" fill="currentColor" opacity={active ? 1 : 0.85} />
          <path
            d="M4.6 23.3c.5-4.7 4.5-7.8 9.4-7.8s8.9 3.1 9.4 7.8c.1 1-.7 1.8-1.7 1.8H6.3c-1 0-1.8-.8-1.7-1.8Z"
            fill="currentColor"
            opacity={active ? 0.92 : 0.78}
          />
        </svg>
      );
  }
}
