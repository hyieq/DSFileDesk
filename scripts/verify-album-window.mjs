/* 相册验收：年月跳转、窗口化（DOM 上限 + 位置补偿 + 反向补齐）、层级、缩略图兜底（仅本地用） */
import fs from "node:fs";

const PORT = Number(process.env.CDP_PORT || 9340);
const BASE = process.env.APP_URL || "http://127.0.0.1:1461";
const OUT = "D:/tmp/shots";
fs.mkdirSync(OUT, { recursive: true });

const page = await (
  await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, {
    method: "PUT",
  })
).json();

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
const evaluate = async (expression) => {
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
    if (await evaluate(expression)) return true;
    await sleep(120);
  }
  return false;
};
const touch = async (x, y, hold = 80) => {
  await send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y, radiusX: 8, radiusY: 8, force: 1 }],
  });
  await sleep(hold);
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(300);
};
const box = (selector) =>
  evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);

const state = () =>
  evaluate(`(() => {
    const scroller = document.querySelector('.album-scroll');
    const tiles = [...document.querySelectorAll('.album-tile')];
    const names = tiles.map(t => t.getAttribute('aria-label'));
    return {
      tiles: tiles.length,
      unique: new Set(names).size,
      dates: [...document.querySelectorAll('.album-date')].map(e => e.firstChild.textContent),
      fallbacks: [...document.querySelectorAll('.album-fallback i')].map(e => e.textContent),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      scrollTop: Math.round(scroller?.scrollTop || 0),
      scrollHeight: Math.round(scroller?.scrollHeight || 0),
      more: document.querySelector('.album-more')?.textContent?.trim() || '',
      busy: !!document.querySelector('.album-more .spin'),
      sub: document.querySelector('.album-title span')?.textContent,
    };
  })()`);

const settle = async (ms = 20000) => {
  const started = Date.now();
  let last = -1;
  let stable = 0;
  while (Date.now() - started < ms) {
    const s = await state();
    if (!s.busy && s.more === "已经到底了") return s;
    if (!s.busy && s.tiles === last) {
      if (++stable >= 8) return s;
    } else stable = 0;
    last = s.tiles;
    await sleep(200);
  }
  return state();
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
await send("Emulation.setEmulatedMedia", {
  features: [{ name: "prefers-color-scheme", value: "light" }],
});

await send("Page.navigate", { url: BASE + "/" });
await sleep(1200);
await evaluate(`(async () => {
  const body = JSON.stringify({ username: 'admin', password: 'admin12345' });
  await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  return 1;
})()`);
await send("Page.reload", { ignoreCache: true });
await sleep(1800);
await waitFor(`!!document.querySelector('.app.mobile')`);

/* 1) 相册 Tab */
const tab = await evaluate(`(() => {
  const b = [...document.querySelectorAll('.m-tab')].find(e => e.textContent.includes('相册'));
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`);
if (!tab) throw new Error("底部没有相册 Tab");
await touch(tab.x, tab.y);
await waitFor(`document.querySelectorAll('.album-tile').length > 0`);
const s1 = await settle();
console.log("首屏", JSON.stringify(s1));
await shot("album-window-first");

/* 2) 一直往下翻：DOM 不能超过上限，位置不能跳，滚到头要真的到底 */
let maxTiles = s1.tiles;
let trimmed = false;
let probe = null;
let before = s1;
let guard = 0;
while (guard++ < 80) {
  await evaluate(`(() => {
    const scroller = document.querySelector('.album-scroll');
    scroller.scrollTop = scroller.scrollHeight;
    scroller.getBoundingClientRect();
    const top = scroller.getBoundingClientRect().top;
    const first = [...document.querySelectorAll('.album-tile')].find(t => t.getBoundingClientRect().bottom > top + 4);
    window.__probe = first ? { name: first.dataset.path, top: Math.round(first.getBoundingClientRect().top) } : null;
    return 1;
  })()`);
  await sleep(400);
  const now = await settle(10000);
  if (now.tiles > maxTiles) maxTiles = now.tiles;
  if (now.tiles < before.tiles) trimmed = true;
  /* 位置补偿：加载前后同一张图不该上下跳 */
  const after = await evaluate(`(() => {
    const p = window.__probe;
    if (!p) return null;
    const el = [...document.querySelectorAll('.album-tile')].find(t => t.dataset.path === p.name);
    return el ? Math.round(el.getBoundingClientRect().top) : 'gone';
  })()`);
  if (!probe && typeof after === "number") {
    probe = {
      name: await evaluate(`window.__probe.name`),
      before: await evaluate(`window.__probe.top`),
      after,
    };
  }
  before = now;
  if (!now.busy && now.more === "已经到底了") break;
}
const s2 = await settle();
console.log(
  "翻到底",
  JSON.stringify({
    tiles: s2.tiles,
    maxTiles,
    trimmed,
    more: s2.more,
    last: s2.dates.slice(-2),
  }),
);
await shot("album-window-bottom");

/* 3) 回到顶部：应该反向补回被丢掉的分组，且当前看到的那张不能跳 */
await evaluate(`(() => {
  const scroller = document.querySelector('.album-scroll');
  scroller.scrollTop = 0;
  scroller.getBoundingClientRect();
  const top = scroller.getBoundingClientRect().top;
  const first = [...document.querySelectorAll('.album-tile')].find(t => t.getBoundingClientRect().bottom > top + 4);
  window.__probeUp = first ? { name: first.dataset.path, top: Math.round(first.getBoundingClientRect().top) } : null;
  return 1;
})()`);
await sleep(600);
const s3 = await settle(10000);
const upProbe = await evaluate(`(() => {
  const p = window.__probeUp;
  if (!p) return null;
  const el = [...document.querySelectorAll('.album-tile')].find(t => t.dataset.path === p.name);
  return el ? { name: p.name, before: p.top, after: Math.round(el.getBoundingClientRect().top) } : 'gone';
})()`);
console.log(
  "回到顶",
  JSON.stringify({
    tiles: s3.tiles,
    first: s3.dates[0],
    scrollTop: s3.scrollTop,
    probe: upProbe,
  }),
);

/* 4) 年月面板 */
const title = await box(".album-title-button");
await touch(title.x, title.y);
await waitFor(`!!document.querySelector('.album-sheet')`, 5000);
await sleep(600);
const picker = await evaluate(`(() => {
  const years = [...document.querySelectorAll('.album-sheet-body h4')].map(e => e.firstChild.textContent);
  const counts = [...document.querySelectorAll('.album-months button i')].map(e => Number(e.textContent));
  const tabs = document.querySelector('.m-tabs').getBoundingClientRect();
  const hit = document.elementFromPoint(tabs.left + tabs.width / 2, tabs.top + tabs.height / 2);
  return {
    years,
    months: document.querySelectorAll('.album-months button').length,
    sum: counts.reduce((a, b) => a + b, 0),
    coversTabs: !!hit?.closest('.album-sheet-mask'),
  };
})()`);
console.log("年月面板", JSON.stringify(picker));
await shot("album-window-months");

/* 5) 跳到某个可见的月份 */
const target = await evaluate(`(() => {
  const buttons = [...document.querySelectorAll('.album-months button')];
  const visible = buttons.filter(b => {
    const r = b.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight;
  });
  const b = visible[visible.length - 1];
  if (!b) return null;
  const r = b.getBoundingClientRect();
  const year = b.closest('section').querySelector('h4').firstChild.textContent;
  return {
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    label: b.firstChild.textContent.trim(),
    year,
  };
})()`);
if (!target) throw new Error("年月面板里没有可见的月份按钮");
await touch(target.x, target.y);
await sleep(600);
const s5 = await settle();
console.log(
  "跳转后",
  JSON.stringify({
    target,
    dates: s5.dates.slice(0, 2),
    tiles: s5.tiles,
    scrollTop: s5.scrollTop,
    sheet: await evaluate(`!!document.querySelector('.album-sheet')`),
  }),
);
await shot("album-window-jump");

/* 6) 切到别的 Tab 再回来：位置要保住，不能跳回顶部 */
await evaluate(`(() => {
  const s = document.querySelector('.album-scroll');
  s.scrollTop = Math.min(2400, s.scrollHeight - s.clientHeight - 100);
  return 1;
})()`);
await sleep(400);
const posBefore = await evaluate(
  `Math.round(document.querySelector('.album-scroll').scrollTop)`,
);
const otherTab = await evaluate(`(() => {
  const b = [...document.querySelectorAll('.m-tab')].find(e => e.textContent.includes('我的'));
  const r = b.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`);
await touch(otherTab.x, otherTab.y);
await sleep(900);
const hiddenWhileAway = await evaluate(
  `getComputedStyle(document.querySelector('.album-page')).display === 'none'`,
);
const albumTab = await evaluate(`(() => {
  const b = [...document.querySelectorAll('.m-tab')].find(e => e.textContent.includes('相册'));
  const r = b.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`);
await touch(albumTab.x, albumTab.y);
await sleep(900);
const posAfter = await evaluate(
  `Math.round(document.querySelector('.album-scroll').scrollTop)`,
);
console.log(
  "切 Tab 往返",
  JSON.stringify({ posBefore, posAfter, hiddenWhileAway }),
);

/* 7) 长按多选：操作条必须压在底部 Tab 之上 */
const tile = await evaluate(`(() => {
  const tiles = [...document.querySelectorAll('.album-tile')];
  const el = tiles.find(t => {
    const r = t.getBoundingClientRect();
    return r.top > 140 && r.bottom < window.innerHeight - 120;
  });
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`);
if (!tile) throw new Error("视口里没有可点的缩略图");
await send("Input.dispatchTouchEvent", {
  type: "touchStart",
  touchPoints: [{ x: tile.x, y: tile.y, radiusX: 8, radiusY: 8, force: 1 }],
});
await sleep(560);
await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await sleep(600);
const bar = await evaluate(`(() => {
  const el = document.querySelector('.album-bar');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return {
    selected: document.querySelectorAll('.album-tile.selected').length,
    bottom: Math.round(r.bottom),
    viewport: window.innerHeight,
    onTop: !!hit?.closest('.album-bar'),
  };
})()`);
console.log("多选条", JSON.stringify(bar));
await shot("album-window-select");

const total = Number(
  ((s1.sub || "").match(/^[\d,]+/) || ["0"])[0].replace(/,/g, ""),
);
const expectMonth = `${target.year}年${target.label}月`;
const checks = [
  ["首屏有照片", s1.tiles > 0 && s1.dates.length >= 1],
  ["无横向溢出", s1.overflow === 0],
  ["DOM 不超过上限", maxTiles <= 4000],
  ["确实发生过裁剪", trimmed],
  ["没有重复条目", s2.unique === s2.tiles],
  ["滚到底部", s2.more === "已经到底了"],
  ["向下加载位置不跳", !!probe && Math.abs(probe.after - probe.before) <= 30],
  ["反向补齐生效", s3.tiles > s2.tiles && s3.dates[0] !== s2.dates[0]],
  [
    "向上加载位置不跳",
    !!upProbe &&
      upProbe !== "gone" &&
      Math.abs(upProbe.after - upProbe.before) <= 30,
  ],
  ["年月面板有年份和月份", picker.years.length >= 2 && picker.months >= 12],
  ["月份计数等于总数", picker.sum === total],
  ["面板盖住底部 Tab", picker.coversTabs],
  [
    "跳转到指定月份",
    s5.tiles > 0 &&
      s5.scrollTop === 0 &&
      (s5.dates[0] || "").startsWith(expectMonth),
  ],
  ["跳转后不自动往上补", s5.tiles <= 300],
  [
    "跳转后面板关闭",
    !(await evaluate(`!!document.querySelector('.album-sheet')`)),
  ],
  ["切走时隐藏而不卸载", hiddenWhileAway],
  ["切回后位置保留", posBefore > 0 && Math.abs(posAfter - posBefore) <= 4],
  ["多选条在 Tab 之上", !!bar && bar.onTop && bar.selected === 1],
  ["RAW 缩略图有占位", s1.fallbacks.includes("ARW")],
];

console.log("");
if (probe) console.log("位置补偿", JSON.stringify(probe));
for (const [name, ok] of checks) console.log(`${ok ? "✓" : "✗"} ${name}`);
if (checks.some(([, ok]) => !ok)) process.exitCode = 1;

ws.close();
await fetch(`http://127.0.0.1:${PORT}/json/close/${page.id}`);
