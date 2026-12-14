/* 媒体查看器加载回归：默认 2K 预览、缓存命中、连续横滑往返、主动原图切换。 */
const CDP = Number(process.env.CDP_PORT || 9340);
const BASE = process.env.APP_URL || "http://127.0.0.1:1462";
const target = await (
  await fetch(`http://127.0.0.1:${CDP}/json/new?about:blank`, { method: "PUT" })
).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
let seq = 0;
const waiting = new Map();
const requests = new Map();
const requestOrder = new Map();
let requestSerial = 0;
const mediaResponses = [];
const isPreview = (url) => {
  const target = new URL(url, BASE);
  return (
    ["/api/album/photo", "/api/fs/thumb"].includes(target.pathname) &&
    target.searchParams.get("w") === "2048"
  );
};
const isOriginal = (url) => new URL(url, BASE).pathname === "/api/fs/raw";
ws.addEventListener("message", (raw) => {
  const msg = JSON.parse(raw.data);
  if (msg.method === "Network.requestWillBeSent") {
    const url = msg.params.request.url;
    requests.set(msg.params.requestId, url);
    requestOrder.set(msg.params.requestId, ++requestSerial);
    if (isOriginal(url))
      console.log(
        "原图请求",
        JSON.stringify({
          id: msg.params.requestId,
          url,
          type: msg.params.type,
          initiator: msg.params.initiator,
        }),
      );
  }
  if (msg.method === "Network.responseReceived") {
    const url = requests.get(msg.params.requestId) || msg.params.response.url;
    if (isPreview(url) || isOriginal(url)) {
      mediaResponses.push({
        url: new URL(url, "http://test").pathname + new URL(url, "http://test").search,
        status: msg.params.response.status,
        bytes: Number(msg.params.response.headers["Content-Length"] || 0),
        type: msg.params.response.headers["Content-Type"] || "",
      });
    }
  }
  if (msg.method === "Runtime.exceptionThrown")
    console.error("浏览器异常", JSON.stringify(msg.params));
  if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error")
    console.error("浏览器错误", JSON.stringify(msg.params.entry));
  if (!msg.id || !waiting.has(msg.id)) return;
  const { resolve, reject } = waiting.get(msg.id);
  waiting.delete(msg.id);
  msg.error
    ? reject(new Error(JSON.stringify(msg.error)))
    : resolve(msg.result);
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
await new Promise((resolve) => ws.addEventListener("open", resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ev = async (expression) => {
  const result = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails)
    throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result?.value;
};
const waitFor = async (expression, ms = 12000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await ev(expression)) return true;
    await sleep(100);
  }
  return false;
};
const touch = (type, points = []) =>
  send("Input.dispatchTouchEvent", {
    type,
    touchPoints:
      type === "touchEnd"
        ? []
        : points.map(({ x, y }) => ({
            x: Math.round(x),
            y: Math.round(y),
            radiusX: 8,
            radiusY: 8,
            force: 1,
          })),
  });
const tap = async (x, y) => {
  await touch("touchStart", [{ x, y }]);
  await sleep(60);
  await touch("touchEnd");
  await sleep(300);
};
const swipe = async (from, to) => {
  await touch("touchStart", [{ x: from, y: 430 }]);
  for (let i = 1; i <= 8; i++) {
    await touch("touchMove", [{ x: from + ((to - from) * i) / 8, y: 430 }]);
    await sleep(22);
  }
  await touch("touchEnd");
};
const viewer = () =>
  ev(`(() => {
    const img=document.querySelector('.mv-slot:nth-child(2) .mv-image');
    return {
      src:img?.getAttribute('src') || '',
      complete:!!img?.complete,
      width:img?.naturalWidth || 0,
      spinner:!!document.querySelector('.mv-spinner'),
      error:document.querySelector('.mv-empty')?.textContent || '',
      viewerOpen:!!document.querySelector('.mv'),
      pageText:document.body.innerText.slice(0,160),
    };
  })()`);
let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};

try {
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Log.enable");
  await send("Network.enable");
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
  await send("Network.setCacheDisabled", { cacheDisabled: false });
  await send("Page.navigate", { url: `${BASE}/` });
  await sleep(600);
  await ev(
    `(async()=>{const me=await(await fetch('/api/auth/me')).json();const body=JSON.stringify({username:'admin',password:'admin12345'});await fetch(me?.result?.needsSetup?'/api/auth/setup':'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body});return 1})()`,
  );
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!document.querySelector('.app.mobile')`);
  const tab = await ev(
    `(()=>{const b=[...document.querySelectorAll('.m-tab')].find(e=>e.textContent.includes('相册'));if(!b)return null;const r=b.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`,
  );
  if (!tab)
    throw new Error(
      `没有相册 Tab ${JSON.stringify(await ev(`({url:location.href,title:document.title,text:document.body.innerText.slice(0,500),width:innerWidth})`))}`,
    );
  await tap(tab.x, tab.y);
  if (
    !(await waitFor(
      `document.querySelectorAll('.album-tile').length>=3`,
      15000,
    ))
  )
    throw new Error("相册里没有足够的图片");
  const tile = await ev(
    `(()=>{const all=[...document.querySelectorAll('.album-tile')].filter(e=>/\\.jpe?g$/i.test(e.getAttribute('aria-label')||''));const preferred=all.find(e=>e.getAttribute('aria-label')==='quality-large.jpg');const e=preferred||all[1];if(!e)return null;const r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`,
  );
  if (!tile) throw new Error("没有可用于翻页的 JPEG");
  await tap(tile.x, tile.y);
  await sleep(250);
  console.log("打开查看器", JSON.stringify({ tile, state: await viewer() }));
  const opened = await waitFor(
    `(()=>{const i=document.querySelector('.mv-slot:nth-child(2) .mv-image');return i?.complete&&i.naturalWidth>0&&!document.querySelector('.mv-spinner')})()`,
    15000,
  );
  check("首次打开图片完成后转圈消失", opened, JSON.stringify(await viewer()));
  const initial = await viewer();
  const previewResponse = mediaResponses.find((one) => one.url === initial.src);
  const previewImage = await ev(`(async()=>{
    const response=await fetch(${JSON.stringify(initial.src)});
    const blob=await response.blob();
    const bmp=await createImageBitmap(blob);
    return {width:bmp.width,height:bmp.height,bytes:blob.size,type:blob.type};
  })()`);
  check(
    "首次打开使用预览 URL，且响应尺寸确实不超过 2K",
    isPreview(initial.src) && previewImage.width <= 2048 && previewImage.height <= 2048,
    JSON.stringify({ src: initial.src, previewResponse, previewImage }),
  );
  check(
  "首次打开未请求原图",
  !mediaResponses.some((one) => isOriginal(one.url)),
);

/* 横竖屏切换：竖屏完整 → 横屏铺满（裁边）→ 再点回竖屏。
   这时当前图正是 6000×4000 的 quality-large.jpg，铺满才有意义。
   工具栏此刻还是隐藏的，先把 UI 点出来。 */
const orientState = () =>
  ev(`(() => {
    const b=[...document.querySelectorAll('.mv-tool')].find(e=>/横屏|竖屏/.test(e.textContent));
    const img=document.querySelector('.mv-slot:nth-child(2) .mv-image');
    const stage=document.querySelector('.mv-stage');
    const root=document.querySelector('.mv');
    if(!b||!img||!stage||!root) return null;
    const r=b.getBoundingClientRect();
    const ib=img.getBoundingClientRect();
    const sb=stage.getBoundingClientRect();
    return {
      label:b.textContent.trim(),
      chrome:root.dataset.chrome,
      natural:img.naturalWidth+'x'+img.naturalHeight,
      x:r.left+r.width/2, y:r.top+r.height/2,
      shownW:Math.round(ib.width), shownH:Math.round(ib.height),
      stageW:Math.round(sb.width), stageH:Math.round(sb.height),
    };
  })()`);
await tap(195, 430);
await sleep(360);
let orient = await orientState();
check(
  "竖屏时照片完整显示不铺满",
  !!orient &&
    orient.label === "横屏" &&
    orient.chrome === "on" &&
    orient.shownH < orient.stageH * 0.9,
  JSON.stringify(orient),
);
if (orient) {
  await tap(orient.x, orient.y);
  await sleep(420);
  const filled = await orientState();
  check(
    "切到横屏后照片铺满屏幕（有裁边）",
    !!filled &&
      filled.label === "竖屏" &&
      filled.shownW >= filled.stageW * 0.99 &&
      filled.shownH >= filled.stageH * 0.99,
    JSON.stringify(filled),
  );
  if (filled) {
    await tap(filled.x, filled.y);
    await sleep(420);
    const back = await orientState();
    check(
      "再点一次回到竖屏完整显示",
      !!back && back.label === "横屏" && back.shownH < back.stageH * 0.9,
      JSON.stringify(back),
    );
    /* 还原成沉浸态：后面的用例按"UI 隐藏"的前提写 */
    if (back?.chrome === "on") {
      await tap(195, 430);
      await sleep(320);
    }
  }
}
  const hiddenChrome = await ev(`(()=>{
    const viewer=document.querySelector('.mv');
    const foot=document.querySelector('.mv-foot');
    const original=[...document.querySelectorAll('.mv-tool')].find(e=>e.textContent.includes('查看原图'));
    if(!viewer||!foot||!original)return null;
    const r=original.getBoundingClientRect();
    return {chrome:viewer.dataset.chrome,visibility:getComputedStyle(foot).visibility,pointerEvents:getComputedStyle(foot).pointerEvents,hit:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.className || ''};
  })()`);
  check(
    "隐藏工具栏不会挡住画面或误触查看原图",
    hiddenChrome?.chrome === "off" &&
      hiddenChrome.visibility === "hidden" &&
      hiddenChrome.pointerEvents === "none" &&
      !String(hiddenChrome.hit).includes("mv-tool"),
    JSON.stringify(hiddenChrome),
  );

  const seen = [];
  let allLoaded = true;
  for (let i = 0; i < 8; i++) {
    const previous = await viewer();
    const from = i % 2 === 0 ? 320 : 70;
    const to = i % 2 === 0 ? 70 : 320;
    await swipe(from, to);
    await sleep(460);
    const loaded = await waitFor(
      `(()=>{const i=document.querySelector('.mv-slot:nth-child(2) .mv-image');return i?.complete&&i.naturalWidth>0&&!document.querySelector('.mv-spinner')})()`,
      6000,
    );
    const current = await viewer();
    const changed = current.src !== previous.src;
    seen.push(current.src);
    if (!loaded || !changed) allLoaded = false;
    console.log(
      `切图 ${i + 1}: ${changed ? "已切换" : "未切换"} / ${current.width}px / spinner=${current.spinner}`,
    );
  }
  check("连续 8 次横滑均切图且转圈消失", allLoaded);
  check(
    "往返切换确实复用了已缓存图片",
    new Set(seen).size <= 3 && seen.length === 8,
    `${new Set(seen).size} 个图片地址`,
  );
  check(
    "首次打开和连续横滑都没有请求原图",
    !mediaResponses.some((one) => isOriginal(one.url)),
    JSON.stringify(mediaResponses.filter((one) => isOriginal(one.url))),
  );
  check(
    "首次打开和连续横滑的当前图全是 2K 预览",
    [initial, ...seen.map((src) => ({ src }))].every((one) =>
      isPreview(one.src),
    ),
  );
  await tap(195, 430);
  await sleep(350);
  const original = await ev(
    `(()=>{const b=[...document.querySelectorAll('.mv-tool')].find(e=>e.textContent.includes('查看原图'));if(!b)return null;const r=b.getBoundingClientRect();b.click();return{x:r.x,y:r.y}})()`,
  );
  const originalDone = await waitFor(
    `(()=>{const i=document.querySelector('.mv-slot:nth-child(2) .mv-image');return i?.getAttribute('src')?.includes('/api/fs/raw')&&i.complete&&i.naturalWidth>0&&!document.querySelector('.mv-spinner')})()`,
    12000,
  );
  check(
    "查看原图完成后转圈也消失",
    !!original && originalDone,
    JSON.stringify(await viewer()),
  );
  const originalPath = new URL((await viewer()).src, BASE).searchParams.get("path");
  const swipeRequestStart = requestSerial;
  await swipe(320, 70);
  await sleep(460);
  await waitFor(
    `(()=>{const i=document.querySelector('.mv-slot:nth-child(2) .mv-image');return i?.complete&&i.naturalWidth>0&&!document.querySelector('.mv-spinner')})()`,
  );
  await sleep(250);
  const afterOriginalSwipe = await viewer();
  const rawAfterOriginal = [...requests.entries()]
    .filter(([id]) => requestOrder.get(id) > swipeRequestStart)
    .map(([, url]) => url)
    .filter((url) => isOriginal(url) && new URL(url, BASE).searchParams.get("path") !== originalPath);
  check(
    "主动原图后的整个横滑阶段都不会请求其他照片原图",
    rawAfterOriginal.length === 0,
    JSON.stringify(rawAfterOriginal),
  );
  check(
    "主动看过原图后，横滑下一张恢复 2K 预览",
    isPreview(afterOriginalSwipe.src),
    JSON.stringify(afterOriginalSwipe),
  );

  /* 文件管理器入口同样只加载预览；先进入 RAW 所在目录，再模拟缩略图解码失败。 */
  await ev(`document.querySelector('.mv-head button')?.click()`);
  await ev(`(()=>{const b=[...document.querySelectorAll('.m-tab')].find(e=>e.textContent.includes('文件'));b?.click();return 1})()`);
  await waitFor(`[...document.querySelectorAll('.file-entry')].some(e=>e.getAttribute('data-file-path')?.endsWith('/Photos'))`);
  const folder = await ev(`(()=>{const e=[...document.querySelectorAll('.file-entry')].find(e=>e.getAttribute('data-file-path')?.endsWith('/Photos'));if(!e)return null;const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  if (!folder) throw new Error("文件管理器没有 Photos 目录");
  await tap(folder.x, folder.y);
  await waitFor(`[...document.querySelectorAll('.file-entry')].some(e=>e.getAttribute('data-file-path')?.endsWith('/quality-large.jpg'))`);
  const fileTile = await ev(`(()=>{const e=[...document.querySelectorAll('.file-entry')].find(e=>e.getAttribute('data-file-path')?.endsWith('/quality-large.jpg'));if(!e)return null;const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  if (!fileTile) throw new Error("文件管理器没有大图测试文件");
  const fileRequestStart = requestSerial;
  const rawFolder = await ev(`(()=>{const e=[...document.querySelectorAll('.file-entry')].find(e=>e.getAttribute('data-file-path')?.endsWith('/Photos/raw'));if(!e)return null;const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  if (!rawFolder) throw new Error("文件管理器没有 RAW 测试目录");
  await tap(rawFolder.x, rawFolder.y);
  const rawTileReady = await waitFor(
    `[...document.querySelectorAll('.file-entry')].some(e=>e.getAttribute('data-file-path')?.endsWith('/raw/test.arw')&&e.querySelector('.media-thumbnail'))`,
  );
  if (!rawTileReady) throw new Error("RAW 测试磁贴没有挂载");
  const thumbRequestStart = requestSerial;
  const rawEntry = await ev(`(()=>{const e=[...document.querySelectorAll('.file-entry')].find(e=>e.getAttribute('data-file-path')?.endsWith('/raw/test.arw'));if(!e)return null;e.innerHTML='<span class="media-thumbnail large"></span>';return true})()`);
  if (!rawEntry) throw new Error("无法准备 RAW 测试磁贴");
  await ev(`(()=>{
    window.__thumbRequests=[];
    const OriginalImage=window.Image;
    const invalid=URL.createObjectURL(new Blob(['not an image'],{type:'image/webp'}));
    window.Image=class extends OriginalImage{
      set src(value){
        window.__thumbRequests.push(String(value));
        super.src=String(value).startsWith('/api/fs/thumb?')&&String(value).includes('test.arw')?invalid:value;
      }
    };
    return 1;
  })()`);
  await ev(`document.querySelector('[aria-label="返回上级"]')?.click()`);
  await waitFor(`!!document.querySelector('[data-file-path$="/Photos/raw"]')`);
  await tap(rawFolder.x, rawFolder.y);
  await waitFor(`!!document.querySelector('[data-file-path$="/raw/test.arw"] .media-thumbnail')`);
  const failedThumbReady = await waitFor(
    `document.querySelector('[data-file-path$="/raw/test.arw"] .media-thumbnail')?.title.includes('无法生成预览')`,
    8000,
  );
  const imageThumbRequests = await ev(`window.__thumbRequests`);
  const imageRawRequests = [...requests.entries()]
    .filter(([id]) => requestOrder.get(id) > thumbRequestStart)
    .map(([, url]) => url)
    .filter((url) => isOriginal(url) && url.includes("test.arw"));
  check(
    "文件管理器图片缩略图失败只显示占位，不自动下载原图",
    failedThumbReady && imageRawRequests.length === 0 && imageThumbRequests.every((url) => !isOriginal(url)),
    JSON.stringify({ imageThumbRequests, imageRawRequests, title: await ev(`document.querySelector('[data-file-path$="/raw/test.arw"] .media-thumbnail')?.title`) }),
  );
  await ev(`document.querySelector('[aria-label="返回上级"]')?.click()`);
  await waitFor(`!!document.querySelector('[data-file-path$="/quality-large.jpg"]')`);
  await tap(fileTile.x, fileTile.y);
  await waitFor(
    `(()=>{const i=document.querySelector('.mv-slot:nth-child(2) .mv-image');return i?.complete&&i.naturalWidth>0&&!document.querySelector('.mv-spinner')})()`,
    15000,
  );
  const fileOpened = await viewer();
  const fileRaw = [...requests.entries()]
    .filter(([id]) => requestOrder.get(id) > fileRequestStart)
    .filter(([, url]) => isOriginal(url) && /\.(jpe?g|png|webp|gif)(\?|&|$)/i.test(url));
  check(
    "文件管理器首次打开也使用预览而非原图",
    fileOpened.src.startsWith("/api/fs/thumb?") &&
      new URL(fileOpened.src, BASE).searchParams.get("w") === "2048" &&
      fileOpened.width === 2048 &&
      fileRaw.length === 0,
    JSON.stringify({ state: fileOpened, raw: fileRaw }),
  );
} finally {
  ws.close();
  await fetch(`http://127.0.0.1:${CDP}/json/close/${target.id}`);
}
console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
