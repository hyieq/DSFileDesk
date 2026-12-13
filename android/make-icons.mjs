#!/usr/bin/env node
/**
 * 由 icon.svg 生成各密度启动图标。
 *
 *   node android/make-icons.mjs
 *
 * 依赖仓库里已有的 sharp（server/thumbs.mjs 用它生成缩略图）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const sharp = require("../node_modules/sharp");

const here = path.dirname(fileURLToPath(import.meta.url));
const svg = fs.readFileSync(path.join(here, "icon.svg"));
const resDir = path.join(here, "app/src/main/res");

const DENSITIES = {
  mdpi: 48,
  hdpi: 72,
  xhdpi: 96,
  xxhdpi: 144,
  xxxhdpi: 192,
};

for (const [bucket, size] of Object.entries(DENSITIES)) {
  const dir = path.join(resDir, `mipmap-${bucket}`);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "ic_launcher.png");
  // 先按 4 倍渲染再缩，边缘更干净
  await sharp(svg, { density: 1200 })
    .resize(size, size, { fit: "cover" })
    .png({ compressionLevel: 9 })
    .toFile(target);
  const kb = (fs.statSync(target).size / 1024).toFixed(1);
  console.log(`mipmap-${bucket}/ic_launcher.png  ${size}x${size}  ${kb} KB`);
}
console.log("图标生成完成");
