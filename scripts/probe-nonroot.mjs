#!/usr/bin/env node
/**
 * 探测脚本：容器里以 root 启动，逐个尝试把子进程降权到不同 uid/gid，
 * 检查它能否读写挂载卷、数据目录和可选依赖，并把结果写成标记文件。
 *
 * 结果目录：/app/probe-nonroot，文件名形如 `u1000__read-vol5__ok`。
 * 用法（NAS 上）：docker run --rm -v /vol4/1000/docker/fnfiledesk:/app \
 *   -v /vol4:/mnt/vol4 -v /vol5:/mnt/vol5 node:20-alpine node /app/scripts/probe-nonroot.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "/app/probe-nonroot";
const safe = (text) =>
  String(text)
    .replace(/[^A-Za-z0-9_.-]/g, "_")
    .slice(0, 40);

function mark(tag, check, ok, note = "") {
  const name = [
    safe(tag),
    safe(check),
    ok ? "ok" : "fail",
    note ? safe(note) : "",
  ]
    .filter(Boolean)
    .join("__");
  try {
    fs.writeFileSync(path.join(OUT, name), "");
  } catch {
    /* 目录不可写时只能靠父进程兜底 */
  }
}

function writeTest(dir, tag) {
  if (!fs.existsSync(dir)) return mark(tag, `write-${dir}`, false, "missing");
  const probe = path.join(dir, `.probe-${tag}-${process.pid}`);
  try {
    fs.mkdirSync(probe);
    fs.writeFileSync(path.join(probe, "x"), "x");
    fs.rmSync(probe, { recursive: true, force: true });
    mark(tag, `write-${dir}`, true);
  } catch (error) {
    mark(tag, `write-${dir}`, false, error.code || "err");
  }
}

function readSample(root, tag, label) {
  try {
    const stack = [root];
    let budget = 400;
    while (stack.length && budget-- > 0) {
      const dir = stack.shift();
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, item.name);
        if (item.isFile()) {
          fs.readFileSync(full, { flag: "r" }).subarray(0, 16);
          return mark(tag, `read-file-${label}`, true);
        }
        if (item.isDirectory() && !item.name.startsWith(".")) stack.push(full);
      }
    }
    mark(tag, `read-file-${label}`, false, "nofile");
  } catch (error) {
    mark(tag, `read-file-${label}`, false, error.code || "err");
  }
}

function child(identity) {
  const { uid, gids, tag } = identity;
  try {
    if (process.getuid && process.getuid() === 0) {
      process.setgroups(gids);
      process.setgid(gids[0]);
      process.setuid(uid);
    }
    mark(tag, "drop", true, `uid${process.getuid()}`);
  } catch (error) {
    mark(tag, "drop", false, error.code || "err");
    return;
  }

  for (const dir of ["/mnt/vol4", "/mnt/vol5"]) {
    try {
      fs.readdirSync(dir);
      mark(tag, `readdir-${dir}`, true);
    } catch (error) {
      mark(tag, `readdir-${dir}`, false, error.code || "err");
    }
  }
  readSample("/mnt/vol4", tag, "vol4");
  readSample("/mnt/vol5", tag, "vol5");
  writeTest("/mnt/vol4/1000", tag);
  writeTest("/mnt/vol5/1002", tag);
  writeTest("/app/data", tag);
  writeTest("/app/data/thumbs", tag);
  writeTest("/app", tag);

  for (const file of ["/app/data/users.json", "/app/server/api.mjs"]) {
    try {
      fs.readFileSync(file);
      mark(tag, `read-${file}`, true);
    } catch (error) {
      mark(tag, `read-${file}`, false, error.code || "err");
    }
  }

  try {
    const require = createRequire("/app/package.json");
    const sharp = require("sharp");
    mark(tag, "sharp", true, sharp.versions?.sharp || "");
  } catch (error) {
    mark(tag, "sharp", false, error.code || "err");
  }
}

const arg = process.argv[2];
if (arg) {
  child(JSON.parse(arg));
  process.exit(0);
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.chmodSync(OUT, 0o777);

const identities = [
  { tag: "root", uid: 0, gids: [0] },
  { tag: "u1000", uid: 1000, gids: [1000] },
  { tag: "u1002", uid: 1002, gids: [1002] },
  { tag: "u1000g0", uid: 1000, gids: [0, 1000, 1002] },
];
for (const identity of identities) {
  spawnSync(process.execPath, [process.argv[1], JSON.stringify(identity)], {
    stdio: "inherit",
  });
}
fs.writeFileSync(path.join(OUT, "done"), "");
console.log("probe finished");
