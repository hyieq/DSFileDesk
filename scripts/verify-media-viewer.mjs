/* 全屏媒体查看器验收：沉浸态无 UI、点击显隐、双指缩放、原图、视频（仅本地用） */
import fs from "node:fs";

const PORT = Number(process.env.CDP_PORT || 9340);
const BASE = process.env.APP_URL || "http://127.0.0.1:1461";
const OUT = "D:/tmp/shots";
fs.mkdirSync(OUT, { recursive: true });

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((t) => t.type === "page");
if (!page) throw new Error("没有可用的页面目标");

const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const waiting = new Map();
ws.addEventListener("message", (raw) => {
  const msg = JSON.parse(raw.data);
  if (msg.id && waiting.has(msg.id)) {
    const { resolve, reject } = waiting.get(msg.id);
    waiting.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
  }
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
await new Promise((r) => ws.addEventListener("open", r));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = async (expression) => {
  const result = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails)
    throw new Error(result.exceptionDetails.text + " " + expression);
  return result.result?.value;
};
const shot = async (name) => {
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(`${OUT}/${name}.png`, Buffer.from(data, "base64"));
  console.log("  shot", name);
};
const waitFor = async (expression, ms = 8000) => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await ev(expression)) return true;
    await sleep(120);
  }
  return false;
};
const tap = async (x, y) => {
  await send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y, radiusX: 6, radiusY: 6, force: 1 }],
  });
  await sleep(60);
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(420);
};
/** 双指：从 dist 张开到 dist*ratio，围绕 center */
const pinch = async (cx, cy, from, to, steps = 8) => {
  const pts = (d) => [
    { x: cx - d, y: cy, radiusX: 6, radiusY: 6, force: 1, id: 1 },
    { x: cx + d, y: cy, radiusX: 6, radiusY: 6, force: 1, id: 2 },
  ];
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pts(from) });
  for (let i = 1; i <= steps; i++) {
    const d = from + ((to - from) * i) / steps;
    await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(d) });
    await sleep(28);
  }
  await sleep(120);
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(420);
};
/** 单指从 a 拖到 b */
const drag = async (ax, ay, bx, by, steps = 10) => {
  await send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: ax, y: ay, radiusX: 6, radiusY: 6, force: 1 }],
  });
  for (let i = 1; i <= steps; i++) {
    await send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        {
          x: ax + ((bx - ax) * i) / steps,
          y: ay + ((by - ay) * i) / steps,
          radiusX: 6,
          radiusY: 6,
          force: 1,
        },
      ],
    });
    await sleep(22);
  }
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(420);
};

const view = () =>
  ev(`(() => {
    const root = document.querySelector('.mv');
    if (!root) return { open: false };
    const img = root.querySelector('.mv-slot:nth-child(2) .mv-image');
    const head = root.querySelector('.mv-head');
    const foot = root.querySelector('.mv-foot');
    const cs = (el) => el ? getComputedStyle(el) : null;
    return {
      open: true,
      chrome: root.dataset.chrome,
      headOpacity: head ? Number(cs(head).opacity) : null,
      footOpacity: foot ? Number(cs(foot).opacity) : null,
      headPointer: head ? cs(head).pointerEvents : null,
      transform: img ? img.style.transform : '',
      src: img ? img.getAttribute('src') : '',
      isVideo: !!root.querySelector('.mv-video'),
      pager: root.querySelector('.mv-pager')?.textContent?.trim() || '',
      meta: root.querySelector('.mv-meta span')?.textContent || '',
      bg: cs(root).backgroundColor,
      pos: cs(root).position,
      zIndex: cs(root).zIndex,
      tools: [...root.querySelectorAll('.mv-tool')].map(e => e.textContent.trim()),
      videoBar: !!root.querySelector('.mv-video-bar'),
    };
  })()`);

const scaleOf = async () => {
  const t = await view();
  const m = /scale\(([\d.]+)\)/.exec(t.transform || "");
  return m ? Number(m[1]) : 1;
};

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", {
  width: 390,
  height: 844,
  deviceScaleFactor: 2,
  mobile: true,
});
await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await send("Emulation.setEmulatedMedia", {
  features: [{ name: "prefers-color-scheme", value: "light" }],
});

await send("Page.navigate", { url: BASE + "/" });
await sleep(1200);
await ev(`(async () => {
  await fetch('/api/auth/login', { method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ username:'admin', password:'admin12345' }) });
  return 1;
})()`);
await send("Page.reload", { ignoreCache: true });
await sleep(2000);
await waitFor(`!!document.querySelector('.app.mobile')`);

/* 进相册 */
const tab = await ev(`(() => {
  const b = [...document.querySelectorAll('.m-tab')].find(e => e.textContent.includes('相册'));
  const r = b.getBoundingClientRect();
  return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
})()`);
await tap(tab.x, tab.y);
await waitFor(`document.querySelectorAll('.album-tile').length > 0`, 10000);
await sleep(1200);

/* 打开一张真正的 JPEG（相册里也有 RAW，那种会正确降级成提示并跳过） */
const tile = await ev(`(() => {
  const e = [...document.querySelectorAll('.album-tile')]
    .find(t => /\\.jpe?g$/i.test(t.getAttribute('aria-label') || ''));
  if (!e) return null;
  const r = e.getBoundingClientRect();
  return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
})()`);
if (!tile) throw new Error("相册里没有 JPEG 可测");
await tap(tile.x, tile.y);
await waitFor(`!!document.querySelector('.mv')`, 6000);
await waitFor(`!!document.querySelector('.mv-image')`, 6000);
await sleep(1200);

const v1 = await view();
console.log("打开后", JSON.stringify({
  chrome: v1.chrome, head: v1.headOpacity, foot: v1.footOpacity,
  pos: v1.pos, z: v1.zIndex, bg: v1.bg,
}));
await shot("mv-immersive");

/* 点一下：UI 出现 */
const cx = 195;
const cy = 420;
await tap(cx, cy);
await sleep(360);
const v2 = await view();
console.log("点一下后", JSON.stringify({ chrome: v2.chrome, head: v2.headOpacity, tools: v2.tools }));
await shot("mv-chrome-on");

/* 双指放大 */
await pinch(cx, cy, 40, 140);
const s1 = await scaleOf();
const v3 = await view();
console.log("双指放大", JSON.stringify({ scale: s1, transform: v3.transform }));
await shot("mv-zoomed");

/* 放大后单指拖动应该是平移，不能换图 */
const beforePath = await ev(`document.querySelector('.mv-meta b')?.textContent`);
await drag(200, 420, 130, 400);
const afterPath = await ev(`document.querySelector('.mv-meta b')?.textContent`);
const movedT = await view();
console.log("放大后拖动", JSON.stringify({ same: beforePath === afterPath, t: movedT.transform }));
await shot("mv-panned");

/* 缩回 1 倍再点一下显示 UI */
await pinch(cx, cy, 140, 40);
const s2 = await scaleOf();
await tap(cx, cy);
const v4 = await view();
console.log("缩小回去", JSON.stringify({ scale: s2, chrome: v4.chrome }));

/* 单指左滑翻页 */
const firstName = await ev(`document.querySelector('.mv-meta b')?.textContent`);
await drag(320, 420, 90, 420);
await sleep(700);
const secondName = await ev(`document.querySelector('.mv-meta b')?.textContent`);
console.log("左滑翻页", JSON.stringify({ from: firstName, to: secondName }));
await shot("mv-next");

/* 查看原图 */
await tap(cx, cy);
await sleep(360);
const originalBtn = await ev(`(() => {
  const b = [...document.querySelectorAll('.mv-tool')].find(e => e.textContent.includes('查看原图'));
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
})()`);
let originalSrc = "";
if (originalBtn) {
  await tap(originalBtn.x, originalBtn.y);
  await sleep(1200);
  originalSrc = await ev(`document.querySelector('.mv-slot:nth-child(2) .mv-image')?.getAttribute('src') || ''`);
}
console.log("查看原图", JSON.stringify({ clicked: !!originalBtn, src: originalSrc.slice(0, 60) }));

/* 关闭 → 回到相册，退出全屏 */
await ev(`window.__fdBack()`);
await sleep(600);
const closed = await ev(`!document.querySelector('.mv')`);
console.log("返回键关闭", closed);

/* 视频：切到视频模式看控件（如果没有视频素材就跳过） */
const hasVideo = await ev(`(() => {
  return [...document.querySelectorAll('.album-tile')].some(t => t.querySelector('.album-video'));
})()`);
let videoResult = null;
if (hasVideo) {
  const vs = await ev(`(() => {
    const t = [...document.querySelectorAll('.album-tile')].find(e => e.querySelector('.album-video'));
    const r = t.getBoundingClientRect();
    return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
  })()`);
  await tap(vs.x, vs.y);
  await waitFor(`!!document.querySelector('.mv-video')`, 6000);
  await sleep(1200);
  const vv1 = await view();
  await tap(cx, cy);
  const vv2 = await view();
  videoResult = { isVideo: vv1.isVideo, videoBar: vv2.videoBar, chrome: vv2.chrome };
  await shot("mv-video");
  await ev(`window.__fdBack()`);
  await sleep(500);
}

const checks = [
  ["沉浸态没有 UI", v1.chrome === "off" && v1.headOpacity === 0 && v1.footOpacity === 0],
  ["UI 隐藏时不挡手势", v1.headPointer === "none"],
  ["查看器铺满全屏", v1.pos === "fixed" && v1.zIndex === "200" && v1.bg === "rgb(0, 0, 0)"],
  ["点一下显示 UI", v2.chrome === "on" && v2.headOpacity === 1],
  ["双指放大生效", s1 > 1.4, `scale=${s1}`],
  ["放大后拖动不换图", beforePath === afterPath],
  ["放大后平移生效", /translate\((-?\d+(\.\d+)?)px/.test(movedT.transform)],
  ["缩小回 1 倍", s2 <= 1.05, `scale=${s2}`],
  ["左滑翻到下一张", firstName !== secondName],
  ["有查看原图按钮", !!originalBtn],
  ["查看原图走 /api/fs/raw", originalSrc.includes("/api/fs/raw")],
  ["返回键关闭查看器", closed === true],
];
if (videoResult) {
  checks.push(["视频用统一查看器", videoResult.isVideo === true]);
  checks.push(["视频控制条随点击出现", videoResult.videoBar === true]);
}

console.log("");
for (const [name, ok] of checks) console.log(`${ok ? "✓" : "✗"} ${name}`);
if (checks.some(([, ok]) => !ok)) process.exitCode = 1;

ws.close();
