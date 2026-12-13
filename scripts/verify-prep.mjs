#!/usr/bin/env node
/** 验证用：准备一个独立的挂载根目录和测试文件（跑完由 verify-cleanup.mjs 删除）。 */
import fs from "node:fs";

const root = "/mnt/vol4/1000/fnfd-verify-mount";
fs.mkdirSync(`${root}/1000`, { recursive: true });
fs.writeFileSync(`${root}/1000/a.txt`, "hello\n");
fs.writeFileSync(
  `${root}/1000/x.svg`,
  '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>',
);
fs.writeFileSync(
  `${root}/1000/x.html`,
  "<html><script>alert(1)</script></html>",
);
// 一张 8x8 的 PNG，用来验证降权后缩略图还能写缓存
fs.writeFileSync(
  `${root}/1000/tiny.png`,
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);
console.log("prepared", root);
