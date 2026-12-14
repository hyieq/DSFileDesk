/**
 * 扫描健壮性测试：卷没挂上不能清空索引、增量复用、失败记忆。
 * 用法：node scripts/test-album-scan.mjs
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const root = await fsp.mkdtemp(path.join(os.tmpdir(), "album-scan-"));
const data = path.join(root, "data");
const mount = path.join(root, "mnt");
const photos = path.join(mount, "Photos");
await fsp.mkdir(path.join(photos, "2024"), { recursive: true });
await fsp.mkdir(data, { recursive: true });

/* 拿 sharp 生成真 JPEG，缩略图链路才能跑通 */
let sharp = null;
try {
  sharp = require("sharp");
} catch {
  sharp = null;
}
const jpeg = sharp
  ? await sharp({
      create: {
        width: 120,
        height: 90,
        channels: 3,
        background: { r: 30, g: 120, b: 200 },
      },
    })
      .jpeg()
      .toBuffer()
  : null;
if (!jpeg) {
  console.log("没有 sharp，跳过缩略图相关用例");
  process.exit(0);
}
for (const name of ["a.jpg", "b.jpg", "2024/c.jpg"]) {
  await fsp.writeFile(path.join(photos, name), jpeg);
}
/* 一个假的 RAW：sharp 解不了，用来验证失败记忆 */
await fsp.writeFile(path.join(photos, "broken.arw"), Buffer.alloc(2048, 7));

const album = await import("../server/album.mjs");
album.init({ mount, dataDir: data, skipNames: [] });
await album.setConfig({ enabled: true, roots: ["/Photos"] });

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};

/* 1. 第一次扫描 */
let result = await album.scan();
let status = album.status();
check("扫描到 4 个媒体文件", status.indexed === 4, `${status.indexed}`);
check("没有跳过任何目录", (result.skipped || []).length === 0);

/* 2. 增量：什么都不改，再扫一次不该新增 */
result = await album.scan();
check("增量扫描不重复新增", result.added === 0, `added=${result.added}`);
check("索引量不变", album.status().indexed === 4);

/* 3. 卷"掉线"：目录先存在再被挪走，索引必须原样保留 */
const other = path.join(mount, "Elsewhere");
await fsp.mkdir(other, { recursive: true });
await fsp.writeFile(path.join(other, "x.jpg"), jpeg);
await album.setConfig({ roots: ["/Photos", "/Elsewhere"] });
/* 先正常扫一次，把 /Elsewhere 也纳入索引 */
await album.scan();
const seeded = album.status().indexed;
check("加入第二个目录后索引到 5 项", seeded === 5, `${seeded}`);
await fsp.rename(photos, photos + "-offline");
await fsp.rename(other, other + "-offline");
result = await album.scan();
status = album.status();
check("卷未挂载时不删索引", status.indexed === 5, `indexed=${status.indexed}`);
check("把缺失的根报出来", (result.skipped || []).includes("/Elsewhere"));
check("缺失目录给出可读错误", /已跳过/.test(result.error || ""), result.error);
check("没有误报删除", result.removed === 0, `removed=${result.removed}`);

/* 4. 卷挂回来：能重新扫到，且不用重读（记录还在） */
await fsp.rename(photos + "-offline", photos);
await fsp.rename(other + "-offline", other);
result = await album.scan();
check(
  "卷挂回后恢复正常",
  album.status().indexed === 5,
  `indexed=${album.status().indexed}`,
);
check("恢复后用缓存不重复读", result.added === 0, `added=${result.added}`);

/* 5. 真删文件：这次应该被清掉 */
await fsp.rm(path.join(photos, "b.jpg"));
result = await album.scan();
check(
  "真删掉的文件会移除",
  result.removed === 1 && album.status().indexed === 4,
  `removed=${result.removed} indexed=${album.status().indexed}`,
);

/* 6. 失败记忆：坏 RAW 生成一次后应被记住 */
const photo1 = await album.photo("/Photos/broken.arw", 400);
check("坏 RAW 取图返回空", photo1 === null);
const after1 = album.status();
check(
  "失败被记住",
  after1.unsupported.count >= 1,
  `${after1.unsupported.count}`,
);

/* 第二次不该再打日志/再解码，直接空且计数不变 */
const photo2 = await album.photo("/Photos/broken.arw", 400);
const after2 = album.status();
check(
  "第二次直接走记忆",
  photo2 === null && after2.unsupported.count === after1.unsupported.count,
);

/* 7. 正常图能出缩略图 */
const okPhoto = await album.photo("/Photos/a.jpg", 400);
check("正常图能出缩略图", !!okPhoto && fs.existsSync(okPhoto.file));

/* 8. 预生成按媒体计数：4 项（含 1 个坏 RAW）不能显示成 8 张 */
const waitGenerate = async () => {
  for (let i = 0; i < 600 && album.status().generate.running; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const state = album.status().generate;
  if (state.running) throw new Error("预生成测试超时");
  return state;
};
album.generate();
const generated = await waitGenerate();
check(
  "预生成总数按媒体文件计算",
  generated.total === 4,
  JSON.stringify(generated),
);
check(
  "首次生成、失败都按媒体计一次",
  generated.done === 3 && generated.cached === 0 && generated.failed === 1,
  `done=${generated.done} cached=${generated.cached} failed=${generated.failed}`,
);
const preview = await album.photo("/Photos/a.jpg", 2048);
check("两档预览仍然真实生成", !!preview && fs.existsSync(preview.file));
album.generate();
const regenerated = await waitGenerate();
check(
  "第二轮缓存命中仍不超过媒体总数",
  regenerated.total === 4 &&
    regenerated.done === 0 &&
    regenerated.cached === 3 &&
    regenerated.failed === 1,
  JSON.stringify(regenerated),
);

/* 9. 清缓存会重置失败记忆 */
await album.clearCache();
check("清缓存重置失败记忆", album.status().unsupported.count === 0);

/* 10. 配置校验 */
try {
  await album.setConfig({ roots: ["relative/path"] });
  check("拒绝相对路径", false);
} catch (error) {
  check("拒绝相对路径", /绝对路径/.test(String(error.message)));
}

await fsp.rm(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
