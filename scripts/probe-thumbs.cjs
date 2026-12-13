const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const out = [];
const log = (...args) => out.push(args.join(" "));

try {
  const sharp = require("/app/node_modules/sharp");
  log("sharp", "ok", "vips", sharp.versions.vips);
  sharp({ create: { width: 8, height: 8, channels: 3, background: "#0f63d6" } })
    .webp()
    .toBuffer()
    .then((buf) => {
      log("sharp encode", buf.length, "bytes");
      runFfmpeg();
    })
    .catch((e) => {
      log("sharp encode fail", e.message);
      runFfmpeg();
    });
} catch (e) {
  log("sharp load fail", e.message);
  runFfmpeg();
}

function runFfmpeg() {
  let bin = "";
  try {
    bin = require("/app/node_modules/@ffmpeg-installer/ffmpeg").path;
    log("ffmpeg path", bin, fs.existsSync(bin) ? "exists" : "missing");
  } catch (e) {
    log("ffmpeg resolve fail", e.message);
    return finish();
  }
  try {
    const version = execFileSync(bin, ["-version"], { encoding: "utf8" });
    log("ffmpeg run ok", version.split("\n")[0]);
  } catch (e) {
    log("ffmpeg run fail", String(e.message).slice(0, 300));
  }
  finish();
}

function finish() {
  fs.writeFileSync("/app/dist/probe.txt", out.join("\n") + "\n");
}
