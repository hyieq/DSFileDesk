/* 补充截图：暗色移动端 + 桌面端回归（仅本地开发用） */
import fs from "node:fs";

const PORT = Number(process.env.CDP_PORT || 9340);
const BASE = process.env.APP_URL || "http://127.0.0.1:1450";
const OUT = process.env.OUT_DIR || "D:/tmp/shots";
fs.mkdirSync(OUT, { recursive: true });

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((t) => t.type === "page");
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
  const r = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.exceptionDetails)
    return "EXC " + (r.exceptionDetails.exception?.description || "");
  return r.result?.value;
};
const shot = async (name) => {
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(`${OUT}/${name}.png`, Buffer.from(data, "base64"));
  console.log("shot", name);
};

await send("Page.enable");
await send("Runtime.enable");

/* --- 暗色移动端 --- */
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
  features: [{ name: "prefers-color-scheme", value: "dark" }],
});
await ev(`localStorage.setItem('filedesk-theme','dark')`);
await send("Page.reload", { ignoreCache: true });
await sleep(1800);
await ev(`document.querySelector('[data-file-path="/Workshop"]')?.dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
await sleep(1500);
await shot("11-dark-grid");

await ev(`[...document.querySelectorAll('.m-head .m-icon')].pop().click()`);
await sleep(400);
await ev(`[...document.querySelectorAll('.m-sheet-row button')].find(x=>x.textContent.includes('列表'))?.click()`);
await sleep(200);
await ev(`document.querySelector('.m-sheet-cancel')?.click()`);
await sleep(700);
await shot("12-dark-list");

await ev(`document.querySelectorAll('.m-head .m-icon')[1].click()`);
await sleep(500);
await ev(`(() => {
  const input = document.querySelector('.m-search input');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, '产品');
  input.dispatchEvent(new Event('input', { bubbles: true }));
})()`);
await sleep(900);
await shot("13-dark-search");
await ev(`document.querySelectorAll('.m-head .m-icon')[1].click()`);
await sleep(300);

/* --- 桌面端回归 --- */
await send("Emulation.setDeviceMetricsOverride", {
  width: 1440,
  height: 900,
  deviceScaleFactor: 1,
  mobile: false,
});
await send("Emulation.setEmulatedMedia", {
  features: [{ name: "prefers-color-scheme", value: "light" }],
});
await ev(`localStorage.setItem('filedesk-theme','light')`);
await send("Page.reload", { ignoreCache: true });
await sleep(1800);
await ev(`document.querySelector('[data-file-path="/Workshop"]')?.dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
await sleep(1200);
await shot("14-desktop");
console.log(
  "desktop",
  await ev(
    `JSON.stringify({ mobile: !!document.querySelector('.app.mobile'), sidebar: getComputedStyle(document.querySelector('.sidebar')).display, sw: document.documentElement.scrollWidth })`,
  ),
);

ws.close();
console.log("done");
