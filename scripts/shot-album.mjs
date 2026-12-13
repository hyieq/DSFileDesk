/* 相册验收：时间轴分组、缩略图、查看器、返回键、设置页（仅本地用） */
import fs from "node:fs";

const PORT = Number(process.env.CDP_PORT || 9340);
const BASE = process.env.APP_URL || "http://127.0.0.1:1460";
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
  evaluate(`(() => ({
    tiles: document.querySelectorAll('.album-tile').length,
    dates: [...document.querySelectorAll('.album-date')].map(e => e.firstChild.textContent),
    loaded: [...document.querySelectorAll('.album-tile img')].filter(i => i.complete && i.naturalWidth > 0).length,
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    viewer: !!document.querySelector('.media-dialog'),
    settings: !!document.querySelector('.album-settings'),
    title: document.querySelector('.album-title b')?.textContent,
    sub: document.querySelector('.album-title span')?.textContent,
  }))()`);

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
await evaluate(`(async () => {
  const state = await (await fetch('/api/auth/me')).json();
  const body = JSON.stringify({ username: 'admin', password: 'admin12345' });
  const opts = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body };
  await fetch(state?.result?.needsSetup ? '/api/auth/setup' : '/api/auth/login', opts);
  return 1;
})()`);
await send("Page.reload", { ignoreCache: true });
await sleep(1800);
await waitFor(`!!document.querySelector('.app.mobile')`);

/* 1) 切到相册 Tab */
const tab = await evaluate(`(() => {
  const b = [...document.querySelectorAll('.m-tab')].find(e => e.textContent.includes('相册'));
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`);
if (!tab) throw new Error("底部没有相册 Tab");
await touch(tab.x, tab.y);
await waitFor(`document.querySelectorAll('.album-tile').length > 0`);
await sleep(1500);
const s1 = await state();
console.log("相册首屏", JSON.stringify(s1));
await shot("album-timeline");

/* 2) 点第一张 → 查看器 */
const tile = await box(".album-tile");
await touch(tile.x, tile.y);
await waitFor(`!!document.querySelector('.media-dialog')`, 5000);
await sleep(1200);
const s2 = await state();
console.log("查看器", JSON.stringify({ viewer: s2.viewer }));
await shot("album-viewer");

/* 3) 返回键关查看器 */
const back1 = await evaluate(`window.__fdBack()`);
await sleep(500);
const s3 = await state();
console.log("返回键", back1, "查看器还在:", s3.viewer);

/* 4) 长按进多选 */
const tile2 = await box(".album-tile");
await send("Input.dispatchTouchEvent", {
  type: "touchStart",
  touchPoints: [{ x: tile2.x, y: tile2.y, radiusX: 8, radiusY: 8, force: 1 }],
});
await sleep(560);
await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await sleep(500);
const s4 = await evaluate(`(() => ({
  selected: document.querySelectorAll('.album-tile.selected').length,
  bar: !!document.querySelector('.album-bar'),
}))()`);
console.log("长按多选", JSON.stringify(s4));
await shot("album-select");

/* 5) 我的 → 相册设置 */
const back2 = await evaluate(`window.__fdBack()`);
await sleep(300);
const me = await evaluate(`(() => {
  const b = [...document.querySelectorAll('.m-tab')].find(e => e.textContent.includes('我的'));
  const r = b.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`);
await touch(me.x, me.y);
await sleep(600);
const row = await evaluate(`(() => {
  const b = [...document.querySelectorAll('.m-row')].find(e => e.textContent.includes('相册设置'));
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`);
if (!row) throw new Error("我的页没有相册设置入口");
await touch(row.x, row.y);
await waitFor(`!!document.querySelector('.album-settings')`);
await sleep(1200);
const s5 = await state();
console.log("设置页", JSON.stringify({ settings: s5.settings }));
await shot("album-settings");

const checks = [
  ["时间轴按天分组", s1.dates.length >= 2 && s1.tiles >= 6],
  ["缩略图加载成功", s1.loaded >= 1],
  ["无横向溢出", s1.overflow === 0],
  ["点击进查看器", s2.viewer],
  ["返回键关查看器", back1 === "1" && !s3.viewer],
  ["长按进多选", s4.selected === 1 && s4.bar],
  ["设置页可打开", s5.settings],
];
console.log("");
for (const [name, ok] of checks) console.log(`${ok ? "✓" : "✗"} ${name}`);
if (checks.some(([, ok]) => !ok)) process.exitCode = 1;

ws.close();
