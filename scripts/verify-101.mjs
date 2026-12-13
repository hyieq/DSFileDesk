/* 1.0.1 验收：列表能滑 / 最后一行不被 Tab 压住 / 返回键逐级上溯到根（仅本地用） */
import fs from "node:fs";

const PORT = Number(process.env.CDP_PORT || 9340);
const BASE = process.env.APP_URL || "http://127.0.0.1:1450";
const OUT = "D:/tmp/shots";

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
    await sleep(120);
  }
  return false;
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
await send("Page.addScriptToEvaluateOnNewDocument", {
  source: `window.FileDeskBridge = {
    download: function(){}, checkUpdate: function(){}, openSettings: function(){},
    getVersion: function(){ return "1.0.1"; },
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
await waitFor(`!!document.querySelector('.app.mobile')`);

/* 1) 进 Workshop（67 项） */
await evaluate(`(() => {
  const item = [...document.querySelectorAll('.app.mobile .file-entry')].find(el => el.textContent.includes('Workshop'));
  item?.click();
})()`);
await sleep(1000);
await waitFor(`document.querySelectorAll('.app.mobile .file-entry').length > 20`);

const atWorkshop = await evaluate(`(() => {
  const up = document.querySelector('.app.mobile [title^="上一级"]');
  return {
    rows: document.querySelectorAll('.app.mobile .file-entry').length,
    upDisabled: up ? up.disabled : "no-up-button",
    mobile: !!document.querySelector('.app.mobile'),
    overflow: document.documentElement.scrollWidth - window.innerWidth,
  };
})()`);
console.log("进入 Workshop", JSON.stringify(atWorkshop));

/* 2) 真实触摸滑动 */
const rect = await evaluate(`(() => {
  const r = document.querySelector('.app.mobile .file-area').getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`);
await send("Input.dispatchTouchEvent", {
  type: "touchStart",
  touchPoints: [{ x: rect.x, y: rect.y + 180 }],
});
for (let i = 1; i <= 12; i++) {
  await send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: rect.x, y: rect.y + 180 - i * 22 }],
  });
  await sleep(16);
}
await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await sleep(600);
const scrolled = await evaluate(`document.querySelector('.app.mobile .file-area').scrollTop`);
console.log("滑动后 scrollTop ->", scrolled, scrolled > 0 ? "✓ 可滑动" : "✗ 滑不动");
await shot("v101-scrolled");

/* 3) 滚到底，看最后一行是否还被 Tab 压住 */
const bottom = await evaluate(`(() => {
  const el = document.querySelector('.app.mobile .file-area');
  el.scrollTop = el.scrollHeight;
  const tabs = document.querySelector('.app.mobile .m-tabs').getBoundingClientRect();
  const last = [...document.querySelectorAll('.app.mobile .file-entry')].pop().getBoundingClientRect();
  return {
    tabTop: Math.round(tabs.top),
    lastBottom: Math.round(last.bottom),
    covered: Math.max(0, Math.round(last.bottom) - Math.round(tabs.top)),
    paddingBottom: getComputedStyle(el).paddingBottom,
  };
})()`);
console.log("底部遮挡", JSON.stringify(bottom), bottom.covered === 0 ? "✓ 已让开" : "✗ 仍被遮挡");
await shot("v101-bottom");

/* 4) 返回键：逐级上溯，到根返回 exit */
await evaluate(`document.querySelector('.app.mobile .file-area').scrollTop = 0`);
const back1 = await evaluate(`(async () => {
  const flag = window.__fdBack();
  await new Promise(r => setTimeout(r, 500));
  const up = document.querySelector('.app.mobile [title^="上一级"]');
  return { flag, upDisabled: up ? up.disabled : null,
    title: document.querySelector('.app.mobile .m-title b')?.textContent };
})()`);
console.log("第一次返回", JSON.stringify(back1));

const back2 = await evaluate(`(async () => {
  const flag = window.__fdBack();
  await new Promise(r => setTimeout(r, 400));
  const up = document.querySelector('.app.mobile [title^="上一级"]');
  return { flag, upDisabled: up ? up.disabled : null,
    title: document.querySelector('.app.mobile .m-title b')?.textContent };
})()`);
console.log("第二次返回", JSON.stringify(back2), back2.flag === "exit" ? "✓ 到根提示退出" : "✗ 未到根");
await shot("v101-root");

ws.close();
