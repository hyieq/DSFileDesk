#!/usr/bin/env node
/**
 * 独立服务：承载前端静态文件 + 文件管理接口。
 * 容器里直接 `node /app/server/standalone.mjs` 即可。
 */
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handle, config, sweepTrash } from "./api.mjs";
import {
  APP_CSP,
  applySecurityHeaders,
  dropPrivileges,
  setHsts,
} from "./security.mjs";

/* ---------------------------------------------------------------- TLS 配置 */
/*
 * FN_TLS_CERT / FN_TLS_KEY 同时存在时以 HTTPS 启动；都不设但 <repo>/certs 下有
 * fullchain.pem + privkey.pem 时自动启用，省得为了 TLS 重建带新挂载的容器。
 * 证书文件在降权之前读取，避免私钥 0600 root 时普通用户读不到；
 * 之后定时检查 mtime，acme.sh 续期并同步文件后自动热加载，无需重启。
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const autoCert = path.resolve(here, "..", "certs");

function pickTlsPath(envValue, fallbackName) {
  if (envValue) return envValue;
  const guess = path.join(autoCert, fallbackName);
  try {
    return fs.statSync(guess).isFile() ? guess : "";
  } catch {
    return "";
  }
}

const TLS_CERT = pickTlsPath(process.env.FN_TLS_CERT, "fullchain.pem");
const TLS_KEY = pickTlsPath(process.env.FN_TLS_KEY, "privkey.pem");
const TLS_ENABLED = Boolean(TLS_CERT && TLS_KEY);

function readTls() {
  return {
    key: fs.readFileSync(TLS_KEY),
    cert: fs.readFileSync(TLS_CERT),
    passphrase: process.env.FN_TLS_PASSPHRASE || undefined,
  };
}

let certStamp = 0;
let initialTls = null;
if (TLS_ENABLED) {
  try {
    initialTls = readTls();
    certStamp = Math.max(
      fs.statSync(TLS_CERT).mtimeMs,
      fs.statSync(TLS_KEY).mtimeMs,
    );
  } catch (error) {
    /* 配了证书却读不出来时绝不静默退回 HTTP：公网部署会以为自己是加密的 */
    console.error(
      `[FnFileDesk] 证书读取失败，拒绝以明文启动：${error?.message || error}`,
    );
    console.error(
      `[FnFileDesk] 检查 ${TLS_CERT} / ${TLS_KEY} 是否存在、是否可被当前用户读取；` +
        `确实要跑 HTTP 请移除 FN_TLS_CERT / FN_TLS_KEY`,
    );
    process.exit(1);
  }
}

/* 降权：监听端口、读配置、写缩略图缓存都以普通用户身份进行 */
const dropped = dropPrivileges();

/* 只有在真的提供 HTTPS 时才下发 HSTS，默认 180 天，FN_HSTS_MAX_AGE=0 关闭 */
if (TLS_ENABLED) {
  const maxAge = process.env.FN_HSTS_MAX_AGE ?? 15552000;
  setHsts(maxAge);
  /* 起始证书是以 root 读的；这里确认降权后还能不能读到，决定续期能否自动生效 */
  try {
    fs.accessSync(TLS_KEY, fs.constants.R_OK);
    console.log("[FnFileDesk] 私钥对运行用户可读，证书续期后可自动热加载");
  } catch {
    console.warn(
      "[FnFileDesk] 私钥对运行用户不可读，证书续期后需要重启容器才会加载新证书",
    );
  }
}

const DIST = process.env.FN_DIST || path.resolve(here, "..", "dist");
const PORT = Number(process.env.PORT || 1420);
const HOST = process.env.HOST || "0.0.0.0";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

function text(res, status, message) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(message);
}

function serveStatic(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(
      new URL(req.url, "http://localhost").pathname,
    );
  } catch {
    // `GET /%` 这类畸形 URL 以前会抛 URIError 把整个进程带走
    text(res, 400, "请求路径无效");
    return;
  }

  let file = path.join(DIST, pathname);
  if (file !== DIST && !file.startsWith(DIST + path.sep)) {
    text(res, 403, "Forbidden");
    return;
  }
  try {
    if (fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
  } catch {
    if (path.extname(pathname)) {
      text(res, 404, "文件不存在");
      return;
    }
    file = path.join(DIST, "index.html");
  }
  let body;
  try {
    body = fs.readFileSync(file);
  } catch {
    text(res, 404, "页面不存在");
    return;
  }
  const ext = path.extname(file).toLowerCase();
  const immutable = pathname.startsWith("/assets/");
  applySecurityHeaders(res, ext === ".html" ? APP_CSP : "");
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Content-Length": body.length,
    "Cache-Control": immutable
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  });
  res.end(body);
}

function onRequest(req, res) {
  try {
    if (req.url?.startsWith("/api/")) {
      void handle(req, res).catch((error) => {
        console.error("[FnFileDesk] 请求处理失败:", error);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }
    serveStatic(req, res);
  } catch (error) {
    console.error("[FnFileDesk] 请求处理异常:", error);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}

const server = TLS_ENABLED
  ? https.createServer(
      {
        key: initialTls.key,
        cert: initialTls.cert,
        passphrase: initialTls.passphrase,
      },
      onRequest,
    )
  : http.createServer(onRequest);

/* 证书热加载：acme.sh 续期后自动生效，检查间隔默认 60s（FN_TLS_RELOAD_MS 可调） */
if (TLS_ENABLED) {
  const interval = Math.max(
    1000,
    Number(process.env.FN_TLS_RELOAD_MS || 60000) || 60000,
  );
  console.log(
    `[FnFileDesk] 证书热加载每 ${Math.round(interval / 1000)}s 检查一次续期`,
  );
  const timer = setInterval(() => {
    try {
      const next = Math.max(
        fs.statSync(TLS_CERT).mtimeMs,
        fs.statSync(TLS_KEY).mtimeMs,
      );
      if (next === certStamp) return;
      server.setSecureContext(readTls());
      certStamp = next;
      console.log("[FnFileDesk] 证书已重新加载");
    } catch (error) {
      /* 私钥若不是 uid 1000 可读，这里会失败；旧证书继续生效，不影响服务 */
      console.error(
        `[FnFileDesk] 证书重载失败（继续使用旧证书）：${error?.message || error}`,
      );
    }
  }, interval);
  timer.unref();
}

/* 兜底：任何漏网的异常都只记日志，绝不让进程退出（否则一条畸形请求就是一次拒绝服务） */
process.on("uncaughtException", (error) => {
  console.error("[FnFileDesk] 未捕获异常:", error);
});
process.on("unhandledRejection", (reason) => {
  console.error("[FnFileDesk] 未处理的 Promise 拒绝:", reason);
});

server.listen(PORT, HOST, () => {
  const scheme = TLS_ENABLED ? "https" : "http";
  console.log(`[FnFileDesk] ${scheme}://${HOST}:${PORT}`);
  if (TLS_ENABLED) console.log(`[FnFileDesk] TLS 证书 ${TLS_CERT}`);
  console.log(
    dropped
      ? `[FnFileDesk] 已降权运行 uid=${dropped.uid} gid=${dropped.gid}`
      : `[FnFileDesk] 运行身份 uid=${typeof process.getuid === "function" ? process.getuid() : "-"}`,
  );
  console.log(`[FnFileDesk] 挂载根目录 ${config.mount}`);
  const { sharp, ffmpeg } = config.thumbTools || {};
  console.log(
    `[FnFileDesk] 缩略图 sharp=${sharp ? "on" : "off"} ffmpeg=${ffmpeg ? "on" : "off"}`,
  );
  void sweepTrash().catch(() => {});
});
