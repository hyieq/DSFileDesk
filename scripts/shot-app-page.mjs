/* 验证 Android 壳相关的前端集成：模拟 FileDeskBridge 后截图「我的」页 + 返回键接管（仅本地用） */
import fs from "node:fs";

const PORT = Number(process.env.CDP_PORT || 9340);
const BASE = process.env.APP_URL || "http://127.0.0.1:1450";
const OUT = process.env.OUT_DIR || "D:/tmp/shots";
const W = 390;
const H = 844;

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
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + " " + expression);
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

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", {
  width: W,
  height: H,
  deviceScaleFactor: 2,
  mobile: true,
});
await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await send("Emulation.setEmulatedMedia", {
  features: [{ name: "prefers-color-scheme", value: "light" }],
});

/* 模拟原生桥：必须在文档创建前注入，页面首帧才认得出这是 App 环境 */
await send("Page.addScriptToEvaluateOnNewDocument", {
  source: `
    window.__native = { checks: 0, settings: 0, downloads: [] };
    window.FileDeskBridge = {
      download: function (paths, name) { window.__native.downloads.push([paths, name]); },
      checkUpdate: function () { window.__native.checks += 1; },
      openSettings: function () { window.__native.settings += 1; },
      getVersion: function () { return "1.0.0"; },
      getServerUrl: function () { return "https://lanqiao.hyieq.org:8092/"; },
    };
  `,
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

/* 切到「我的」 */
await evaluate(`document.querySelectorAll('.m-tab')[3].click()`);
await sleep(500);
await shot("app-me");

const rows = await evaluate(`(() => {
  const groups = [...document.querySelectorAll('.app.mobile .m-group')].map(el => el.textContent);
  const rows = [...document.querySelectorAll('.app.mobile .m-row-text b')].map(el => el.textContent);
  return { groups, rows, overflow: document.documentElement.scrollWidth - window.innerWidth };
})()`);
console.log("我的页结构", JSON.stringify(rows));

/* 点「检查更新」应调用原生桥，而不是走 fetch */
await evaluate(`(() => {
  const btn = [...document.querySelectorAll('.app.mobile .m-row')]
    .find(b => b.textContent.includes('检查更新'));
  btn?.click();
})()`);
await sleep(300);
const nativeCalls = await evaluate(`JSON.stringify(window.__native)`);
console.log("原生桥调用", nativeCalls);

/* 返回键接管：先长按出动作面板，再调 __fdBack */
await evaluate(`document.querySelectorAll('.m-tab')[0].click()`);
await sleep(400);
await evaluate(`(() => {
  const el = document.querySelector('.file-entry, .file-row, [data-path]');
  if (!el) return;
  const r = el.getBoundingClientRect();
  el.dispatchEvent(new PointerEvent('pointerdown', {
    bubbles: true, pointerType: 'touch', button: 0,
    clientX: r.left + 30, clientY: r.top + 20,
  }));
  window.__press = el;
})()`);
await sleep(650);
await evaluate(
  `window.__press?.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' })); window.__press = null;`,
);
await sleep(500);
const sheetOpen = await evaluate(`!!document.querySelector('.m-sheet')`);
await shot("app-sheet");
const backResult = await evaluate(`(() => {
  const handled = window.__fdBack ? window.__fdBack() : null;
  return new Promise(r => setTimeout(() => r({ handled, sheetAfter: !!document.querySelector('.m-sheet') }), 350));
})()`);
console.log("返回键接管", JSON.stringify({ sheetOpen, ...backResult }));
await shot("app-after-back");

console.log("done");
ws.close();
