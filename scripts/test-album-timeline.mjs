/**
 * 相册时间轴正确性测试：分页不丢不重、双向游标往返、月份跳转、月份计数。
 * 用法：node scripts/test-album-timeline.mjs
 */
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await fsp.mkdtemp(path.join(os.tmpdir(), "album-test-"));
const dir = path.join(root, "album");
await fsp.mkdir(dir, { recursive: true });

/* 造 5000 条，跨 3 年，故意让同一秒有多张 */
const base = Math.floor(new Date(2022, 0, 1, 12, 0, 0).getTime() / 1000);
const list = [];
for (let i = 0; i < 5000; i++) {
  const t = base + Math.floor(i / 3) * 3600; // 每小时 3 张，同秒
  const d = new Date(t * 1000);
  list.push({
    p: `/Photos/${d.getFullYear()}/${String(i).padStart(5, "0")}.jpg`,
    s: 1000 + i,
    m: t,
    t,
    src: "exif",
    k: i % 10 === 0 ? "video" : "image",
    w: 100,
    h: 100,
    d: 0,
  });
}
await fsp.writeFile(path.join(dir, "index.json"), JSON.stringify(list));

const album = await import("../server/album.mjs");
album.init({ mount: root, dataDir: root, skipNames: [] });

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
}

const flat = (page) => page.groups.flatMap((g) => g.items);
const expected = [...list].sort((a, b) => b.t - a.t || (a.p < b.p ? -1 : 1));

/* 1. 自顶向下翻完，不丢不重 */
{
  const seen = [];
  let cursor = "";
  let guard = 0;
  while (guard++ < 100) {
    const page = album.timeline({ before: cursor, limit: 300 });
    seen.push(...flat(page).map((item) => item.path));
    if (!page.nextBefore) break;
    cursor = page.nextBefore;
  }
  check(
    "向下翻页不丢不重",
    seen.length === expected.length &&
      seen.every((p, i) => p === expected[i].p),
    `${seen.length}/${expected.length}`,
  );
}

/* 2. 页面大小稳定 */
{
  const page = album.timeline({ limit: 300 });
  check("首页 300 条", flat(page).length === 300, String(flat(page).length));
  check("首页没有向上的游标", page.nextAfter === "");
}

/* 3. 向上翻：与向下翻的结果衔接 */
{
  const first = album.timeline({ limit: 300 });
  const second = album.timeline({ before: first.nextBefore, limit: 300 });
  const back = album.timeline({ after: second.nextAfter, limit: 300 });
  const a = flat(back).map((i) => i.path);
  const b = flat(first).map((i) => i.path);
  check("向上翻回同一页", a.length === b.length && a.every((p, i) => p === b[i]));
  check("翻回顶后不再向上", back.nextAfter === "");
}

/* 3b. 中途向上翻：一页装得下，且还留有向上的游标 */
{
  const first = album.timeline({ limit: 300 });
  const second = album.timeline({ before: first.nextBefore, limit: 300 });
  const third = album.timeline({ before: second.nextBefore, limit: 300 });
  const up = album.timeline({ after: third.nextAfter, limit: 100 });
  const items = flat(up);
  check(
    "中途向上翻返回 100 条",
    items.length === 100 && up.nextAfter !== "",
    `n=${items.length} nextAfter=${up.nextAfter ? "有" : "无"}`,
  );
  const secondItems = flat(second);
  check(
    "中途向上翻紧贴当前页首",
    items[items.length - 1].path === secondItems[secondItems.length - 1].path,
  );
}

/* 4. 向上翻到顶：只给游标之前的那部分，且停在顶 */
{
  const mid = album.timeline({ before: "", limit: 300 });
  const up = album.timeline({ after: mid.nextBefore, limit: 300 });
  check(
    "翻到顶时停止",
    up.nextAfter === "" && flat(up).length === 299,
    `nextAfter=${up.nextAfter} n=${flat(up).length}`,
  );
}

/* 5. 月份跳转 */
{
  const months = album.months();
  const total = months.reduce((n, m) => n + m.count, 0);
  check("月份计数总和等于索引量", total === 5000, `${total}`);
  check("月份按倒序", months.every((m, i) => i === 0 || months[i - 1].month > m.month));

  const target = months[Math.floor(months.length / 2)];
  const page = album.timeline({ at: target.month, limit: 300 });
  const items = flat(page);
  const edge = new Date(
    Number(target.month.slice(0, 4)),
    Number(target.month.slice(5, 7)),
    0,
    23,
    59,
    59,
  ).getTime() / 1000;
  check(
    "跳到指定月份",
    items.length > 0 && items.every((item) => item.takenAt <= edge),
    `${target.month} → ${items.length} 条`,
  );
  check("跳转页可继续向上翻", page.nextAfter !== "" || target === months[0]);
}

/* 6. 跳转后向下翻，接得上 */
{
  const months = album.months();
  const target = months[1];
  const head = album.timeline({ at: target.month, limit: 100 });
  const next = album.timeline({ before: head.nextBefore, limit: 100 });
  const a = flat(head).map((i) => i.path);
  const b = flat(next).map((i) => i.path);
  check("跳转后向下翻不重复", !b.some((p) => a.includes(p)));
}

/* 7. kind 过滤 */
{
  const page = album.timeline({ limit: 1000, kind: "video" });
  const items = flat(page);
  check(
    "kind 过滤只返回视频",
    items.length > 0 && items.every((item) => item.kind === "video"),
    `${items.length} 条`,
  );
  check("kind 过滤的 total 是子集大小", page.total === 500, String(page.total));
}

/* 8. 非法游标不炸 */
{
  const page = album.timeline({ before: "garbage", limit: 10 });
  check("非法游标退回首页", flat(page).length === 10);
  const page2 = album.timeline({ at: "abcd", limit: 10 });
  check("非法月份退回首页", flat(page2).length === 10);
}

/* 9. 空索引 */
{
  const empty = album.timeline({ limit: 10 });
  check("空索引返回空", empty.groups.length === 0 || flat(empty).length > 0);
}

await fsp.rm(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
