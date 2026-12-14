/* 相册快速时间轴回归：慢网跨月、最新目标落地、可见缩略图、反向补页、气泡避手。 */
import fs from "node:fs";

const CDP = Number(process.env.CDP_PORT || 9340);
const BASE = process.env.APP_URL || "http://127.0.0.1:1462";
const OLD_MONTH = process.env.ALBUM_OLD_MONTH || "2023-09";
const OLDER_MONTH = process.env.ALBUM_OLDER_MONTH || "2023-05";
const RECENT_MONTH = process.env.ALBUM_RECENT_MONTH || "2024-07";
const TARGET_YEAR = process.env.ALBUM_TARGET_YEAR || "2024";
const monthLabel = (month) =>
  `${Number(month.slice(0, 4))}年${Number(month.slice(5, 7))}月`;
const OUT = "D:/tmp/shots";
fs.mkdirSync(OUT, { recursive: true });
const target = await (
  await fetch(`http://127.0.0.1:${CDP}/json/new?about:blank`, { method: "PUT" })
).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
let seq = 0;
const waiting = new Map();
ws.addEventListener("message", (raw) => {
  const msg = JSON.parse(raw.data);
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
    await sleep(120);
  }
  return false;
};
let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};
const point = (x, y) => ({
  x: Math.round(x),
  y: Math.round(y),
  radiusX: 14,
  radiusY: 14,
  force: 1,
});
const touch = async (type, points = []) =>
  send("Input.dispatchTouchEvent", {
    type,
    touchPoints: type === "touchEnd" ? [] : points.map((p) => point(p.x, p.y)),
  });
const tap = async (x, y) => {
  await touch("touchStart", [{ x, y }]);
  await sleep(60);
  await touch("touchEnd");
  await sleep(300);
};
const drag = async (x, y, targets, hold = false) => {
  await touch("touchStart", [{ x, y }]);
  for (const next of targets) {
    await touch("touchMove", [next]);
    await sleep(30);
  }
  if (!hold) {
    await touch("touchEnd");
    await sleep(250);
  }
};
const state = () =>
  ev(`(() => {
  const s=document.querySelector('.album-scroll');
  const r=s?.getBoundingClientRect();
  const visible=[...document.querySelectorAll('.album-tile')].filter(e => {
    const b=e.getBoundingClientRect(); return r && b.bottom>r.top && b.top<r.bottom;
  });
  const images=visible.map(e=>e.querySelector('img')).filter(Boolean);
  return {
    first:document.querySelector('section[data-date]')?.dataset.date || '',
    last:[...document.querySelectorAll('section[data-date]')].at(-1)?.dataset.date || '',
    tiles:document.querySelectorAll('.album-tile').length,
    visible:visible.length,
    loaded:images.filter(i=>i.complete&&i.naturalWidth>0).length,
    missing:visible.filter(e=>!e.querySelector('img')&&!e.querySelector('.album-fallback')).length,
    scrollTop:Math.round(s?.scrollTop||0),
    busy:!!document.querySelector('.album-more .spin'),
    bubble:document.querySelector('.album-scrub-bubble')?.textContent || '',
  }; })()`);

try {
  await send("Page.enable");
  await send("Runtime.enable");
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
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
    const original=window.fetch.bind(window);
    window.__timelineRequests=[];
    window.fetch=(input,init={})=>{
      const url=String(typeof input==='string'?input:input.url);
      if(url.includes('/api/album/timeline')) {
        window.__timelineRequests.push({url,aborted:false,at:Date.now()});
        const record=window.__timelineRequests.at(-1);
        init.signal?.addEventListener('abort',()=>{record.aborted=true},{once:true});
        return new Promise((resolve,reject)=>{
          setTimeout(()=>{
            if(init.signal?.aborted) return reject(new DOMException('Aborted','AbortError'));
            original(input,init).then(resolve,reject);
          },180);
        });
      }
      return original(input,init);
    };
  `,
  });
  await send("Page.navigate", { url: `${BASE}/` });
  await sleep(700);
  await ev(
    `(async()=>{const me=await(await fetch('/api/auth/me')).json();const body=JSON.stringify({username:'admin',password:'admin12345'});await fetch(me?.result?.needsSetup?'/api/auth/setup':'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body});localStorage.setItem('fd.album.cols','3');return 1})()`,
  );
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!document.querySelector('.app.mobile')`);
  const tab = await ev(
    `(()=>{const b=[...document.querySelectorAll('.m-tab')].find(e=>e.textContent.includes('相册'));if(!b)return null;const r=b.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`,
  );
  if (!tab) throw new Error("没有相册 Tab");
  await tap(tab.x, tab.y);
  if (
    !(await waitFor(
      `document.querySelectorAll('.album-tile').length>=100`,
      15000,
    ))
  ) {
    const debug = await ev(
      `JSON.stringify({text:document.body.innerText.slice(0,1000),url:location.href,requests:window.__timelineRequests})`,
    );
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(
      `${OUT}/album-scrub-debug.png`,
      Buffer.from(data, "base64"),
    );
    throw new Error(`相册没有测试照片 ${debug}`);
  }
  const geometry = await ev(`(async()=>{
    const months=await(await fetch('/api/album/months')).json();
    const list=months.result;
    const total=list.reduce((n,m)=>n+m.count,0);
    let start=0;
    const ratio=(month)=>{const i=list.findIndex(m=>m.month===month);if(i<0)return 0;return list.slice(0,i).reduce((n,m)=>n+m.count,0)/total};
    const r=document.querySelector('.album-scrub').getBoundingClientRect();
    const center=(month)=>{const i=list.findIndex(m=>m.month===month);if(i<0)return 0;return (list.slice(0,i).reduce((n,m)=>n+m.count,0)+list[i].count/2)/total};
    const old=center(${JSON.stringify(OLD_MONTH)}),older=center(${JSON.stringify(OLDER_MONTH)}),recent=center(${JSON.stringify(RECENT_MONTH)});
    return {x:r.right-8,top:r.top,height:r.height,old,older,recent,style:{opacity:getComputedStyle(document.querySelector('.album-scrub')).opacity,touchAction:getComputedStyle(document.querySelector('.album-scrub')).touchAction}};
  })()`);
  const y = (ratio) => geometry.top + geometry.height * ratio;
  const initialRequests = await ev(`window.__timelineRequests.length`);
  console.log("滑块几何", JSON.stringify(geometry));

  /* 慢网下连续改变目标，松手时必须是最后目标月，不是较早的响应。 */
  await drag(
    geometry.x,
    geometry.top + 24,
    [
      { x: geometry.x, y: y(geometry.older) },
      { x: geometry.x - 100, y: y(geometry.recent) },
      { x: geometry.x, y: y(geometry.old) },
    ],
    true,
  );
  console.log(
    "拖动中事件",
    await ev(
      `JSON.stringify({point:[${geometry.x},${y(geometry.old)}],hit:document.elementFromPoint(${geometry.x},${y(geometry.old)})?.className,scrub:document.querySelector('.album-scrub')?.outerHTML})`,
    ),
  );
  await sleep(240);
  const bubble = await ev(
    `(()=>{const e=document.querySelector('.album-scrub-bubble');if(!e)return null;const r=e.getBoundingClientRect();return{text:e.textContent,left:r.left,right:r.right,top:r.top,bottom:r.bottom,viewport:innerWidth}})()`,
  );
  check(
    "日期气泡在屏幕中部偏左",
    !!bubble && bubble.right < bubble.viewport * 0.63,
    bubble ? `right=${Math.round(bubble.right)}` : "没有气泡",
  );
  check(
    "日期气泡避开右侧手指",
    !!bubble && bubble.right < geometry.x - 28,
    bubble?.text || "",
  );
  check(
    "手指出轨后日期仍跟随",
    bubble?.text.includes(monthLabel(OLD_MONTH)),
    bubble?.text || "",
  );
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(
    `${OUT}/album-scrub-centered.png`,
    Buffer.from(data, "base64"),
  );
  await touch("touchEnd");
  const landed = await waitFor(
    `(()=>{const s=document.querySelector('.album-scroll');return !document.querySelector('.album-more .spin')&&document.querySelector('section[data-date]')?.dataset.date?.startsWith(${JSON.stringify(OLD_MONTH)})&&s.scrollTop<=3})()`,
  );
  const after = await state();
  check("快速跨月后落在最后目标", landed, JSON.stringify(after));
  const requests = await ev(`window.__timelineRequests`);
  check(
    "慢网旧目标已中止",
    requests.length > initialRequests + 1 && requests.some((r) => r.aborted),
    `${requests.length} 次，${requests.filter((r) => r.aborted).length} 次中止`,
  );
  await waitFor(
    `(()=>{const s=document.querySelector('.album-scroll').getBoundingClientRect();return [...document.querySelectorAll('.album-tile')].filter(e=>{const r=e.getBoundingClientRect();return r.bottom>s.top&&r.top<s.bottom}).every(e=>{const i=e.querySelector('img');return i?.complete&&i.naturalWidth>0})})()`,
    20000,
  );
  const loaded = await state();
  check(
    "跳转后当前屏缩略图全部加载",
    loaded.visible > 5 &&
      loaded.loaded === loaded.visible &&
      loaded.missing === 0,
    `${loaded.loaded}/${loaded.visible}，空白 ${loaded.missing}`,
  );
  const settledShot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(
    `${OUT}/album-scrub-loaded.png`,
    Buffer.from(settledShot.data, "base64"),
  );
  check(
    "跳转后仍能触屏向下浏览",
    loaded.tiles >= 100 && loaded.last < loaded.first,
    `范围 ${loaded.first} → ${loaded.last}`,
  );

  /* 从旧月顶部向更新方向拉，每次必须保持同一锚点，且能一路回到较新年份。 */
  let reachedTarget = false;
  let stableAnchor = true;
  let firstNewer = "";
  for (let i = 0; i < 12; i++) {
    await ev(
      `(()=>{const s=document.querySelector('.album-scroll');s.scrollTop=0;s.scrollTo({top:0,behavior:'instant'});return s.scrollTop})()`,
    );
    await sleep(120);
    const before = await ev(
      `(()=>{const n=document.querySelector('.album-scroll');if(!n)return null;const s=n.getBoundingClientRect();const e=[...document.querySelectorAll('.album-tile')].find(e=>e.getBoundingClientRect().bottom>s.top+4);return e?{path:e.dataset.path,top:e.getBoundingClientRect().top,date:e.closest('section').dataset.date}:null})()`,
    );
    if (!before) throw new Error("反向补页前相册 DOM 尚未就绪");
    const previousTiles = await ev(
      `document.querySelectorAll('.album-tile').length`,
    );
    await touch("touchStart", [{ x: 195, y: 170 }]);
    await touch("touchMove", [{ x: 195, y: 220 }]);
    await waitFor(
      `document.querySelectorAll('.album-tile').length>${previousTiles} && !document.querySelector('.album-more .spin')`,
      10000,
    );
    /* 手指停住时检查锚点，不能把之后继续下拉的跟手位移误算成页面跳动 */
    await sleep(200);
    const current = await state();
    if (i === 0) {
      firstNewer = current.first;
      check(
        "旧月向上拉会加载较新照片",
        current.tiles > 300 && current.first > OLD_MONTH,
        JSON.stringify(current),
      );
    }
    const anchor = await ev(
      `((path)=>{const e=document.querySelector('[data-path="'+CSS.escape(path)+'"]');return e?e.getBoundingClientRect().top:null})(${JSON.stringify(before?.path || "")})`,
    );
    if (typeof anchor !== "number" || Math.abs(anchor - before.top) > 12) {
      stableAnchor = false;
      console.log("锚点偏移", JSON.stringify({ before, anchor, current }));
    }
    await touch("touchEnd");
    await sleep(150);
    if (current.first.startsWith(TARGET_YEAR)) {
      reachedTarget = true;
      break;
    }
  }
  check(
    `反向补页可以一路回到 ${TARGET_YEAR}`,
    reachedTarget,
    `首次补到 ${firstNewer}`,
  );
  check("反向补页视口锚点不跳", stableAnchor);
  const upward = await ev(
    `window.__timelineRequests.filter(r=>new URL(r.url,location.href).searchParams.has('after'))`,
  );
  check(
    "反向浏览确实请求 after 游标",
    upward.length > 0,
    `${upward.length} 次向上请求`,
  );
  check(
    "松手后日期气泡消失",
    !(await ev(`!!document.querySelector('.album-scrub-bubble')`)),
  );
  const all = await state();
  check(
    "没有重复分组或空列表",
    all.tiles > 0 && all.first && all.last && all.first >= all.last,
    `${all.first} → ${all.last}`,
  );
} finally {
  ws.close();
  await fetch(`http://127.0.0.1:${CDP}/json/close/${target.id}`);
}
console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
