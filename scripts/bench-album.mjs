/**
 * 相册 3 万张规模压测：索引加载、分页延迟、落盘耗时、内存占用。
 * 用法：node scripts/bench-album.mjs [数量=30000]
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const COUNT = Number(process.argv[2] || 30000);
const root = await fsp.mkdtemp(path.join(os.tmpdir(), "album-bench-"));
const dir = path.join(root, "album");
await fsp.mkdir(dir, { recursive: true });

/* 造一份贴近真实的索引：跨 8 年、每天几十张、路径长短不一 */
const now = Math.floor(Date.now() / 1000);
const list = [];
for (let i = 0; i < COUNT; i++) {
  const days = Math.floor((i / COUNT) * 8 * 365);
  const t = now - days * 86400 - (i % 37) * 60;
  const year = new Date(t * 1000).getFullYear();
  const month = String(new Date(t * 1000).getMonth() + 1).padStart(2, "0");
  list.push({
    p: `/LanqiaoGallery/${year}/${month}/IMG_${String(i).padStart(6, "0")}.JPG`,
    s: 2_000_000 + (i % 900) * 1000,
    m: t,
    t,
    src: i % 9 === 0 ? "name" : "exif",
    k: i % 25 === 0 ? "video" : "image",
    w: 4032,
    h: 3024,
    d: i % 25 === 0 ? 42 : 0,
  });
}
await fsp.writeFile(path.join(dir, "index.json"), JSON.stringify(list));
const fileBytes = (await fsp.stat(path.join(dir, "index.json"))).size;

const album = await import("../server/album.mjs");
const before = process.memoryUsage();
const t0 = performance.now();
album.init({ mount: root, dataDir: root, skipNames: [] });
const loadMs = performance.now() - t0;
const after = process.memoryUsage();

const status = album.status();

/* 分页：首屏 + 逐页深翻 */
const pages = [];
let cursor = "";
let guard = 0;
const t1 = performance.now();
while (guard++ < 200) {
  const page = album.timeline({ before: cursor, limit: 300 });
  pages.push(page);
  if (!page.nextBefore) break;
  cursor = page.nextBefore;
}
const pageMs = performance.now() - t1;

/* 最坏情况：游标指向最后一页 */
const t2 = performance.now();
const deep = album.timeline({
  before: `${list[list.length - 1].t}|${list[list.length - 1].p}`,
  limit: 300,
});
const deepMs = performance.now() - t2;

/* 带 kind 过滤（每次都全量 filter） */
const t3 = performance.now();
for (let i = 0; i < 20; i++) album.timeline({ limit: 300, kind: "image" });
const kindMs = (performance.now() - t3) / 20;

const report = {
  count: COUNT,
  indexFileMB: +(fileBytes / 1048576).toFixed(2),
  loadMs: +loadMs.toFixed(1),
  heapDeltaMB: +((after.heapUsed - before.heapUsed) / 1048576).toFixed(1),
  rssMB: +(after.rss / 1048576).toFixed(1),
  indexed: status.indexed,
  pagesFetched: pages.length,
  avgPageMs: +(pageMs / pages.length).toFixed(2),
  deepCursorMs: +deepMs.toFixed(2),
  kindFilterMs: +kindMs.toFixed(2),
  lastPageItems: deep.groups.reduce((n, g) => n + g.items.length, 0),
};

console.log(JSON.stringify(report, null, 2));

/* 落盘耗时：直接按模块同样的方式序列化一遍 */
const t4 = performance.now();
const part = path.join(dir, "index.json.part");
await fsp.writeFile(part, JSON.stringify([...list]));
await fsp.rename(part, path.join(dir, "index.json"));
report.saveMs = +(performance.now() - t4).toFixed(1);
console.log("saveMs:", report.saveMs);

await fsp.rm(root, { recursive: true, force: true });
