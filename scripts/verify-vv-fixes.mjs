/* 两个手感 bug 的验收：
   1. 查看器里任何时候点一下都能开关 UI（包括捏合过、翻过页之后）
   2. 翻页松手后要播完收尾动画，而不是瞬间换图 */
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
};
const waitFor = async (expression, ms = 8000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await ev(expression)) return true;
    await sleep(120);
  }
  return false;
};

const points = (list) =>
  list.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y), radiusX: 6, radiusY: 6, force: 1 }));
const touch = async (type, list) => {
  await send("Input.dispatchTouchEvent", {
    type,
    touchPoints: type === "touchEnd" ? [] : points(list),
  });
};
const tap = async (x, y, holdMs = 55) => {
  await touch("touchStart", [{ x, y }]);
  await sleep(holdMs);
  await touch("touchEnd", []);
  await sleep(340);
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

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};

/* 轨道当前实际渲染的位移（读 computed，能反映动画中间态） */
const trackX = () =>
  ev(`(() => { const t=document.querySelector('.mv-track'); if(!t) return null;
    const m=new DOMMatrixReadOnly(getComputedStyle(t).transform);
    return { x: Math.round(m.m41), transition: getComputedStyle(t).transitionDuration }; })()`);
const chromeState = () =>
  ev(`document.querySelector('.mv')?.dataset.chrome || ''`);
const indexOf = () =>
  ev(`document.querySelector('.mv-meta span')?.textContent?.match(/^(\\d+)/)?.[1] || ''`);

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", {
  width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
});
await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await send("Page.navigate", { url: BASE + "/" });
await sleep(1200);
await ev(`localStorage.setItem('fd.album.cols','3')`);
await ev(`(async () => { await fetch('/api/auth/login', { method:'POST',
  headers:{'Content-Type':'application/json'},
  body: JSON.stringify({ username:'admin', password:'admin12345' }) }); return 1; })()`);
await send("Page.reload", { ignoreCache: true });
await sleep(2000);
await waitFor(`!!document.querySelector('.app.mobile')`);

/* 进相册，打开一张非边缘的 JPEG */
const albumTab = await ev(`(() => { const b=[...document.querySelectorAll('.m-tab')]
  .find(e=>e.textContent.includes('相册')); const r=b.getBoundingClientRect();
  return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2) }; })()`);
await tap(albumTab.x, albumTab.y);
await waitFor(`document.querySelectorAll('.album-tile').length > 0`, 10000);
await sleep(800);

const tile = await ev(`(() => { const all=[...document.querySelectorAll('.album-tile')]
  .filter(t => /\\.jpe?g$/i.test(t.getAttribute('aria-label')||''));
  const e = all[1] || all[0];
  if(!e) return null; const r=e.getBoundingClientRect();
  return { x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2) }; })()`);
if (!tile) throw new Error("相册里没有 JPEG 可测");
await tap(tile.x, tile.y);
await waitFor(`!!document.querySelector('.mv-slot:nth-child(2) .mv-image')`, 8000);
await sleep(1000);

/* ---------------- 1. 点击必须稳定开关 UI ---------------- */
check("打开即沉浸无 UI", (await chromeState()) === "off", await chromeState());

let on = 0;
for (let i = 0; i < 3; i++) {
  const before = await chromeState();
  await tap(195, 420);
  const after = await chromeState();
  if (before !== after) on++;
}
check("连续 3 次单击都能切 UI", on === 3, `${on}/3`);

/* 长按 320ms 也算点击（之前 260ms 上限会漏） */
const beforeHold = await chromeState();
await tap(195, 420, 320);
check("按久一点（320ms）也能切 UI", (await chromeState()) !== beforeHold,
  `${beforeHold} → ${await chromeState()}`);

/* 捏合一次之后，点击必须还有效 —— 这是之前彻底失效的场景 */
await touch("touchStart", [{ x: 150, y: 420, id: 1 }, { x: 240, y: 420, id: 2 }]);
for (let i = 1; i <= 8; i++) {
  await touch("touchMove", [{ x: 150 - i * 6, y: 420, id: 1 }, { x: 240 + i * 6, y: 420, id: 2 }]);
  await sleep(24);
}
await touch("touchEnd", []);
await sleep(700);
const afterPinchChrome = await chromeState();
await tap(195, 420);
check("捏合之后单击仍然能切 UI", (await chromeState()) !== afterPinchChrome,
  `${afterPinchChrome} → ${await chromeState()}`);

/* 缩放归位，准备翻页测试 */
await ev(`document.querySelector('.mv-info') || 1`);
let guard = 0;
while ((await ev(`(() => { const m=/\\(([\\d.]+)\\)/.exec(document.querySelector('.mv-slot:nth-child(2) .mv-image')?.style.transform||''); return m?Number(m[1]):1; })()`)) > 1.02 && guard++ < 6) {
  await tap(195, 420);
  await sleep(60);
  await tap(195, 420);
  await sleep(400);
}
await sleep(300);

/* ---------------- 2. 翻页要有收尾动画 ---------------- */
const startIndex = await indexOf();
/* 静止基准：轨道常态是 -33.3333% 的自身宽度，不是 0 */
const restX = (await trackX()).x;
/* 拖到一半就松手（超过 72px 阈值，触发翻页） */
await dragHold(300, 420, 170, 420, 8);
const midX = await trackX();
check("拖动中轨道无过渡（跟手）", midX && midX.transition.startsWith("0s"), JSON.stringify(midX));

await touch("touchEnd", []);
/* 松手后立刻采样：应该正处于动画中间，还没换图 */
await sleep(60);
const during = await trackX();
const duringIndex = await indexOf();
check("松手后有收尾动画在跑", !!during && !during.transition.startsWith("0s"),
  JSON.stringify(during));
check("动画期间还没换图", duringIndex === startIndex, `${startIndex} → ${duringIndex}`);

/* 动画结束：确实翻到下一张，且轨道回到 0 */
await sleep(500);
const end = await trackX();
const endIndex = await indexOf();
check("动画结束后翻到下一张", endIndex === String(Number(startIndex) + 1),
  `${startIndex} → ${endIndex}`);
check("动画结束后轨道归位", Math.abs(end.x - restX) <= 2,
  `x=${end.x} rest=${restX}`);

/* 反向：拖不够阈值应带回弹动画滑回 */
const backIndex = await indexOf();
await dragHold(300, 420, 260, 420, 6);
await touch("touchEnd", []);
await sleep(60);
const bounce = await trackX();
check("不够阈值时也在回弹（有过渡）", !!bounce && !bounce.transition.startsWith("0s"),
  JSON.stringify(bounce));
await sleep(500);
check("回弹后仍是同一张", (await indexOf()) === backIndex,
  `${backIndex} → ${await indexOf()}`);

await shot("vv-fixes-final");
console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
