/* 用 CDP 在移动视口里截图，验证布局（仅本地开发用） */
import fs from "node:fs";

const PORT = Number(process.env.CDP_PORT || 9340);
const BASE = process.env.APP_URL || "http://127.0.0.1:1450";
const OUT = process.env.OUT_DIR || "D:/tmp/shots";
const W = Number(process.env.VW || 390);
const H = Number(process.env.VH || 844);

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
  console.log("shot", name);
};
const waitFor = async (expression, ms = 8000) => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await evaluate(expression)) return true;
    await sleep(150);
  }
  return false;
};
/* 触摸长按：pointerdown 后等过阈值再抬起 */
const longPress = async (selector, nth = 0) => {
  await evaluate(`(() => {
    const el = document.querySelectorAll('${selector}')[${nth}];
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, pointerType: 'touch', button: 0,
      clientX: r.left + 30, clientY: r.top + 20,
    }));
    window.__press = el;
  })()`);
  await sleep(650);
  await evaluate(`(() => {
    window.__press?.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' }));
    window.__press = null;
  })()`);
  await sleep(450);
};

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", {
  width: W,
  height: H,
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

const auth = await evaluate(`(async () => {
  const state = await (await fetch('/api/auth/me')).json();
  if (state?.result?.needsSetup) {
    const r = await fetch('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    return 'setup:' + r.status;
  }
  const r = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
  });
  return 'login:' + r.status;
})()`);
console.log("auth", auth);
await evaluate(`localStorage.setItem('filedesk-theme','light')`);

await send("Page.reload", { ignoreCache: true });
await sleep(1600);
await waitFor(`!!document.querySelector('.app.mobile')`);
await sleep(500);
await shot("01-root");

await evaluate(`document.querySelector('[data-file-path="/Workshop"]')?.dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
await sleep(1500);
await waitFor(`!!document.querySelector('[data-file-path*="产品图"]')`);
await sleep(600);
await shot("02-grid");

/* 切到列表视图 */
await evaluate(`[...document.querySelectorAll('.m-head .m-icon')].pop().click()`);
await sleep(400);
await evaluate(`[...document.querySelectorAll('.m-sheet-row button')].find(x=>x.textContent.includes('列表'))?.click()`);
await sleep(300);
await evaluate(`document.querySelector('.m-sheet-cancel')?.click()`);
await sleep(900);
await shot("03-list");

/* 长按进多选 */
await longPress(".file-entry", 2);
await shot("04-sheet-entry");

/* 删除确认框 */
await evaluate(`[...document.querySelectorAll('.m-actions button')].find(x=>x.textContent.trim()==='删除')?.click()`);
await sleep(600);
await shot("05-dialog-delete");
await evaluate(`document.querySelector('.modal-actions button')?.click()`);
await sleep(400);

/* 清空选中，打开图片 */
console.log(
  "before-clear",
  await evaluate(
    `JSON.stringify({ selectbar: !!document.querySelector('.m-selectbar'), modal: !!document.querySelector('.modal-backdrop') })`,
  ),
);
await evaluate(`document.querySelector('.m-selectbar-head button')?.click()`);
await sleep(500);
console.log(
  "after-clear",
  await evaluate(
    `JSON.stringify({ selectbar: !!document.querySelector('.m-selectbar') })`,
  ),
);
console.log(
  "tap",
  await evaluate(`(() => {
  const el = [...document.querySelectorAll('.file-entry')].find(x => (x.dataset.filePath||'').includes('产品图-01'));
  if (!el) return 'no-element';
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  return 'clicked:' + el.dataset.filePath;
})()`),
);
await sleep(2000);
console.log(
  "viewer?",
  await evaluate(
    `JSON.stringify({ modal: !!document.querySelector('.media-modal'), sel: !!document.querySelector('.m-selectbar'), dialog: !!document.querySelector('.modal-backdrop'), tabs: document.querySelectorAll('.m-tab').length })`,
  ),
);
await shot("06-photo-viewer");
await evaluate(`document.querySelector('.media-action.photo-close')?.click()`);
await sleep(500);

/* 网格 + 多选勾选态 */
await evaluate(`[...document.querySelectorAll('.m-head .m-icon')].pop().click()`);
await sleep(300);
await evaluate(`[...document.querySelectorAll('.m-sheet-row button')].find(x=>x.textContent.includes('网格'))?.click()`);
await sleep(200);
await evaluate(`document.querySelector('.m-sheet-cancel')?.click()`);
await sleep(700);
await longPress(".file-entry", 3);
await evaluate(`document.querySelector('.m-sheet-cancel')?.click()`);
await sleep(400);
await shot("07-grid-selected");
await evaluate(`document.querySelector('.m-selectbar-head button')?.click()`);
await sleep(300);

/* 其余 Tab */
await evaluate(`[...document.querySelectorAll('.m-tab')][1].click()`);
await sleep(500);
await shot("08-star");
await evaluate(`[...document.querySelectorAll('.m-tab')][3].click()`);
await sleep(400);
await shot("09-me");
await evaluate(`[...document.querySelectorAll('.m-tab')][0].click()`);
await sleep(500);

/* 搜索 */
await evaluate(`document.querySelectorAll('.m-head .m-icon')[2].click()`);
await sleep(400);
await shot("10-search");

const metrics = await evaluate(
  `JSON.stringify({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, tab: document.querySelector('.app')?.dataset.tab })`,
);
console.log("metrics", metrics);

ws.close();
console.log("done");
