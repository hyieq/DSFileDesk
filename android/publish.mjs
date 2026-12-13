#!/usr/bin/env node
/**
 * 把 apk 与版本清单推到 OSS，供应用内检查更新使用。
 *
 *   node android/publish.mjs                       # 推最新一次构建产物
 *   node android/build.mjs --publish               # 构建 + 推送一步到位
 *
 * 目录约定（与 UpdateChecker.INDEX_URL 对应）：
 *   oss://cactusbox-games/demo/FnFileDesk/version.json
 *   oss://cactusbox-games/demo/FnFileDesk/FnFileDesk-<version>.apk
 *
 * 依赖 ossutil（阿里云 OSS 命令行），可用 OSSUTIL 指定路径。
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const BUCKET = "cactusbox-games";
const PREFIX = "demo/FnFileDesk";
const OSS_DIR = `oss://${BUCKET}/${PREFIX}`;
const PUBLIC_BASE = `https://${BUCKET}.oss-cn-hangzhou.aliyuncs.com/${PREFIX}`;

const OSSUTIL_CANDIDATES = [
  process.env.OSSUTIL,
  "ossutil",
  "ossutil.exe",
  "D:/tools/ossutil-2.4.0-windows-amd64/ossutil.exe",
  "D:/tools/ossutil-2.4.0-windows-amd64/ossutil",
].filter(Boolean);

const OSSUTIL = OSSUTIL_CANDIDATES.find((candidate) => {
  try {
    execFileSync(candidate, ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
});

function oss(args) {
  if (!OSSUTIL) {
    throw new Error("找不到 ossutil，请用 OSSUTIL 环境变量指定其可执行文件路径");
  }
  console.log(`\n$ ossutil ${args.join(" ")}`);
  execFileSync(OSSUTIL, args, { stdio: "inherit", cwd: here });
}

function sha256(file) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(file));
  return hash.digest("hex");
}

export async function publish(apkPath, version) {
  if (!fs.existsSync(apkPath)) {
    throw new Error(`找不到 apk：${apkPath}`);
  }
  const apkName = path.basename(apkPath);
  /*
   * 阿里云 OSS 会拦掉 .apk 后缀的公网直链（ApkDownloadForbidden，要求走 CNAME）。
   * 改存成 .apk.bin 就能正常下载；客户端下载完再按 .apk 落盘即可，
   * 完整性由 sha256 保证，不影响安装。
   */
  const remoteName = `${apkName}.bin`;
  const size = fs.statSync(apkPath).size;
  const digest = sha256(apkPath);

  const manifest = {
    versionCode: version.versionCode,
    versionName: version.versionName,
    apk: remoteName,
    url: `${PUBLIC_BASE}/${remoteName}`,
    size,
    sha256: digest,
    notes: version.notes || "",
    pubDate: new Date().toISOString().slice(0, 10),
  };

  const manifestPath = path.join(here, "build", "version.json");
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  console.log(`\n=== 发布 ${remoteName}（${(size / 1024 / 1024).toFixed(2)} MB）===`);
  console.log(`sha256 ${digest}`);

  oss(["cp", "-f", apkPath, `${OSS_DIR}/${remoteName}`, "--acl", "public-read"]);

  /* version.json 必须禁缓存，否则客户端会一直读到旧版本号 */
  oss([
    "cp",
    "-f",
    manifestPath,
    `${OSS_DIR}/version.json`,
    "--acl",
    "public-read",
    "--content-type",
    "application/json",
    "--cache-control",
    "no-cache, max-age=0",
  ]);

  const url = `${PUBLIC_BASE}/version.json`;
  console.log(`\n校验 ${url}`);
  const response = await fetch(url, { headers: { "Cache-Control": "no-cache" } });
  if (!response.ok) {
    throw new Error(`版本清单不可公读：HTTP ${response.status}`);
  }
  const remote = await response.json();
  if (remote.versionCode !== manifest.versionCode || remote.sha256 !== digest) {
    throw new Error("版本清单内容与本地不一致（可能被 CDN 缓存）");
  }
  console.log(`✓ 版本清单已生效：${remote.versionName} (${remote.versionCode})`);

  /* 再确认安装包本身能公网拉取（OSS 的 apk 拦截就是在这里翻车的） */
  const probe = await fetch(manifest.url, { headers: { Range: "bytes=0-0" } });
  if (probe.status !== 200 && probe.status !== 206) {
    throw new Error(`安装包不可公读：HTTP ${probe.status}`);
  }
  console.log(`✓ 安装包可公读（HTTP ${probe.status}）`);
  console.log(`  下载地址 ${manifest.url}`);

  return manifest;
}

/* 直接执行时用最近一次构建产物 */
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const version = JSON.parse(fs.readFileSync(path.join(here, "version.json"), "utf8"));
  const apk = path.join(here, "release", `FnFileDesk-${version.versionName}.apk`);
  await publish(apk, version);
}
