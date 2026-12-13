#!/usr/bin/env node
/**
 * FnFileDesk Android 壳 —— 免 Gradle 构建脚本。
 *
 * 为什么要绕开 Gradle：整个壳工程零第三方依赖，用命令行版 build-tools
 * （aapt2 / javac / d8 / zipalign / apksigner）五步就能出签好名的 apk，
 * 既不用下载 Gradle 与 AGP，也不会有依赖解析的网络抖动。
 *
 * 前置：
 *   - JDK 17（JAVA_HOME 指向它）
 *   - Android SDK，含 platforms/android-34 与 build-tools/34.0.0
 *     （ANDROID_HOME 指向 SDK 根目录）
 *
 * 用法：
 *   node android/build.mjs                  # 出包到 android/release/
 *   node android/build.mjs --publish        # 出包后顺带推送到 OSS
 *
 * 环境变量：
 *   ANDROID_HOME / ANDROID_SDK_ROOT   SDK 根目录
 *   JAVA_HOME                         JDK 根目录
 *   BUILD_TOOLS                       build-tools 版本，默认 34.0.0
 *   PLATFORM                          android.jar 的平台版本，默认 android-34
 *   FD_KEYSTORE_PASS                  签名库口令，默认见 DEFAULTS 表
 */
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const main = path.join(here, "app/src/main");
const buildDir = path.join(here, "build");
const releaseDir = path.join(here, "release");
const keystoreDir = path.join(here, "keystore");
const keystore = path.join(keystoreDir, "fnfiledesk.jks");

const KEY_ALIAS = "fnfiledesk";
const DEFAULT_STORE_PASS = "filedesk-local-2026";

const version = JSON.parse(fs.readFileSync(path.join(here, "version.json"), "utf8"));
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "D:/tmp/android/sdk";
const javaHome = process.env.JAVA_HOME || "D:/tmp/android/jdk/jdk-17.0.21.1+2";
const buildTools = process.env.BUILD_TOOLS || "34.0.0";
const platform = process.env.PLATFORM || `android-${version.targetSdk || 34}`;
const storePass = process.env.FD_KEYSTORE_PASS || DEFAULT_STORE_PASS;

const btDir = path.join(sdk, "build-tools", buildTools);
const androidJar = path.join(sdk, "platforms", platform, "android.jar");

const ENV = {
  ...process.env,
  JAVA_HOME: javaHome,
  ANDROID_HOME: sdk,
  ANDROID_SDK_ROOT: sdk,
  PATH: `${path.join(javaHome, "bin")}${path.delimiter}${process.env.PATH || ""}`,
};

const isWin = process.platform === "win32";

function tool(name) {
  const candidates = isWin ? [`${name}.exe`, `${name}.bat`, name] : [name, `${name}.sh`];
  for (const candidate of candidates) {
    const full = path.join(btDir, candidate);
    if (fs.existsSync(full)) {
      return full;
    }
  }
  throw new Error(`build-tools 里找不到 ${name}（${btDir}）`);
}

function run(command, args = [], options = {}) {
  const printable = [command, ...args].map((item) => (item.includes(" ") ? `"${item}"` : item)).join(" ");
  if (!options.quiet) {
    console.log(`\n$ ${printable}`);
  }
  const useShell = isWin && /\.(bat|cmd)$/i.test(command);
  if (useShell) {
    const line = `"${command}" ${args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a)).join(" ")}`;
    return execSync(line, { cwd: here, env: ENV, stdio: options.capture ? "pipe" : "inherit", encoding: "utf8" });
  }
  return execFileSync(command, args, {
    cwd: here,
    env: ENV,
    stdio: options.capture ? "pipe" : "inherit",
    encoding: "utf8",
  });
}

function ensurePrerequisites() {
  if (!fs.existsSync(path.join(javaHome, "bin"))) {
    throw new Error(`JAVA_HOME 无效：${javaHome}`);
  }
  if (!fs.existsSync(androidJar)) {
    throw new Error(`找不到 android.jar：${androidJar}（先跑 sdkmanager 装 platforms;${platform}）`);
  }
  if (!fs.existsSync(btDir)) {
    throw new Error(`找不到 build-tools ${buildTools}：${btDir}`);
  }
}

/** 签名库只生成一次；覆盖安装的前提是签名一致，务必把它备份好。 */
function ensureKeystore() {
  fs.mkdirSync(keystoreDir, { recursive: true });
  if (fs.existsSync(keystore)) {
    return;
  }
  console.log("\n生成签名库（以后升级必须用同一个，请备份 android/keystore/fnfiledesk.jks）");
  const keytool = path.join(javaHome, "bin", isWin ? "keytool.exe" : "keytool");
  run(keytool, [
    "-genkeypair",
    "-keystore", keystore,
    "-alias", KEY_ALIAS,
    "-keyalg", "RSA",
    "-keysize", "2048",
    "-validity", "10950",
    "-storepass", storePass,
    "-keypass", storePass,
    "-dname", "CN=FileDesk, OU=Self-hosted, O=hyieq, L=Hangzhou, ST=Zhejiang, C=CN",
  ]);
}

function listFiles(dir, suffix) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (full.endsWith(suffix)) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

/** 确认 resources.arsc 仍是"未压缩"存储：API 30+ 安装时会校验。 */
function assertArscStored(apk) {
  let listing = "";
  try {
    listing = execFileSync("unzip", ["-v", apk], { encoding: "utf8", cwd: here });
  } catch {
    console.log("（跳过 resources.arsc 压缩检查：没有 unzip）");
    return;
  }
  const line = listing.split(/\r?\n/).find((row) => /\bresources\.arsc\b/.test(row));
  if (!line) {
    console.log("（未在包内找到 resources.arsc 行，跳过检查）");
    return;
  }
  if (!/\bStored\b/i.test(line)) {
    throw new Error(`resources.arsc 不是 Stored（实际：${line.trim()}），API 30+ 会安装失败`);
  }
  console.log("resources.arsc = Stored ✓");
}

function build() {
  ensurePrerequisites();
  ensureKeystore();

  /* AppInfo.VERSION_NAME 会被拼进 UA，改了 version.json 忘了改它就会对不上，直接拦下 */
  const appInfoSource = fs.readFileSync(
    path.join(main, "java/org/hyieq/fnfiledesk/AppInfo.java"),
    "utf8",
  );
  const declared = /VERSION_NAME\s*=\s*"([^"]+)"/.exec(appInfoSource)?.[1];
  if (declared && declared !== version.versionName) {
    throw new Error(
      `AppInfo.VERSION_NAME 是 ${declared}，version.json 是 ${version.versionName}，先改成一致再构建`,
    );
  }

  const aapt2 = tool("aapt2");
  const zipalign = tool("zipalign");
  const apksigner = tool("apksigner");
  const d8 = tool("d8");
  const javac = path.join(javaHome, "bin", isWin ? "javac.exe" : "javac");
  const jar = path.join(javaHome, "bin", isWin ? "jar.exe" : "jar");

  fs.rmSync(buildDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(buildDir, "gen"), { recursive: true });
  fs.mkdirSync(path.join(buildDir, "classes"), { recursive: true });
  fs.mkdirSync(path.join(buildDir, "dex"), { recursive: true });
  fs.mkdirSync(releaseDir, { recursive: true });

  const resZip = path.join(buildDir, "res.zip");
  const genDir = path.join(buildDir, "gen");
  const classesDir = path.join(buildDir, "classes");
  const dexDir = path.join(buildDir, "dex");
  const unsigned = path.join(buildDir, "unsigned.apk");
  const withDex = path.join(buildDir, "with-dex.apk");
  const aligned = path.join(buildDir, "aligned.apk");
  const output = path.join(releaseDir, `FnFileDesk-${version.versionName}.apk`);

  console.log(`\n=== FnFileDesk Android ${version.versionName} (${version.versionCode}) ===`);

  // 1) 编译资源
  run(aapt2, ["compile", "--dir", path.join(main, "res"), "-o", resZip]);

  // 2) 链接资源 + 生成 R.java
  run(aapt2, [
    "link",
    "-o", unsigned,
    "-I", androidJar,
    "--manifest", path.join(main, "AndroidManifest.xml"),
    "--java", genDir,
    "--auto-add-overlay",
    "--min-sdk-version", String(version.minSdk || 24),
    "--target-sdk-version", String(version.targetSdk || 34),
    "--version-code", String(version.versionCode),
    "--version-name", version.versionName,
    resZip,
  ]);

  // 3) 编译 Java
  //    core-lambda-stubs.jar 提供 java.lang.invoke 的 lambda 元工厂桩，
  //    少了它 javac 会报 "找不到方法 metafactory"。
  const lambdaStubs = path.join(btDir, "core-lambda-stubs.jar");
  const bootClasspath = [androidJar, lambdaStubs].filter((p) => fs.existsSync(p)).join(path.delimiter);
  const sources = [...listFiles(path.join(main, "java"), ".java"), ...listFiles(genDir, ".java")];
  run(javac, [
    "-encoding", "UTF-8",
    "-source", "8",
    "-target", "8",
    "-bootclasspath", bootClasspath,
    "-classpath", genDir,
    "-d", classesDir,
    "-nowarn",
    ...sources,
  ]);

  // 4) 转 dex
  const classFiles = listFiles(classesDir, ".class");
  run(d8, [
    "--lib", androidJar,
    "--min-api", String(version.minSdk || 24),
    "--release",
    "--output", dexDir,
    ...classFiles,
  ]);

  // 5) 把 classes.dex 塞进 apk
  fs.copyFileSync(unsigned, withDex);
  run(jar, ["--update", "--file", withDex, "-C", dexDir, "classes.dex"]);
  assertArscStored(withDex);

  // 6) 对齐
  run(zipalign, ["-f", "-p", "4", withDex, aligned]);

  // 7) 签名（v1 给旧机型，v2/v3 给新机型）
  if (fs.existsSync(output)) {
    fs.rmSync(output, { force: true });
  }
  run(apksigner, [
    "sign",
    "--ks", keystore,
    "--ks-key-alias", KEY_ALIAS,
    "--ks-pass", `pass:${storePass}`,
    "--key-pass", `pass:${storePass}`,
    "--v1-signing-enabled", "true",
    "--v2-signing-enabled", "true",
    "--v3-signing-enabled", "true",
    "--out", output,
    aligned,
  ]);

  run(apksigner, ["verify", "--verbose", "--print-certs", output], { capture: false });

  const size = fs.statSync(output).size;
  console.log(`\n✓ 已生成 ${output}`);
  console.log(`  体积 ${(size / 1024 / 1024).toFixed(2)} MB · versionCode ${version.versionCode}`);

  fs.writeFileSync(
    path.join(buildDir, "build-info.json"),
    JSON.stringify(
      {
        versionCode: version.versionCode,
        versionName: version.versionName,
        apk: path.basename(output),
        size,
        builtAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  return output;
}

const output = build();

if (process.argv.includes("--publish")) {
  const { publish } = await import("./publish.mjs");
  await publish(output, version);
}
