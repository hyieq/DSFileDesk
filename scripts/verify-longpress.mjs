/* 1.0.2 验收：长按进多选（真实触摸注入）/ 抬手不丢选中 / 多选条能下载 */
import fs from "node:fs";

const PORT = Number(process.env.CDP_PORT || 9340);
const BASE = process.env.APP_URL || "http://127.0.0.1:1450";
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
    await sleep(100);
  }
  return false;
};

/* 真实触摸：点按 = 按下后 hold 毫秒再抬起 */
const touch = async (x, y, hold) => {
  await send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y, radiusX: 8, radiusY: 8, force: 1 }],
  });
  await sleep(hold);
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(260);
};
/* 按下带一点手抖，验证容差不是 0 */
const longPress = async (x, y) => {
  await send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y, radiusX: 8, radiusY: 8, force: 1 }],
  });
  await sleep(120);
  await send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: x + 3, y: y + 4, radiusX: 8, radiusY: 8, force: 1 }],
  });
  await sleep(500);
  await send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: x + 2, y: y + 5, radiusX: 8, radiusY: 8, force: 1 }],
  });
  await sleep(60);
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(420);
};
const box = (selector) =>
  evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
const byName = (name) =>
  evaluate(`(() => {
    const el = [...document.querySelectorAll('.app.mobile .file-entry')]
      .find(e => e.getAttribute('data-file-path')?.endsWith('/${name}'));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
const state = () =>
  evaluate(`(() => {
    const bar = document.querySelector('.m-selectbar');
    return {
      mobile: !!document.querySelector('.app.mobile'),
      selected: document.querySelectorAll('.app.mobile .file-entry.selected').length,
      bar: !!bar,
      title: document.querySelector('.app.mobile .m-title b')?.textContent,
      dl: (window.__dl || []).length,
    };
  })()`);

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
await send("Page.addScriptToEvaluateOnNewDocument", {
  source: `window.__dl = [];
  window.FileDeskBridge = {
    download: function(p, n){ window.__dl.push({ p: p, n: n }); },
    checkUpdate: function(){}, openSettings: function(){},
    getVersion: function(){ return "1.0.2"; },
    getServerUrl: function(){ return "https://lanqiao.hyieq.org:8092/"; }
  };`,
});

await send("Page.navigate", { url: BASE + "/" });
await sleep(1200);
await evaluate(`(async () => {
  const state = await (await fetch('/api/auth/me')).json();
  if (state?.result?.needsSetup) {
    await fetch('/api/auth/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }) });
  } else {
    await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }) });
  }
  return 1;
})()`);
await send("Page.reload", { ignoreCache: true });
await sleep(1800);
if (!(await waitFor(`!!document.querySelector('.app.mobile')`))) throw new Error("没进移动端布局");

/* 进 Workshop */
let point = await byName("Workshop");
await touch(point.x, point.y, 90);
await waitFor(`document.querySelectorAll('.app.mobile .file-entry').length > 6`);
console.log("进入目录", JSON.stringify(await state()));

/* 1) 短按不应进多选（阈值 450ms，按 90ms） */
const afterTap = await state();

/* 2) 长按第一条：带 3~5px 手抖，必须仍能触发 */
point = await byName("note-1.txt");
await longPress(point.x, point.y);
const afterLong = await state();
console.log("长按后", JSON.stringify(afterLong));

/* 3) 抬手后延时再查：选中不能被那次 click 吃掉 */
await sleep(600);
const afterSettle = await state();
await shot("v102-select1");

/* 4) 再点第二条 → 加选 */
point = await byName("note-2.txt");
await touch(point.x, point.y, 80);
const afterSecond = await state();

/* 5) 顶栏全选 */
const allBtn = await evaluate(`(() => {
  const b = [...document.querySelectorAll('.app.mobile .m-textbtn')][0];
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`);
if (allBtn) await touch(allBtn.x, allBtn.y, 80);
const afterAll = await state();
await shot("v102-select-all");

/* 6) 下载：点操作条第一个按钮 */
const dlBtn = await box(".m-selectbar-body button");
await touch(dlBtn.x, dlBtn.y, 80);
const afterDownload = await state();

/* 7) 取消：顶栏左侧 X */
const cancelBtn = await box(".app.mobile .m-head .m-icon");
if (cancelBtn) await touch(cancelBtn.x, cancelBtn.y, 80);
const afterCancel = await state();

const checks = [
  ["短按不进多选", afterTap.selected === 0 && !afterTap.bar],
  ["长按进多选", afterLong.selected >= 1 && afterLong.bar],
  ["抬手不丢选中", afterSettle.selected >= 1 && afterSettle.bar],
  ["点按加选", afterSecond.selected === afterSettle.selected + 1],
  ["全选可用", afterAll.selected > afterSecond.selected],
  ["下载走原生桥", afterDownload.dl >= 1],
  ["取消退出多选", afterCancel.selected === 0 && !afterCancel.bar],
];
console.log("");
for (const [name, ok] of checks) console.log(`${ok ? "✓" : "✗"} ${name}`);
console.log("\n明细", JSON.stringify({ afterTap, afterLong, afterSettle, afterSecond, afterAll, afterDownload, afterCancel }, null, 1));
if (checks.some(([, ok]) => !ok)) process.exitCode = 1;

ws.close();
