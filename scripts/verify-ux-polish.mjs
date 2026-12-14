/* 相册/查看器体验优化验收：横滑轴向、跟手连滑、放大态 UI、详情、单行 Head、
   捏合列数与位置补偿、右侧日期滑块、文件管理器统一查看器。 */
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
    msg.error
      ? reject(new Error(JSON.stringify(msg.error)))
      : resolve(msg.result);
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
};
const waitFor = async (expression, ms = 8000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await ev(expression)) return true;
    await sleep(120);
  }
  return false;
};
const one = (points) =>
  points.map((p) => ({
    x: Math.round(p.x),
    y: Math.round(p.y),
    radiusX: 6,
    radiusY: 6,
    force: 1,
  }));
const touch = async (type, points) => {
  await send("Input.dispatchTouchEvent", {
    type,
    touchPoints: type === "touchEnd" ? [] : one(points),
  });
};
const tap = async (x, y) => {
  await touch("touchStart", [{ x, y }]);
  await sleep(55);
  await touch("touchEnd", []);
  await sleep(120);
};
const dragHold = async (ax, ay, bx, by, steps = 10) => {
  await touch("touchStart", [{ x: ax, y: ay }]);
  for (let i = 1; i <= steps; i++) {
    await touch("touchMove", [
      { x: ax + ((bx - ax) * i) / steps, y: ay + ((by - ay) * i) / steps },
    ]);
    await sleep(22);
  }
};
const drag = async (ax, ay, bx, by, steps = 10) => {
  await dragHold(ax, ay, bx, by, steps);
  await touch("touchEnd", []);
  await sleep(500);
};
/* 真机点完按钮后 :hover 会留在元素上；这里用鼠标 hover 复现同样的残留 */
const hoverAt = async (x, y) => {
  await send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    button: "none",
  });
  await sleep(160);
};
const pinch = async (cx, cy, from, to, steps = 10) => {
  const pts = (d) => [
    { x: cx - d, y: cy, id: 1 },
    { x: cx + d, y: cy, id: 2 },
  ];
  await touch("touchStart", pts(from));
  for (let i = 1; i <= steps; i++) {
    await touch("touchMove", pts(from + ((to - from) * i) / steps));
    await sleep(26);
  }
  await touch("touchEnd", []);
  await sleep(500);
};
const box = (selector) =>
  ev(`(() => { const e = document.querySelector(${JSON.stringify(selector)});
    if (!e) return null; const r = e.getBoundingClientRect();
    return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2),
      left:r.left, top:r.top, right:r.right, bottom:r.bottom, w:r.width, h:r.height }; })()`);
const tabBox = (name) =>
  ev(`(() => { const b=[...document.querySelectorAll('.m-tab')].find(e=>e.textContent.includes(${JSON.stringify(name)}));
    if(!b) return null; const r=b.getBoundingClientRect();
    return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2) }; })()`);
const byName = (name) =>
  ev(`(() => { const e=[...document.querySelectorAll('.app.mobile .file-entry')]
    .find(x => x.getAttribute('data-file-path')?.endsWith(${JSON.stringify("/" + name)}));
    if(!e) return null; const r=e.getBoundingClientRect();
    return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2) }; })()`);

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};

const viewer = () =>
  ev(`(() => { const r=document.querySelector('.mv'); if(!r) return {open:false};
    const track=r.querySelector('.mv-track');
    const img=r.querySelector('.mv-slot:nth-child(2) .mv-image');
    const cs=(e)=>e?getComputedStyle(e):null;
    return { open:true, chrome:r.dataset.chrome,
      track: track?.style.transform || '',
      transform: img?.style.transform || '',
      src: img?.getAttribute('src') || '',
      slots: r.querySelectorAll('.mv-slot').length,
      /* 槽宽必须等于视口宽，否则三张图挤成一排（曾因 flex-shrink 压成 1/3） */
      slotW: Math.round(track?.querySelector('.mv-slot')?.getBoundingClientRect().width || 0),
      viewW: Math.round(r.getBoundingClientRect().width),
      sides: r.querySelectorAll('.mv-image-side').length,
      headH: cs(r.querySelector('.mv-head')).height,
      footH: cs(r.querySelector('.mv-foot')).height,
      tools: [...r.querySelectorAll('.mv-tool')].map(e=>e.textContent.trim()),
      shown: (() => {
        const b = img?.getBoundingClientRect();
        const s = r.getBoundingClientRect();
        return b ? { w: Math.round(b.width), h: Math.round(b.height), sw: Math.round(s.width), sh: Math.round(s.height) } : null;
      })(),
      info: !!document.querySelector('.mv-info'),
    }; })()`);
const trackPx = (t) => {
  const m = /([-+]?\s*[\d.]+)px\),/.exec(t.track || "");
  return m ? Number(m[1].replace(/\s+/g, "")) : 0;
};
const scaleOf = (t) => {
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
await send("Emulation.setTouchEmulationEnabled", {
  enabled: true,
  maxTouchPoints: 5,
});
await send("Page.navigate", { url: BASE + "/" });
await sleep(1200);
await ev(`localStorage.setItem('fd.album.cols','3')`);
await ev(`(async () => { await fetch('/api/auth/login', { method:'POST',
  headers:{'Content-Type':'application/json'},
  body: JSON.stringify({ username:'admin', password:'admin12345' }) }); return 1; })()`);
await send("Page.reload", { ignoreCache: true });
await sleep(2000);
await waitFor(`!!document.querySelector('.app.mobile')`);

/* ---------------------------------------------------------------- 相册 */
const tab = await tabBox("相册");
await tap(tab.x, tab.y);
await waitFor(`document.querySelectorAll('.album-tile').length > 0`, 10000);
await sleep(900);

const headH = await ev(
  `document.querySelector('.album-top').getBoundingClientRect().height`,
);
check("相册 Head 收窄到一行", headH <= 46, `height=${Math.round(headH)}px`);
check("相册滑块已挂载", !!(await box(".album-scrub")));

/* 捏合列数 + 位置补偿 */
const before = await ev(`(() => {
  const n = document.querySelector('.album-scroll'); const top = n.getBoundingClientRect().top;
  for (const el of document.querySelectorAll('.album-tile')) {
    if (el.getBoundingClientRect().bottom > top + 4)
      return { path: el.dataset.path, top: el.getBoundingClientRect().top,
        cols: getComputedStyle(el.closest('.album-grid')).gridTemplateColumns.split(' ').length };
  }
  return null;
})()`);
await pinch(195, 430, 120, 58);
const after = await ev(`((path) => {
  const el = document.querySelector('[data-path="' + CSS.escape(path) + '"]');
  const grid = document.querySelector('.album-grid');
  return { top: el ? el.getBoundingClientRect().top : null,
    cols: getComputedStyle(grid).gridTemplateColumns.split(' ').length };
})(${JSON.stringify(before?.path || "")})`);
console.log("捏合锚点", JSON.stringify({ before, after }));
check(
  "捏合后列数变化",
  before.cols !== after.cols,
  `${before.cols} → ${after.cols}`,
);
check(
  "列数在 3–6 之间",
  after.cols >= 3 && after.cols <= 6,
  `cols=${after.cols}`,
);
check(
  "列数变化后顶部那张不跳",
  Math.abs(after.top - before.top) <= 3,
  `Δ=${Math.round((after.top - before.top) * 10) / 10}px`,
);
await shot("album-pinch-cols");

/* 日期滑块：按住拖动时显示月份气泡 */
const bar = await box(".album-scrub");
await touch("touchStart", [{ x: bar.right - 8, y: bar.top + 20 }]);
await touch("touchMove", [{ x: bar.right - 8, y: bar.bottom - 60 }]);
await sleep(350);
const bubble = await ev(
  `document.querySelector('.album-scrub-bubble')?.textContent?.trim() || ''`,
);
check("滑块按住时显示日期", /\d{4}年\d{1,2}月/.test(bubble), bubble);
const bubbleBox = await box(".album-scrub-bubble");
check(
  "气泡在屏幕中部偏左并避开手指",
  !!bubbleBox && bubbleBox.x < bar.left - 90 && bubbleBox.right < 390 * 0.63,
  bubbleBox
    ? `right=${Math.round(bubbleBox.right)} width=${Math.round(bubbleBox.w)}`
    : "无气泡",
);
await shot("album-scrub-bubble");
await touch("touchEnd", []);
await sleep(900);
check(
  "松手后气泡消失",
  !(await ev(`!!document.querySelector('.album-scrub-bubble')`)),
);
check(
  "跳月后列表仍有照片",
  (await ev(`document.querySelectorAll('.album-tile').length`)) > 0,
);

/* ---------------------------------------------------------------- 查看器 */
/* 打开一张非边缘的 JPEG，保证左右相邻图都存在 */
const tile =
  await ev(`(() => { const all=[...document.querySelectorAll('.album-tile')]
  .filter(t => /\\.jpe?g$/i.test(t.getAttribute('aria-label')||''));
  const e = all[1] || all[0];
  if(!e) return null; const r=e.getBoundingClientRect();
  return { x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2) }; })()`);
if (!tile) throw new Error("相册里没有 JPEG 可测");
await tap(tile.x, tile.y);
await waitFor(
  `!!document.querySelector('.mv-slot:nth-child(2) .mv-image')`,
  8000,
);
await sleep(1100);

let v = await viewer();
check("查看器打开且沉浸", v.open && v.chrome === "off");
check("三槽跟手轨道", v.slots === 3, `slots=${v.slots}`);
check(
  "每槽铺满视口宽",
  Math.abs(v.slotW - v.viewW) <= 1,
  `slot=${v.slotW} view=${v.viewW}`,
);
check("相邻图已就位", v.sides === 2, `sides=${v.sides}`);
check("顶栏单行压缩", parseFloat(v.headH) <= 52, `head=${v.headH}`);
check(
  "底栏四键",
  v.tools.length === 4 && v.tools.some((t) => t.includes("详情")),
  v.tools.join("/"),
);

/* 横滑：中途检查轨道只沿 X 位移 */
await dragHold(320, 430, 140, 430);
v = await viewer();
const during = trackPx(v);
check("横滑时轨道沿 X 跟手", during < -40, `x=${Math.round(during)}px`);
const ym = /,\s*([-+]?[\d.]+)px,\s*([-+]?[\d.]+)px\)/.exec(v.track || "");
check("横滑没有 Y 位移", !!ym && Math.abs(Number(ym[1])) < 1, v.track);
await shot("viewer-swipe-follow");
await touch("touchEnd", []);
await sleep(700);

/* 纵向拖动完全不动 */
const beforeY = trackPx(await viewer());
await dragHold(195, 460, 195, 220);
const afterY = trackPx(await viewer());
check(
  "1 倍纵向拖动完全不动",
  Math.abs(afterY - beforeY) < 1,
  `${beforeY} → ${afterY}`,
);
await touch("touchEnd", []);
await sleep(300);

/* 单击切 UI（现在是延时单击） */
const chromeBefore = (await viewer()).chrome;
await tap(195, 430);
await sleep(360);
const chromeAfter = (await viewer()).chrome;
check(
  "1 倍单击切 UI",
  chromeBefore !== chromeAfter,
  `${chromeBefore} → ${chromeAfter}`,
);

/* 双击只缩放，不切 UI */
const chromeD = (await viewer()).chrome;
await tap(195, 430);
await tap(195, 430);
await sleep(420);
v = await viewer();
check("双击放大", scaleOf(v) > 1.5, `scale=${scaleOf(v)}`);
check("双击不切 UI", v.chrome === chromeD, `${chromeD} → ${v.chrome}`);
await shot("viewer-zoomed");

/* 放大态单击也要切 UI */
const chromeZ = v.chrome;
await tap(195, 430);
await sleep(360);
check(
  "放大态单击切 UI",
  (await viewer()).chrome !== chromeZ,
  `from=${chromeZ}`,
);

/* 详情面板：先点一下把底栏叫出来 */
await tap(195, 430);
await sleep(360);
const detailBtn =
  await ev(`(() => { const b=[...document.querySelectorAll('.mv-tool')]
  .find(e=>e.textContent.includes('详情')); const r=b.getBoundingClientRect();
  return { x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2) }; })()`);
await tap(detailBtn.x, detailBtn.y);
await sleep(250);
const detailText = await ev(
  `document.querySelector('.mv-info')?.textContent || ''`,
);
check(
  "详情面板有拍摄时间/路径",
  detailText.includes("拍摄时间") && detailText.includes("路径"),
);
await shot("viewer-detail");
await tap(340, 90);
await sleep(200);

/* 按钮不能被残留的 hover 浅底盖成"白胶囊" */
const toolStyle = (label) =>
  ev(`(() => {
    const b=[...document.querySelectorAll('.mv-tool')].find(e=>e.textContent.includes(${JSON.stringify(label)}));
    if(!b) return null;
    const s=getComputedStyle(b);
    const m=/rgba?\\(([^)]+)\\)/.exec(s.backgroundColor);
    const parts=m ? m[1].split(',').map(v=>Number(v.trim())) : [0,0,0,1];
    return { bg:s.backgroundColor, alpha:parts.length>3?parts[3]:1, color:s.color, text:b.textContent.trim() };
  })()`);
const detailTool = await toolStyle("详情");
if (detailTool) await hoverAt(195, 800);
const downloadTool = await toolStyle("下载");
/* 全局 button:hover 的浅色底是 #f5f5f5（完全不透明）；这里要求保持半透明深底 */
const notWashedOut = (one) => !!one && one.alpha < 0.6;
check(
  "工具按钮点击/悬停后不会变成白色空白块",
  notWashedOut(await toolStyle("详情")) && notWashedOut(downloadTool),
  JSON.stringify({ detail: await toolStyle("详情"), download: downloadTool }),
);

/* 横竖屏切换的铺满效果在 verify-media-loading.mjs 里用 6000×4000 大图验证：
   这里打开的可能是 1×1 测试图，放大到铺满没有意义。 */


/* ---------------------------------------------------------------- 文件管理器 */
await ev(`document.querySelector('.mv-head button')?.click()`);
await sleep(400);
const fileTab = await tabBox("文件");
if (fileTab) {
  await tap(fileTab.x, fileTab.y);
  await sleep(700);
  const folder = await byName("Photos");
  if (folder) {
    await tap(folder.x, folder.y);
    await sleep(900);
    const image = await byName("IMG_0001.jpg");
    if (image) {
      await tap(image.x, image.y);
      await waitFor(`!!document.querySelector('.mv')`, 6000);
      await sleep(800);
      const src = await ev(
        `document.querySelector('.mv-slot:nth-child(2) .mv-image')?.getAttribute('src') || ''`,
      );
      check(
        "文件管理器图片走 MediaViewer",
        src.includes("/api/fs/thumb"),
        src.slice(0, 70),
      );
      await shot("fileviewer-unified");
    } else check("文件管理器图片走 MediaViewer", false, "没找到样本图片");
  } else check("文件管理器图片走 MediaViewer", false, "没找到 Photos 目录");
} else check("文件管理器图片走 MediaViewer", false, "没有文件 Tab");

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
