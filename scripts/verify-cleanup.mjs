#!/usr/bin/env node
/** 验证用：删除 verify-prep.mjs 建的目录和临时数据目录。 */
import fs from "node:fs";

for (const target of [
  "/mnt/vol4/1000/fnfd-verify-mount",
  "/app/data-verify",
  "/app/probe-nonroot",
]) {
  fs.rmSync(target, { recursive: true, force: true });
  console.log(fs.existsSync(target) ? `残留: ${target}` : `已删除 ${target}`);
}
