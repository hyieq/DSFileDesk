/* 目录选择器验收：能逐层浏览、点选后填入服务端视角路径（仅本地用） */
import fs from "node:fs";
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
const tap=async(x,y)=>{await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y,radiusX:8,radiusY:8,force:1}]});await s(80);await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});await s(500);};
const boxOf=(sel)=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
await send("Page.enable");await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:2,mobile:true});
await send("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:5});
await send("Page.navigate",{url:BASE+"/"});await s(1500);
await ev(`(async()=>{await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'admin',password:'admin12345'})});return 1})()`);
await send("Page.reload",{ignoreCache:true});await s(2200);
let failed=0;const ck=(n,ok,d="")=>{console.log(`${ok?"✓":"✗"} ${n}${d?" — "+d:""}`);if(!ok)failed++;};
/* 进相册设置 */
let t=await boxOf('.m-tab:nth-child(5)');
if(!t){const b=await ev(`(()=>{const b=[...document.querySelectorAll('.m-tab')].find(e=>e.textContent.includes('我的'));const r=b.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);t=b;}
await tap(t.x,t.y);await s(900);
const row=await ev(`(()=>{const b=[...document.querySelectorAll('.m-row')].find(e=>e.textContent.includes('相册设置'));if(!b)return null;const r=b.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
await tap(row.x,row.y);await s(1600);
ck("设置页打开",await ev(`!!document.querySelector('.album-settings')`));
/* 打开目录选择器 */
const browseBtn=await boxOf(".album-browse-entry");
ck("有浏览入口",!!browseBtn);
await tap(browseBtn.x,browseBtn.y);await s(1500);
const picker=await ev(`(()=>{
  const p=document.querySelector('.album-picker');
  if(!p)return null;
  return {
    open:true,
    head:p.querySelector('b')?.textContent,
    hint:p.querySelector('span')?.textContent,
    dirs:[...p.querySelectorAll('.album-picker-list li > button:first-child span')].map(e=>e.textContent),
    here:!!p.querySelector('.album-picker-here'),
    overflow:p.scrollWidth-p.clientWidth,
  };
})()`);
console.log("选择器:",JSON.stringify(picker));
ck("选择器打开并列出目录",!!picker&&picker.dirs.length>0,JSON.stringify(picker?.dirs));
ck("提示了挂载根",/从.*算起/.test(picker?.hint||""),picker?.hint);
await (async()=>{const {data}=await send("Page.captureScreenshot",{format:"png"});fs.writeFileSync("D:/tmp/shots/album-picker.png",Buffer.from(data,"base64"));})();
/* 进入第一层目录再选它 */
const firstDir=await ev(`(()=>{const b=document.querySelector('.album-picker-list li > button:first-child');const r=b.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
await tap(firstDir.x,firstDir.y);await s(1200);
const inside=await ev(`(()=>({path:document.querySelector('.album-picker-head b')?.textContent,here:!!document.querySelector('.album-picker-here'),dirs:[...document.querySelectorAll('.album-picker-list li > button:first-child span')].map(e=>e.textContent)}))()`);
console.log("进入子目录:",JSON.stringify(inside));
ck("能进下一层",!!inside.path&&inside.path!=="/",inside.path);
/* 选它 */
const pickBtn=await boxOf(".album-picker-list li .pick");
await tap(pickBtn.x,pickBtn.y);await s(1800);
const after=await ev(`(()=>({
  pickerClosed:!document.querySelector('.album-picker'),
  roots:[...document.querySelectorAll('.album-roots li span')].map(e=>e.textContent),
  msg:document.querySelector('.album-message')?.textContent||"",
}))()`);
console.log("选完:",JSON.stringify(after));
ck("选择器关闭",after.pickerClosed);
ck("目录已加入列表",after.roots.length>0,JSON.stringify(after.roots));
ck("路径是服务端视角（不带 /mnt）",after.roots.every(r=>!r.startsWith("/mnt")&&!r.startsWith("/vol")),JSON.stringify(after.roots));
console.log(failed?`\n${failed} 项失败`:"\n全部通过");
process.exit(failed?1:0);
