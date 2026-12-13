/* 返回键回归：相册前台时 查看器→多选→离开相册→根目录退出 逐级生效（仅本地用） */
const PORT=9340, BASE=process.env.APP_URL||"http://127.0.0.1:1461";
const list=await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page=list.find(t=>t.type==="page");
const ws=new WebSocket(page.webSocketDebuggerUrl);
let seq=0;const waiting=new Map();
ws.addEventListener("message",(raw)=>{const m=JSON.parse(raw.data);if(m.id&&waiting.has(m.id)){const{resolve,reject}=waiting.get(m.id);waiting.delete(m.id);m.error?reject(new Error(JSON.stringify(m.error))):resolve(m.result);}});
const send=(method,params={})=>new Promise((res,rej)=>{const id=++seq;waiting.set(id,{resolve:res,reject:rej});ws.send(JSON.stringify({id,method,params}));});
await new Promise(r=>ws.addEventListener("open",r));
const s=(ms)=>new Promise(r=>setTimeout(r,ms));
const ev=async(e)=>{const r=await send("Runtime.evaluate",{expression:e,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.text);return r.result?.value;};
const tap=async(x,y)=>{await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y,radiusX:8,radiusY:8,force:1}]});await s(80);await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});await s(400);};
const hold=async(x,y,ms)=>{await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y,radiusX:8,radiusY:8,force:1}]});await s(ms);await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});await s(500);};
await send("Page.enable");await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
await send("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:5});
await send("Page.navigate",{url:BASE+"/"});await s(1500);
await ev(`(async()=>{await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'admin',password:'admin12345'})});return 1})()`);
await send("Page.reload",{ignoreCache:true});await s(2200);
const tabBox=(n)=>ev(`(()=>{const b=[...document.querySelectorAll('.m-tab')].find(e=>e.textContent.includes('${n}'));const r=b.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
let t=await tabBox("相册");await tap(t.x,t.y);await s(2000);
let failed=0;const ck=(n,ok,d="")=>{console.log(`${ok?"✓":"✗"} ${n}${d?" — "+d:""}`);if(!ok)failed++;};
/* 打开查看器 → 返回应关查看器 */
const tile=await ev(`(()=>{const e=document.querySelector('.album-tile');const r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
await tap(tile.x,tile.y);await s(1500);
ck("查看器已打开",await ev(`!!document.querySelector(".mv")`));
let r=await ev(`window.__fdBack()`);await s(600);
ck("返回关闭查看器",r==="1"&&!(await ev(`!!document.querySelector(".mv")`)),String(r));
/* 长按进多选 → 返回应退多选 */
await hold(tile.x,tile.y,600);
ck("多选已开启",await ev(`!!document.querySelector('.album-bar')`));
r=await ev(`window.__fdBack()`);await s(600);
ck("返回退出多选",r==="1"&&!(await ev(`!!document.querySelector('.album-bar')`)),String(r));
/* 再返回 → 应退出相册回到文件页 */
r=await ev(`window.__fdBack()`);await s(700);
const tab=await ev(`document.querySelector('.app').dataset.tab`);
ck("再返回离开相册",r==="1"&&tab==="files",`${r} tab=${tab}`);
/* 在文件根目录再返回 → exit */
r=await ev(`window.__fdBack()`);await s(500);
ck("根目录返回 exit",r==="exit",String(r));
console.log(failed?`\n${failed} 项失败`:"\n全部通过");
process.exit(failed?1:0);
