#!/usr/bin/env node
/**
 * 独立服务：承载前端静态文件 + 文件管理接口。
 * 容器里直接 `node /app/server/standalone.mjs` 即可。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handle, config, sweepTrash } from "./api.mjs";
import { APP_CSP, applySecurityHeaders, dropPrivileges } from "./security.mjs";

/* 先降权再做任何事：监听端口、读配置、写缩略图缓存都以普通用户身份进行 */
const dropped = dropPrivileges();

const here = path.dirname(fileURLToPath(import.meta.url));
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

const server = http.createServer((req, res) => {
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
});

/* 兜底：任何漏网的异常都只记日志，绝不让进程退出（否则一条畸形请求就是一次拒绝服务） */
process.on("uncaughtException", (error) => {
  console.error("[FnFileDesk] 未捕获异常:", error);
});
process.on("unhandledRejection", (reason) => {
  console.error("[FnFileDesk] 未处理的 Promise 拒绝:", reason);
});

server.listen(PORT, HOST, () => {
  console.log(`[FnFileDesk] http://${HOST}:${PORT}`);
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
