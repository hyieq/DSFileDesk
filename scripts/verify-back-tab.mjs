/* 返回键回归：相册在后台时（切到其他 Tab）不能吞掉返回键（仅本地用） */
const PORT=9340, BASE=process.env.APP_URL||"http://127.0.0.1:1461";
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find(t=>t.type==="page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq=0; const waiting=new Map();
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
await send("Page.navigate",{url:BASE+"/"}); await s(1500);
await ev(`(async()=>{await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'admin',password:'admin12345'})});return 1})()`);
await send("Page.reload",{ignoreCache:true}); await s(2200);
const tabBox=(name)=>ev(`(()=>{const b=[...document.querySelectorAll('.m-tab')].find(e=>e.textContent.includes('${name}'));const r=b.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
let t=await tabBox("相册"); await tap(t.x,t.y); await s(2000);
/* 长按进多选 */
const tile=await ev(`(()=>{const e=[...document.querySelectorAll('.album-tile')].find(t=>{const r=t.getBoundingClientRect();return r.top>150&&r.bottom<window.innerHeight-140});const r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
await hold(tile.x,tile.y,600);
console.log("多选态:",await ev(`!!document.querySelector('.album-bar')`));
/* 切到"我的" */
t=await tabBox("我的"); await tap(t.x,t.y); await s(900);
const st=await ev(`(()=>({
  tab:document.querySelector('.app').dataset.tab,
  albumHidden:getComputedStyle(document.querySelector('.album-page')).display==='none',
  selecting:!!document.querySelector('.album-page .album-bar'),
}))()`);
console.log("切Tab后:",JSON.stringify(st));
/* 按返回键：期望切回文件页或退出，而不是被隐藏的相册吞掉 */
const r1=await ev(`window.__fdBack()`);
await s(600);
const a1=await ev(`(()=>({tab:document.querySelector('.app').dataset.tab,selecting:!!document.querySelector('.album-page .album-bar')}))()`);
console.log("第一次返回:",r1,JSON.stringify(a1));
const r2=await ev(`window.__fdBack()`);
await s(600);
const a2=await ev(`(()=>({tab:document.querySelector('.app').dataset.tab}))()`);
console.log("第二次返回:",r2,JSON.stringify(a2));
ws.close();
