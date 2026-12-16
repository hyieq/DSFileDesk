/**
 * 安全基础设施：安全响应头、审计日志、登录限速、客户端识别。
 *
 * 环境变量：
 *   FN_TRUST_PROXY   0 关闭；1 信任所有来源（兼容旧行为）；也可填反代地址列表
 *                    （如 172.17.0.1,127.0.0.1），只信任这些来源的 X-Forwarded-* 头
 *   FN_SECURE_COOKIE 置 1 时强制给会话 Cookie 加 Secure（没有 TLS 时不要开）
 */
import fs from "node:fs";
import path from "node:path";

export const DATA_DIR = path.resolve(
  process.env.FN_DATA || path.join(process.cwd(), "data"),
);

/* ------------------------------------------------------------------ 响应头 */

/**
 * HSTS：只在真的跑 HTTPS 时开启（standalone.mjs 会在启用 TLS 后调用 setHsts）。
 * 注意 HSTS 是按主机名生效、不区分端口的——一旦下发，同一域名下所有端口都会被
 * 强制走 HTTPS，所以默认不包含 includeSubDomains / preload。
 * 环境变量 FN_HSTS_MAX_AGE=0 可关闭。
 */
let hstsMaxAge = Math.max(0, Number(process.env.FN_HSTS_MAX_AGE || 0) || 0);

export function setHsts(seconds) {
  hstsMaxAge = Math.max(0, Number(seconds) || 0);
}

const BASE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
};

/** 应用页面自身的 CSP（由 standalone.mjs 在返回 HTML 时使用） */
export const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * 卷内文件一律在沙箱里渲染：即使有人在卷里放了带脚本的 SVG / HTML，
 * 直接打开也拿不到脚本执行环境，无法在应用同源里偷数据。
 */
export const FILE_CSP =
  "sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self'; style-src 'unsafe-inline'";

export function applySecurityHeaders(res, csp = "") {
  for (const [key, value] of Object.entries(BASE_HEADERS))
    res.setHeader(key, value);
  if (hstsMaxAge > 0)
    res.setHeader(
      "Strict-Transport-Security",
      `max-age=${hstsMaxAge}`,
    );
  if (csp) res.setHeader("Content-Security-Policy", csp);
}

/* ------------------------------------------------------------------ 审计 */

const AUDIT_MAX_BYTES = 5 * 1024 * 1024;
const AUDIT_KEEP = 3;

function auditFile() {
  return path.join(DATA_DIR, "audit.log");
}

/** 追加一条 JSON Lines 审计记录；写失败不影响主流程。 */
export function audit(event) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = auditFile();
    const line = `${JSON.stringify({ t: new Date().toISOString(), ...event })}\n`;
    try {
      if (fs.statSync(file).size + line.length > AUDIT_MAX_BYTES) {
        for (let i = AUDIT_KEEP - 1; i >= 1; i--) {
          const from = `${file}.${i}`;
          if (fs.existsSync(from)) fs.renameSync(from, `${file}.${i + 1}`);
        }
        fs.renameSync(file, `${file}.1`);
      }
    } catch {
      /* 首次写入还没有文件 */
    }
    fs.appendFileSync(file, line, { mode: 0o600 });
  } catch {
    /* 磁盘满或无权限：忽略 */
  }
}

/** 倒序读取最近 limit 条审计记录，当前文件不够时继续读轮转出来的旧文件。 */
export function readAudit(limit = 200) {
  const want = Math.min(2000, Math.max(1, Number(limit) || 200));
  const out = [];
  const files = [auditFile()];
  for (let i = 1; i <= AUDIT_KEEP; i++) files.push(`${auditFile()}.${i}`);
  for (const file of files) {
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0 && out.length < want; i--) {
      try {
        out.push(JSON.parse(lines[i]));
      } catch {
        /* 跳过损坏行 */
      }
    }
    if (out.length >= want) break;
  }
  return out;
}

/* ------------------------------------------------------------------ 限速 */

const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_ACCOUNT = 5;
const MAX_PER_IP = 20;
const buckets = new Map();

function recent(key, now) {
  const list = (buckets.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (list.length) buckets.set(key, list);
  else buckets.delete(key);
  return list;
}

function prune(now) {
  if (buckets.size < 500) return;
  for (const key of [...buckets.keys()]) recent(key, now);
}

/** 通用闸门：key 在 WINDOW_MS 内最多失败 max 次。 */
export function guard(key, max) {
  const now = Date.now();
  prune(now);
  const list = recent(key, now);
  if (list.length < max) return { allowed: true, retryAfter: 0 };
  return {
    allowed: false,
    retryAfter: Math.ceil((list[0] + WINDOW_MS - now) / 1000),
  };
}

export function noteFailure(key) {
  const now = Date.now();
  const list = buckets.get(key) || [];
  list.push(now);
  buckets.set(key, list);
}

export function clearFailures(key) {
  buckets.delete(key);
}

/**
 * 登录闸门：同一账号 10 分钟内最多错 5 次，同一 IP 最多错 20 次。
 * 超限返回 { allowed:false, retryAfter }（秒）。
 */
export function loginGuard(ip, username) {
  let retryAfter = 0;
  for (const [key, max] of [
    [`ip:${ip}`, MAX_PER_IP],
    [`acct:${String(username || "").toLowerCase()}`, MAX_PER_ACCOUNT],
  ]) {
    const result = guard(key, max);
    if (!result.allowed) retryAfter = Math.max(retryAfter, result.retryAfter);
  }
  return retryAfter > 0
    ? { allowed: false, retryAfter }
    : { allowed: true, retryAfter: 0 };
}

export function noteLoginFailure(ip, username) {
  noteFailure(`ip:${ip}`);
  noteFailure(`acct:${String(username || "").toLowerCase()}`);
}

export function clearLoginFailures(ip, username) {
  clearFailures(`acct:${String(username || "").toLowerCase()}`);
}

/* ------------------------------------------------------------------ 降权 */

/**
 * 容器默认以 root 启动，这里在监听端口之前把进程降到普通用户，
 * 这样即使应用层出现漏洞，攻击者拿到的也只是 uid 1000 的权限。
 *
 * 环境变量：
 *   FN_RUN_UID          目标 uid，默认 1000
 *   FN_RUN_GID          目标 gid，默认与 uid 相同
 *   FN_DROP_PRIVILEGES  设为 0 / false 可关闭降权（仅在卷权限不允许时使用）
 */
export function dropPrivileges() {
  if (typeof process.getuid !== "function" || process.getuid() !== 0)
    return null;
  if (/^(0|false|no|off)$/i.test(String(process.env.FN_DROP_PRIVILEGES ?? "")))
    return null;
  const uid = Number(process.env.FN_RUN_UID ?? 1000);
  const gid = Number(process.env.FN_RUN_GID ?? uid);
  if (!Number.isInteger(uid) || uid <= 0 || !Number.isInteger(gid) || gid < 0)
    return null;
  try {
    process.setgroups([gid]);
    process.setgid(gid);
    process.setuid(uid);
    return { uid, gid };
  } catch (error) {
    console.error(
      `[FnFileDesk] 降权到 uid=${uid} 失败，仍以 root 运行：${error?.message || error}`,
    );
    return null;
  }
}

/* ------------------------------------------------------------------ 客户端 */

const flag = (name) =>
  /^(1|true|yes|on)$/i.test(String(process.env[name] || ""));

/**
 * 代理信任配置：
 *   FN_TRUST_PROXY 未设 / 0   不信任任何转发头
 *   FN_TRUST_PROXY=1          信任所有来源（兼容旧行为）
 *   FN_TRUST_PROXY=<ip,...>   只信任列出的反代地址（推荐）
 */
const TRUST_PROXY_RAW = String(process.env.FN_TRUST_PROXY || "").trim();
const TRUST_PROXY_ALL = /^(1|true|yes|on)$/i.test(TRUST_PROXY_RAW);
const TRUSTED_PROXIES = new Set(
  TRUST_PROXY_RAW.split(",")
    .map((item) => item.trim())
    .filter((item) => item && !/^(1|true|yes|on|0|false|no|off)$/i.test(item)),
);

function normalizeIp(value) {
  const text = String(value || "").trim();
  if (text.startsWith("::ffff:")) return text.slice(7);
  return text;
}

function peerIsTrusted(req) {
  if (!TRUST_PROXY_ALL && !TRUSTED_PROXIES.size) return false;
  if (TRUST_PROXY_ALL) return true;
  return TRUSTED_PROXIES.has(normalizeIp(req.socket?.remoteAddress));
}

/**
 * 取转发链里最靠近客户端的可信地址：
 * 反代通常把真实来源追加在 X-Forwarded-For 末尾，客户端自己伪造的值只会在前面。
 */
function forwardedClientIp(req) {
  const chain = String(req.headers["x-forwarded-for"] || "")
    .split(",")
    .map((item) => normalizeIp(item))
    .filter(Boolean);
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!TRUSTED_PROXIES.has(chain[i])) return chain[i];
  }
  return chain.length ? chain[chain.length - 1] : "";
}

export function clientIp(req) {
  if (peerIsTrusted(req)) {
    const forwarded = forwardedClientIp(req);
    if (forwarded) return forwarded;
  }
  return normalizeIp(req.socket?.remoteAddress) || "unknown";
}

/** 当前请求是否走 HTTPS（用于决定会话 Cookie 要不要加 Secure）。 */
export function isSecureRequest(req) {
  if (flag("FN_SECURE_COOKIE")) return true;
  if (req.socket?.encrypted) return true;
  if (peerIsTrusted(req)) {
    const protos = String(req.headers["x-forwarded-proto"] || "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (protos[protos.length - 1] === "https") return true;
  }
  return false;
}

/**
 * 写接口的同源校验：浏览器跨站发起的 POST 一定带 Origin，
 * 同一 IP 上其他端口的应用 Origin 不同，会被这里挡掉。
 * 没有 Origin 的请求（curl、脚本）放行。
 */
export function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(String(origin)).host === String(req.headers.host || "");
  } catch {
    return false;
  }
}
