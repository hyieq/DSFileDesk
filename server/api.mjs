/**
 * FnFileDesk 服务端：自建账号体系 + 直接读写挂载进来的卷。
 *
 * 环境变量：
 *   FN_MOUNT      卷挂载根目录，默认 /mnt（容器内为 /mnt，宿主机 /vol1 -> /mnt/vol1）
 *   FN_DATA       账号与密钥存放目录，默认 <cwd>/data
 *   FN_TRASH_DAYS 回收站自动清理天数，默认 30；设 0 表示不自动清理
 *   FN_MAX_UPLOAD 单文件上传上限（字节），默认 64GB；0 表示不限制
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { promisify } from "node:util";
import { thumbnail, tools as thumbTools } from "./thumbs.mjs";
import * as album from "./album.mjs";
import {
  applySecurityHeaders,
  audit,
  clearFailures,
  clearLoginFailures,
  clientIp,
  FILE_CSP,
  guard,
  isSecureRequest,
  loginGuard,
  noteFailure,
  noteLoginFailure,
  readAudit,
  sameOrigin,
} from "./security.mjs";

const scryptAsync = promisify(crypto.scrypt);

const MOUNT = path.resolve(process.env.FN_MOUNT || "/mnt");
const DATA_DIR = path.resolve(
  process.env.FN_DATA || path.join(process.cwd(), "data"),
);

const SESSION_COOKIE = "fn_session";
const SESSION_TTL = 60 * 60 * 24 * 30;
const SKIP_NAMES = new Set(["lost+found", "thumb", "mediasrv.transcode"]);
/** 回收站目录名：放在每个卷根下，隐藏（以 . 开头）且与源文件同盘，移动是瞬时的 */
const TRASH_NAME = ".filedesk-trash";
const TRASH_DAYS = Math.max(0, Number(process.env.FN_TRASH_DAYS ?? 30));
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 256;
const USERNAME_RE = /^[\w.-]{2,32}$/;
const ZIP_MAX_FILES = 20000;
/** ZIP 采用非 ZIP64 格式，超过 4GB 的条目/偏移会溢出，明确拒绝而不是输出损坏包 */
const ZIP_MAX_BYTES = 0xffffffff - 1024 * 1024;
/** 单文件上传上限，默认 64GB；设 0 表示不限制。防止畸形/超大请求写满卷 */
function parseByteLimit(raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return value;
}
const MAX_UPLOAD_BYTES = parseByteLimit(
  process.env.FN_MAX_UPLOAD,
  64 * 1024 * 1024 * 1024,
);

/* ------------------------------------------------------------------ 存储 */

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function usersPath() {
  return path.join(DATA_DIR, "users.json");
}

/** 账号表内存缓存：按 mtime + size 失效，省掉每次鉴权都整读+解析。 */
let usersCache = null;

function readUsers() {
  try {
    const stat = fs.statSync(usersPath());
    if (
      usersCache &&
      usersCache.mtimeMs === stat.mtimeMs &&
      usersCache.size === stat.size
    ) {
      return usersCache.list.map((u) => ({ ...u }));
    }
    const list = JSON.parse(fs.readFileSync(usersPath(), "utf8"));
    if (!Array.isArray(list)) return [];
    usersCache = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      list: list.map((u) => ({ ...u })),
    };
    return list;
  } catch {
    return [];
  }
}

function writeUsers(list) {
  ensureDataDir();
  const tmp = `${usersPath()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, usersPath());
  usersCache = null;
}

/** 异步 scrypt：避免一次登录/改密把单线程事件循环卡住几十毫秒 */
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(String(password), salt, 64);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

async function verifyPassword(password, stored) {
  const [scheme, salt, hash] = String(stored || "").split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  if (!expected.length) return false;
  const actual = await scryptAsync(
    String(password),
    Buffer.from(salt, "hex"),
    expected.length,
  );
  return (
    expected.length === actual.length &&
    crypto.timingSafeEqual(expected, actual)
  );
}

const SECRET_MIN_BYTES = 32;
let cachedSecret = null;
function secret() {
  if (cachedSecret) return cachedSecret;
  const file = path.join(DATA_DIR, "secret");
  try {
    const loaded = fs.readFileSync(file);
    if (loaded.length >= SECRET_MIN_BYTES) {
      cachedSecret = loaded;
      return cachedSecret;
    }
    /* 空文件或损坏的密钥会让 HMAC 退化为空密钥，任何人都能伪造会话：重建 */
    console.warn("[FnFileDesk] 签名密钥文件无效，已重新生成，旧会话全部失效");
  } catch {
    /* 首次启动还没有密钥文件 */
  }
  ensureDataDir();
  cachedSecret = crypto.randomBytes(32);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, cachedSecret, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return cachedSecret;
}

function sign(value) {
  return crypto
    .createHmac("sha256", secret())
    .update(value)
    .digest("base64url");
}

function issueToken(name, version = 0) {
  const payload = Buffer.from(
    JSON.stringify({
      u: name,
      v: version,
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL,
    }),
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function readToken(token) {
  const [payload, signature] = String(token || "").split(".");
  if (!payload || !signature) return null;
  const expected = sign(payload);
  if (
    expected.length !== signature.length ||
    !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
  )
    return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (!data?.u || Number(data.exp) * 1000 < Date.now()) return null;
    return { name: String(data.u), version: Number(data.v) || 0 };
  } catch {
    return null;
  }
}

/** 轮换签名密钥：所有已签发的令牌立即失效。 */
function rotateSecret() {
  ensureDataDir();
  const file = path.join(DATA_DIR, "secret");
  cachedSecret = crypto.randomBytes(32);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, cachedSecret, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * 启动自检：空/损坏的 secret 必须立刻重建，不能等到第一次签发令牌才发现。
 * 由 standalone.mjs 在降权之后调用（这样新建的密钥文件属主是运行用户，而不是 root）。
 * 不在模块顶层调用：构建工具（vite.config 导入 vite-plugin → api.mjs）不应该有文件系统副作用。
 */
export function initSecret() {
  return secret();
}

/** 递增某个账号的会话版本号，使它此前签发的所有令牌失效。 */
function bumpSession(username) {
  const users = readUsers();
  const index = users.findIndex((u) => u.username === username);
  if (index < 0) return 0;
  const next = (Number(users[index].sv) || 0) + 1;
  users[index] = { ...users[index], sv: next };
  writeUsers(users);
  return next;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    try {
      out[key] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      /* 畸形 Cookie 直接忽略，不能让一个坏值把请求打挂 */
    }
  }
  return out;
}

function currentUser(req) {
  const token = readToken(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
  if (!token) return null;
  const user = readUsers().find((u) => u.username === token.name);
  if (!user) return null;
  // 会话版本号对不上：改过密码、被管理员删除或点过「退出全部设备」
  if ((Number(user.sv) || 0) !== token.version) return null;
  return user;
}

function sessionCookie(value, maxAge = SESSION_TTL, secure = false) {
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

/* -------------------------------------------------------------- 挂载目录 */

function isVisibleName(name) {
  return (
    !name.startsWith(".") && !name.startsWith("@") && !SKIP_NAMES.has(name)
  );
}

let mountRealCache = null;
function mountReal() {
  if (!mountRealCache) mountRealCache = fs.realpathSync(MOUNT);
  return mountRealCache;
}

function isInsideMount(real) {
  const base = mountReal();
  return real === base || real.startsWith(base + path.sep);
}

/**
 * 校验路径落在挂载点内并返回真实路径。
 *
 * 目标不存在时不能直接「放行」：路径中间的某个祖先可能是挂载外的符号链接，
 * 那样 mkdir/upload 会写到卷外。这里找到最深的已存在祖先做 realpath，
 * 再把它与剩余片段拼起来确认结果仍在挂载点内。
 */
function insideMount(abs) {
  const base = mountReal();
  let probe = abs;
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync(probe);
      if (!isInsideMount(real)) return null;
      const joined = tail.length ? path.join(real, ...tail.reverse()) : real;
      return isInsideMount(joined) ? joined : null;
    } catch {
      /* 目标还不存在（或权限不足）：退回父目录继续找已存在的祖先 */
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      tail.push(path.basename(probe));
      probe = parent;
    }
  }
}

function resolvePath(input) {
  const raw = String(input || "/");
  if (!raw.startsWith("/")) throw new Error("非法路径");
  const abs = path.resolve(MOUNT, "." + raw);
  if (abs !== MOUNT && !abs.startsWith(MOUNT + path.sep))
    throw new Error("非法的路径访问");
  const safe = insideMount(abs);
  if (!safe) throw new Error("非法的路径访问");
  return safe;
}

/** 沿路径逐级 lstat，禁止借中间目录的符号链接把读写带出挂载点。 */
function assertNoSymlinkTraversal(abs) {
  /* realpath 之后路径可能是以 mountReal 为前缀的，两种前缀都要能剥离 */
  let rel = path.relative(MOUNT, abs);
  if (rel.startsWith("..")) {
    const real = mountReal();
    rel = path.relative(real, abs);
  }
  if (!rel || rel.startsWith("..")) return;
  let current = MOUNT;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return; // 剩余片段还不存在，创建时不会经过符号链接
    }
    if (stat.isSymbolicLink()) throw new Error("路径中包含符号链接，已拒绝访问");
  }
}

const BAD_NAME = /[/\\\u0000-\u001f]/;

/** 新建 / 重命名 / 上传的文件名：不允许路径穿越、分隔符、控制字符和隐藏目录名。 */
export function assertSafeName(name) {
  const value = String(name ?? "");
  if (!value) throw new Error("请输入名称");
  if (value.length > 255) throw new Error("名称不能超过 255 个字符");
  if (BAD_NAME.test(value)) throw new Error("名称不能包含路径分隔符或控制字符");
  if (value === "." || value === "..") throw new Error("名称无效");
  if (value.startsWith(".") || value.startsWith("@"))
    throw new Error("名称不能以点或 @ 开头");
  if (/[. ]$/.test(value)) throw new Error("名称不能以空格或点结尾");
  if (SKIP_NAMES.has(value)) throw new Error("该名称被系统保留");
  return value;
}

/** 把用户给的名字拼到已校验的目录后面，并再确认一次结果没有跳出挂载点。 */
export function safeJoin(base, name) {
  const abs = path.join(base, assertSafeName(name));
  if (abs !== MOUNT && !abs.startsWith(MOUNT + path.sep))
    throw new Error("非法的路径访问");
  assertNoSymlinkTraversal(abs);
  return abs;
}

function displayPath(abs) {
  const rel = path
    .relative(MOUNT, abs)
    .split(path.sep)
    .filter(Boolean)
    .join("/");
  return rel ? `/${rel}` : "/";
}

/* ------------------------------------------------------------------ 目录 */

function entryType(name) {
  const ext = name.split(".").pop()?.toLowerCase();
  return ext && ext !== name ? ext : "file";
}

async function toEntry(abs, target) {
  const stat = await fsp.lstat(abs);
  const isdir = stat.isDirectory();
  return {
    name: path.basename(abs),
    path: target,
    isdir,
    additional: {
      size: isdir ? 0 : stat.size,
      time: { mtime: Math.floor(stat.mtimeMs / 1000) },
      type: isdir ? "dir" : entryType(path.basename(abs)),
    },
  };
}

const nameCollator = new Intl.Collator("zh-CN", {
  numeric: true,
  sensitivity: "base",
});
const LIST_CONCURRENCY = 32;

async function listDir(input) {
  const target = String(input || "/");
  const abs = target === "/" ? MOUNT : resolvePath(target);
  if (insideTrash(abs)) throw new Error("回收站内的项目请在回收站里管理");
  if (target !== "/") assertNoSymlinkTraversal(abs);
  const items = (await fsp.readdir(abs, { withFileTypes: true })).filter(
    (item) =>
      isVisibleName(item.name) &&
      !item.name.startsWith(".~#") &&
      (item.isDirectory() || item.isFile() || item.isSymbolicLink()),
  );
  // 大目录逐个 await 会让 1000 个条目排成一条 I/O 队列，这里限并发批量读取属性。
  const entries = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      const childAbs = path.join(abs, items[index].name);
      try {
        entries[index] = await toEntry(childAbs, displayPath(childAbs));
      } catch {
        // 权限不足或已删除，跳过
        entries[index] = null;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(LIST_CONCURRENCY, items.length) }, worker),
  );
  return entries
    .filter((entry) => entry !== null)
    .sort((a, b) => nameCollator.compare(a.name, b.name));
}

/* ------------------------------------------------------------------ 回收站 */

function trashIndexFile() {
  return path.join(DATA_DIR, "trash.json");
}

function readTrash() {
  try {
    const list = JSON.parse(fs.readFileSync(trashIndexFile(), "utf8"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function writeTrash(list) {
  ensureDataDir();
  const file = trashIndexFile();
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(list, null, 2), {
    mode: 0o600,
  });
  fs.renameSync(`${file}.tmp`, file);
}

/* 回收站索引的读写串行化，避免并发删除互相覆盖 */
let trashChain = Promise.resolve();
function withTrashLock(fn) {
  const run = trashChain.then(fn, fn);
  trashChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** 所在卷的根目录（挂载点下第一层），回收站就建在这里。 */
function volumeRootOf(abs) {
  const rel = path.relative(MOUNT, abs);
  if (!rel || rel.startsWith("..")) throw new Error("非法的路径访问");
  return path.join(MOUNT, rel.split(path.sep)[0]);
}

function assertDeletable(abs) {
  if (abs === MOUNT) throw new Error("不能删除挂载根目录");
  if (path.dirname(abs) === MOUNT)
    throw new Error("不能删除整个卷，请到 fnOS 存储管理里操作");
  const trashDir = path.join(volumeRootOf(abs), TRASH_NAME);
  if (abs === trashDir || abs.startsWith(trashDir + path.sep))
    throw new Error("回收站内的项目请在回收站里清理");
}

async function moveToTrash(abs, user) {
  const stat = await fsp.lstat(abs);
  const trashDir = path.join(volumeRootOf(abs), TRASH_NAME);
  await fsp.mkdir(trashDir, { recursive: true });
  const id = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  const stored = path.join(trashDir, id);
  try {
    await fsp.rename(abs, stored);
  } catch (error) {
    if (error?.code !== "EXDEV") throw error;
    await fsp.cp(abs, stored, {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
    await fsp.rm(abs, { recursive: true, force: true });
  }
  return {
    id,
    name: path.basename(abs),
    original: displayPath(abs),
    stored: displayPath(stored),
    isdir: stat.isDirectory(),
    size: stat.isDirectory() ? 0 : stat.size,
    deletedAt: Date.now(),
    deletedBy: user.username,
  };
}

/** 回收站记录里的 stored 字段（形如 /vol1/.filedesk-trash/xxx）换算成绝对路径。 */
function storedPath(record) {
  const stored = String(record?.stored || "");
  if (!stored.startsWith("/")) return null;
  const abs = path.resolve(MOUNT, "." + stored);
  return abs.startsWith(MOUNT + path.sep) ? abs : null;
}

function canManageTrash(record, user) {
  return record.deletedBy === user.username || !!user.admin;
}

async function listTrash(user) {
  const all = await withTrashLock(async () => {
    const records = readTrash();
    const checks = await Promise.all(
      records.map(async (record) => {
        const abs = storedPath(record);
        if (!abs) return { record, alive: false };
        try {
          await fsp.access(abs);
          return { record, alive: true };
        } catch {
          return { record, alive: false };
        }
      }),
    );
    const alive = checks.filter((item) => item.alive).map((item) => item.record);
    if (alive.length !== records.length) writeTrash(alive);
    return alive;
  });
  return all
    .map((record) => ({ ...record, canManage: canManageTrash(record, user) }))
    .sort((a, b) => b.deletedAt - a.deletedAt);
}

async function restoreFromTrash(id, user) {
  return withTrashLock(async () => {
    const all = readTrash();
    const record = all.find((r) => r.id === id);
    if (!record) throw new Error("回收站里没有这个项目");
    if (!canManageTrash(record, user)) {
      const error = new Error("只能还原自己删除的项目");
      error.status = 403;
      throw error;
    }
    const stored = storedPath(record);
    if (!stored || !fs.existsSync(stored)) throw new Error("回收站数据已丢失");
    const abs = resolvePath(record.original);
    if (fs.existsSync(abs))
      throw new Error("原位置已存在同名项目，请先改名或移走");
    const parentAbs = path.dirname(abs);
    await fsp.mkdir(parentAbs, { recursive: true });
    if (!insideMount(parentAbs)) throw new Error("非法的路径访问");
    try {
      await fsp.rename(stored, abs);
    } catch (error) {
      if (error?.code !== "EXDEV") throw error;
      await fsp.cp(stored, abs, {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
      await fsp.rm(stored, { recursive: true, force: true });
    }
    writeTrash(all.filter((r) => r.id !== id));
    return record;
  });
}

async function purgeTrash(ids, all, user) {
  return withTrashLock(async () => {
    const records = readTrash();
    const targets = all ? records : records.filter((r) => ids.includes(r.id));
    if (!targets.length) throw new Error("回收站里没有可清理的项目");
    if (all && !user.admin) {
      const error = new Error("只有管理员可以清空回收站");
      error.status = 403;
      throw error;
    }
    for (const record of targets) {
      if (!canManageTrash(record, user)) {
        const error = new Error("只能清理自己删除的项目");
        error.status = 403;
        throw error;
      }
    }
    const removed = new Set(targets.map((r) => r.id));
    for (const record of targets) {
      const stored = storedPath(record);
      if (!stored) continue;
      await fsp.rm(stored, { recursive: true, force: true });
    }
    writeTrash(records.filter((r) => !removed.has(r.id)));
    return targets.map((r) => r.name);
  });
}

let lastSweep = 0;
/** 回收站清理最多每 10 分钟跑一次。 */
async function maybeSweepTrash() {
  const now = Date.now();
  if (now - lastSweep < 10 * 60 * 1000) return;
  lastSweep = now;
  await sweepTrash().catch(() => {});
}

/** 清理超过保留期的回收站项目。 */
async function sweepTrash() {
  if (!TRASH_DAYS) return;
  const deadline = Date.now() - TRASH_DAYS * 24 * 60 * 60 * 1000;
  await withTrashLock(async () => {
    const records = readTrash();
    const expired = records.filter((r) => Number(r.deletedAt) < deadline);
    if (!expired.length) return;
    for (const record of expired) {
      const stored = storedPath(record);
      if (!stored) continue;
      await fsp.rm(stored, { recursive: true, force: true }).catch(() => {});
    }
    writeTrash(records.filter((r) => !expired.includes(r)));
    audit({ action: "trash:sweep", removed: expired.length });
  });
}

/* -------------------------------------------------------------- 下载票据 */

/**
 * 一次性下载票据：浏览器先用 POST 提交路径列表换 ticket，再用 GET 导航下载。
 * 票据 60 秒有效、用后即焚，绑定发起用户；只存内存，重启即失效。
 */
const downloadTickets = new Map();
const DOWNLOAD_TICKET_TTL = 60_000;

function pruneDownloadTickets(now) {
  for (const [id, ticket] of downloadTickets) {
    if (ticket.expiresAt <= now) downloadTickets.delete(id);
  }
}

function createDownloadTicket(username, paths, name) {
  const now = Date.now();
  pruneDownloadTickets(now);
  const id = crypto.randomBytes(18).toString("base64url");
  downloadTickets.set(id, {
    username,
    paths: paths.slice(0, 500),
    name,
    expiresAt: now + DOWNLOAD_TICKET_TTL,
  });
  return { id, name };
}

function takeDownloadTicket(id, username) {
  const ticket = downloadTickets.get(String(id || ""));
  if (!ticket) return null;
  downloadTickets.delete(String(id || ""));
  if (ticket.expiresAt <= Date.now()) return null;
  if (ticket.username !== username) return null;
  return ticket;
}

/* ------------------------------------------------------------------ 写操作 */

/** 路径是否落在任意卷的回收站目录里。 */
function insideTrash(abs) {
  const rel = path.relative(MOUNT, abs);
  if (!rel || rel.startsWith("..")) return false;
  return rel.split(path.sep).includes(TRASH_NAME);
}

/** 挂载根与整个卷不允许被当作操作对象（重命名/移动/复制/删除）。 */
function assertNotVolumeRoot(abs) {
  if (abs === MOUNT) throw new Error("不能操作挂载根目录");
  if (path.dirname(abs) === MOUNT)
    throw new Error("不能操作整个卷，请到 fnOS 存储管理里操作");
}

/** dest 是否等于 base 或位于 base 目录之内（防止把目录复制/移动进自身）。 */
function isSameOrInside(dest, base) {
  return dest === base || dest.startsWith(base + path.sep);
}

async function operate({ action, paths, destination, name, permanent }, user) {
  const rawPaths = Array.isArray(paths) ? paths : [];
  if (rawPaths.length > 200) throw new Error("一次操作的项目过多");
  const list = rawPaths.map((p) => ({ posix: p, abs: resolvePath(p) }));
  const dest = destination ? resolvePath(destination) : null;
  if (dest) assertNoSymlinkTraversal(dest);
  switch (action) {
    case "mkdir": {
      if (!dest) throw new Error("缺少目标目录");
      if (insideTrash(dest)) throw new Error("不能往回收站目录里创建项目");
      const abs = safeJoin(dest, name);
      await fsp.mkdir(abs);
      return null;
    }
    case "rename": {
      if (list.length !== 1) throw new Error("一次只能重命名一个项目");
      const from = list[0].abs;
      assertNotVolumeRoot(from);
      if (insideTrash(from)) throw new Error("回收站内的项目请在回收站里操作");
      assertNoSymlinkTraversal(from);
      const to = safeJoin(path.dirname(from), name);
      if (fs.existsSync(to)) throw new Error("同名项目已存在");
      await fsp.rename(from, to);
      return null;
    }
    case "delete": {
      if (!list.length) throw new Error("没有选中项目");
      for (const item of list) {
        assertDeletable(item.abs);
        assertNoSymlinkTraversal(item.abs);
      }
      if (permanent) {
        if (!user?.admin) {
          const error = new Error("只有管理员可以彻底删除");
          error.status = 403;
          throw error;
        }
        for (const item of list)
          await fsp.rm(item.abs, { recursive: true, force: true });
        return { permanent: true, count: list.length };
      }
      const records = await withTrashLock(async () => {
        const moved = [];
        for (const item of list) moved.push(await moveToTrash(item.abs, user));
        writeTrash([...readTrash(), ...moved]);
        return moved;
      });
      return { trashed: records.map((r) => r.id), count: records.length };
    }
    case "copy":
    case "move": {
      if (!list.length) throw new Error("没有选中项目");
      if (!dest) throw new Error("缺少目标目录");
      if (insideTrash(dest)) throw new Error("不能把项目移动或复制到回收站目录");
      for (const item of list) {
        assertNotVolumeRoot(item.abs);
        if (insideTrash(item.abs))
          throw new Error("回收站内的项目请在回收站里操作");
        assertNoSymlinkTraversal(item.abs);
        if (isSameOrInside(dest, item.abs))
          throw new Error("不能把目录移动或复制到它自身里面");
      }
      /* 先做一轮目标校验：任何一个目标已存在就整体拒绝，避免复制到一半才失败 */
      const planned = list
        .map((item) => ({ from: item.abs, to: path.join(dest, path.basename(item.abs)) }))
        .filter((pair) => pair.to !== pair.from);
      for (const pair of planned) {
        if (fs.existsSync(pair.to))
          throw new Error(`目标位置已存在同名项目：${path.basename(pair.to)}`);
      }
      await fsp.mkdir(dest, { recursive: true });
      for (const pair of planned) {
        if (action === "move") await fsp.rename(pair.from, pair.to);
        else
          await fsp.cp(pair.from, pair.to, {
            recursive: true,
            force: false,
            errorOnExist: true,
          });
      }
      return null;
    }
    case "share":
      throw new Error(
        "本地挂载模式不支持外链分享，请直接在 fnOS 文件管理里创建分享链接。",
      );
    default:
      throw new Error("未知操作：" + action);
  }
}

/* ------------------------------------------------------------------ 上传 */

async function upload(req, target) {
  let rawName = "";
  try {
    rawName = decodeURIComponent(String(req.headers["x-fn-name"] || ""));
  } catch {
    throw new Error("非法文件名");
  }
  const name = assertSafeName(rawName);
  const dir = resolvePath(target);
  assertNoSymlinkTraversal(dir);
  if (insideTrash(dir)) throw new Error("不能上传到回收站目录");
  await fsp.mkdir(dir, { recursive: true });
  const finalPath = safeJoin(dir, name);
  const tempPath = path.join(
    dir,
    `.upload-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    /* pipeline 同时接管 req 的 aborted/error/close 与写流错误：
       客户端中途断开时会把不完整的临时文件清掉，不会误 rename 成正式文件 */
    let received = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (MAX_UPLOAD_BYTES && received > MAX_UPLOAD_BYTES) {
          const error = new Error("文件超过上传大小限制");
          error.status = 413;
          callback(error);
          return;
        }
        callback(null, chunk);
      },
    });
    await pipeline(req, limiter, fs.createWriteStream(tempPath));
    await fsp.rename(tempPath, finalPath);
  } catch (error) {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
  const mtime = Number(req.headers["x-fn-mtime"] || 0);
  if (Number.isFinite(mtime) && mtime > 0) {
    const date = new Date(mtime * 1000);
    if (!Number.isNaN(date.getTime()))
      await fsp.utimes(finalPath, date, date).catch(() => {});
  }
  return { name, size: (await fsp.stat(finalPath)).size };
}

/* -------------------------------------------------------------- 下载 / ZIP */

/* Node 20.15+/22 自带原生 crc32，没有时退回表驱动实现（不要用旧的纯 JS 逐字节循环当主路径） */
const nativeCrc32 =
  typeof zlib.crc32 === "function" ? zlib.crc32 : null;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32Fallback(buffer, previous = 0) {
  let crc = previous ^ -1;
  for (let i = 0; i < buffer.length; i++)
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function crc32(buffer, previous = 0) {
  if (nativeCrc32) return nativeCrc32(buffer, previous);
  return crc32Fallback(buffer, previous);
}

function dosTime(date) {
  const time =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() / 2) & 0x1f);
  const day =
    (((date.getFullYear() - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { time, day };
}

async function collectFiles(abs, prefix, out, depth = 0) {
  if (depth > 32) return;
  const stat = await fsp.lstat(abs);
  if (stat.isDirectory()) {
    const items = await fsp.readdir(abs, { withFileTypes: true });
    for (const item of items) {
      /* 隐藏目录（回收站、上传临时文件）与系统目录不打进 ZIP */
      if (!isVisibleName(item.name) || item.name.startsWith(".upload-")) continue;
      await collectFiles(
        path.join(abs, item.name),
        `${prefix}${item.name}/`,
        out,
        depth + 1,
      );
    }
  } else if (stat.isFile()) {
    out.push({
      abs,
      name: prefix.replace(/\/$/, ""),
      size: stat.size,
      mtime: stat.mtime,
    });
  }
}

function writeU16(value) {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value & 0xffff);
  return buffer;
}

function writeU32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value >>> 0);
  return buffer;
}

async function sendZip(res, paths, downloadName = "") {
  const files = [];
  for (const item of paths) {
    const abs = resolvePath(item);
    assertNoSymlinkTraversal(abs);
    if (insideTrash(abs)) throw new Error("回收站内的项目请在回收站里操作");
    const stat = await fsp.lstat(abs);
    const name = path.basename(abs);
    if (stat.isDirectory()) await collectFiles(abs, `${name}/`, files);
    else files.push({ abs, name, size: stat.size, mtime: stat.mtime });
  }
  if (!files.length) throw new Error("没有可下载的文件");
  if (files.length > ZIP_MAX_FILES)
    throw new Error(`文件太多（${files.length} 个），请分批下载`);
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > ZIP_MAX_BYTES)
    throw new Error("打包内容超过 4GB，请分批下载");
  for (const file of files) {
    if (file.size > 0xffffffff) throw new Error("单个文件超过 4GB，请单独下载");
  }

  const stamp = new Date();
  const { time, day } = dosTime(stamp);
  const central = [];
  let offset = 0;
  const zipName = downloadName || `filedesk-${stamp.toISOString().slice(0, 10)}.zip`;
  /* 0x0808：UTF-8 名称 + 流式尾部 data descriptor（general purpose bit 3） */
  const FLAGS = 0x0808;

  res.writeHead(200, {
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${encodeURIComponent(zipName)}"; filename*=UTF-8''${encodeURIComponent(zipName)}`,
    "Cache-Control": "no-store",
  });

  /* 客户端提前断开：标记后停止读下一批文件，避免白读磁盘 */
  let closed = false;
  res.on("close", () => {
    closed = true;
  });

  for (const file of files) {
    if (closed) return;
    /* 文件在扫描后被删或大小变了：无法再写一致的本地头，明确终止流而不是产出坏包 */
    let stat;
    try {
      stat = await fsp.lstat(file.abs);
    } catch {
      throw new Error(`打包过程中文件已消失：${file.name}`);
    }
    if (!stat.isFile()) throw new Error(`打包过程中文件类型已变化：${file.name}`);
    if (stat.size !== file.size)
      throw new Error(`打包过程中文件被修改：${file.name}`);

    const nameBuffer = Buffer.from(file.name, "utf8");
    const header = Buffer.concat([
      writeU32(0x04034b50),
      writeU16(20),
      writeU16(FLAGS),
      writeU16(0), // 存储方式，不压缩
      writeU16(time),
      writeU16(day),
      writeU32(0),
      writeU32(0),
      writeU32(0),
      writeU16(nameBuffer.length),
      writeU16(0),
      nameBuffer,
    ]);
    res.write(header);

    let crc = 0;
    let written = 0;
    /* 手动背压 + pipeline 的 error/close 传播：客户端断开时 readStream 会被销毁，不会泄漏 fd */
    await pipeline(
      fs.createReadStream(file.abs),
      async function* (source) {
        for await (const chunk of source) {
          if (closed) return;
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          crc = crc32(buffer, crc);
          written += buffer.length;
          if (!res.write(buffer)) {
            await new Promise((resolve) => {
              const done = () => {
                res.removeListener("drain", done);
                res.removeListener("close", done);
                res.removeListener("error", done);
                resolve();
              };
              res.once("drain", done);
              res.once("close", done);
              res.once("error", done);
            });
          }
        }
      },
    );
    if (closed) return;

    const descriptor = Buffer.concat([
      writeU32(0x08074b50),
      writeU32(crc),
      writeU32(written),
      writeU32(written),
    ]);
    res.write(descriptor);

    central.push(
      Buffer.concat([
        writeU32(0x02014b50),
        writeU16(20),
        writeU16(20),
        writeU16(FLAGS),
        writeU16(0),
        writeU16(time),
        writeU16(day),
        writeU32(crc),
        writeU32(written),
        writeU32(written),
        writeU16(nameBuffer.length),
        writeU16(0),
        writeU16(0),
        writeU16(0),
        writeU16(0),
        writeU32(0),
        writeU32(offset),
        nameBuffer,
      ]),
    );
    offset += header.length + written + descriptor.length;
    if (offset > ZIP_MAX_BYTES) throw new Error("打包内容超过 4GB，请分批下载");
  }

  const centralBuffer = Buffer.concat(central);
  res.write(centralBuffer);
  res.write(
    Buffer.concat([
      writeU32(0x06054b50),
      writeU16(0),
      writeU16(0),
      writeU16(files.length),
      writeU16(files.length),
      writeU32(centralBuffer.length),
      writeU32(offset),
      writeU16(0),
    ]),
  );
  res.end();
}

/* -------------------------------------------------------------- 原始文件流 */

const MIME = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  flac: "audio/flac",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  json: "application/json; charset=utf-8",
  zip: "application/zip",
};

/** 这些类型一旦被浏览器当成文档打开就可能执行脚本，一律强制下载 */
const NEVER_INLINE = new Set([
  "html",
  "htm",
  "xhtml",
  "xml",
  "xsl",
  "xslt",
  "js",
  "mjs",
  "cjs",
  "swf",
]);

function mimeOf(name) {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  if (NEVER_INLINE.has(ext)) return "application/octet-stream";
  return MIME[ext] || "application/octet-stream";
}

/**
 * 解析单段 Range 请求头。
 * 支持 bytes=a-b、bytes=a-、bytes=-n（末尾 n 字节）；多段或格式不合法返回 null（回退 200 整包）。
 * 返回 { start, end } 或 { unsatisfiable: true }。
 */
function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { unsatisfiable: true };
  let start;
  let end;
  if (!rawStart) {
    /* bytes=-n：最后 n 个字节 */
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { unsatisfiable: true };
    if (size === 0) return { unsatisfiable: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start > end || start >= size || start < 0) return { unsatisfiable: true };
  end = Math.min(end, size - 1);
  return { start, end };
}

async function pipeFile(res, abs, options) {
  try {
    await pipeline(fs.createReadStream(abs, options), res);
  } catch (error) {
    /* 客户端断开（ERR_STREAM_PREMATURE_CLOSE）是常态，不当作错误记录 */
    if (error?.code !== "ERR_STREAM_PREMATURE_CLOSE" && error?.code !== "ECONNRESET") {
      console.warn(`[FnFileDesk] 文件流中断: ${String(error?.message || error)}`);
    }
    if (!res.writableEnded) res.end();
  }
}

function sendFile(
  req,
  res,
  abs,
  { download = false, type = "", immutable = false, inline = false } = {},
) {
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new Error("不是文件");
  const name = path.basename(abs);
  const ext = name.split(".").pop()?.toLowerCase() || "";
  const etag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
  const headers = {
    "Content-Type": type || mimeOf(name),
    /* inline 预览（PDF）交给浏览器内置阅读器：不加 sandbox CSP，否则阅读器被拦 */
    ...(inline ? {} : { "Content-Security-Policy": FILE_CSP }),
    "Accept-Ranges": "bytes",
    "Cache-Control": immutable
      ? "private, max-age=31536000, immutable"
      : "private, max-age=0, must-revalidate",
    ETag: etag,
    "Last-Modified": stat.mtime.toUTCString(),
  };
  const disposition = download
    ? "attachment"
    : inline
      ? "inline"
      : !type && NEVER_INLINE.has(ext)
        ? "attachment"
        : "";
  if (disposition)
    headers["Content-Disposition"] =
      `${disposition}; filename="${encodeURIComponent(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`;

  /* 协商缓存：文件没变就回 304，避免重复下载整张大图/视频 */
  const inm = req.headers["if-none-match"];
  if (inm && inm === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const ims = req.headers["if-modified-since"];
  if (!inm && ims) {
    const since = Date.parse(String(ims));
    if (Number.isFinite(since) && Math.floor(stat.mtimeMs / 1000) * 1000 <= since) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }

  const range = parseRange(req.headers.range, stat.size);
  if (range?.unsatisfiable) {
    res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
    res.end();
    return;
  }
  if (range) {
    const { start, end } = range;
    res.writeHead(206, {
      ...headers,
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
      "Content-Length": end - start + 1,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    void pipeFile(res, abs, { start, end });
    return;
  }
  res.writeHead(200, { ...headers, "Content-Length": stat.size });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  void pipeFile(res, abs);
}

/* ------------------------------------------------------------------ HTTP */

/** 不把服务器上的绝对路径回显给前端。 */
function publicError(error) {
  return String(error?.message || error)
    .split(MOUNT)
    .join("<挂载点>")
    .split(DATA_DIR)
    .join("<数据目录>");
}

/** 用户不存在时也跑一遍 scrypt，避免用响应时间枚举用户名。启动后异步生成，未就绪时用固定格式占位。 */
let dummyHash = `scrypt$${"00".repeat(16)}$${"00".repeat(64)}`;
void hashPassword(crypto.randomBytes(16).toString("hex")).then((value) => {
  dummyHash = value;
});

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** 每个请求最多解析一次 JSON 体；失败后后续调用直接拒绝，避免重复监听。 */
function readJson(req) {
  if (!req.__jsonPromise) {
    req.__jsonPromise = new Promise((resolve, reject) => {
      let size = 0;
      let settled = false;
      const chunks = [];
      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      req.on("data", (chunk) => {
        if (settled) return;
        size += chunk.length;
        if (size > 2 * 1024 * 1024) {
          const error = new Error("请求体过大");
          error.status = 413;
          fail(error);
          /* 排空剩余数据而不是 destroy：上层还要把 413 回给客户端 */
          req.resume();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (settled) return;
        settled = true;
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(new Error("请求格式错误"));
        }
      });
      req.on("error", fail);
      req.on("aborted", () => fail(new Error("请求被中断")));
    });
  }
  return req.__jsonPromise;
}

function publicUser(user) {
  return {
    username: user.username,
    name: user.name || user.username,
    admin: !!user.admin,
  };
}

function requireUser(req) {
  const user = currentUser(req);
  if (!user) {
    const error = new Error("请先登录");
    error.status = 401;
    throw error;
  }
  return user;
}

function requireAdmin(req) {
  const user = requireUser(req);
  if (!user.admin) {
    const error = new Error("需要管理员权限");
    error.status = 403;
    throw error;
  }
  return user;
}

export async function handle(req, res) {
  applySecurityHeaders(res);
  const ip = clientIp(req);
  const method = req.method || "GET";
  const secure = isSecureRequest(req);
  let route = "";
  let user = null;
  let context = {};
  const log = (action, extra = {}) =>
    audit({ ip, user: user?.username || "-", action, ...context, ...extra });

  try {
    const url = new URL(req.url, "http://localhost");
    route = url.pathname;

    /* 写接口只接受同源请求：同 IP 上其他端口的应用属于同站，SameSite 拦不住 */
    if (method !== "GET" && method !== "HEAD" && !sameOrigin(req)) {
      const error = new Error("跨站请求被拒绝");
      error.status = 403;
      throw error;
    }

    /* ---- 认证 ---- */
    if (route === "/api/auth/me" && method === "GET") {
      const me = currentUser(req);
      return json(res, 200, {
        ok: true,
        result: {
          user: me ? publicUser(me) : null,
          needsSetup: readUsers().length === 0,
          users: me?.admin ? readUsers().map(publicUser) : undefined,
        },
      });
    }

    if (route === "/api/auth/setup" && method === "POST") {
      const body = await readJson(req);
      if (readUsers().length) throw new Error("管理员已存在，请直接登录");
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      if (!USERNAME_RE.test(username))
        throw new Error("用户名需为 2-32 位字母、数字、点或下划线");
      if (password.length < MIN_PASSWORD)
        throw new Error(`密码至少 ${MIN_PASSWORD} 位`);
      if (password.length > MAX_PASSWORD)
        throw new Error(`密码不能超过 ${MAX_PASSWORD} 位`);
      const passwordHash = await hashPassword(password);
      /* 异步 scrypt 期间可能有并发初始化请求，写入前再确认一次 */
      if (readUsers().length) throw new Error("管理员已存在，请直接登录");
      writeUsers([
        {
          username,
          name: username,
          admin: true,
          password: passwordHash,
          sv: 0,
          created: Date.now(),
        },
      ]);
      user = { username, admin: true };
      res.setHeader(
        "Set-Cookie",
        sessionCookie(issueToken(username, 0), SESSION_TTL, secure),
      );
      log("auth:setup", { result: "ok" });
      return json(res, 200, {
        ok: true,
        result: { user: { username, name: username, admin: true } },
      });
    }

    if (route === "/api/auth/login" && method === "POST") {
      const body = await readJson(req);
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      if (password.length > MAX_PASSWORD) throw new Error("用户名或密码错误");
      const gate = loginGuard(ip, username);
      if (!gate.allowed) {
        res.setHeader("Retry-After", String(gate.retryAfter));
        log("auth:login", {
          result: "throttled",
          retryAfter: gate.retryAfter,
        });
        const error = new Error(
          `尝试次数过多，请 ${Math.max(1, Math.ceil(gate.retryAfter / 60))} 分钟后再试`,
        );
        error.status = 429;
        throw error;
      }
      const found = readUsers().find((u) => u.username === username);
      const ok = await verifyPassword(password, found?.password || dummyHash);
      if (!found || !ok) {
        noteLoginFailure(ip, username);
        log("auth:login", { result: "fail", username });
        throw new Error("用户名或密码错误");
      }
      clearLoginFailures(ip, username);
      user = found;
      res.setHeader(
        "Set-Cookie",
        sessionCookie(
          issueToken(found.username, Number(found.sv) || 0),
          SESSION_TTL,
          secure,
        ),
      );
      log("auth:login", { result: "ok" });
      return json(res, 200, { ok: true, result: { user: publicUser(found) } });
    }

    if (route === "/api/auth/logout" && method === "POST") {
      user = currentUser(req);
      res.setHeader("Set-Cookie", sessionCookie("", 0, secure));
      log("auth:logout");
      return json(res, 200, { ok: true, result: null });
    }

    /* 退出全部设备：递增会话版本号，此前的令牌全部作废 */
    if (route === "/api/auth/logout-all" && method === "POST") {
      user = requireUser(req);
      const version = bumpSession(user.username);
      res.setHeader("Set-Cookie", sessionCookie("", 0, secure));
      log("auth:logout-all", { version });
      return json(res, 200, { ok: true, result: null });
    }

    /* 轮换签名密钥：所有账号的登录状态立即失效，需要重新登录 */
    if (route === "/api/auth/rotate-secret" && method === "POST") {
      user = requireAdmin(req);
      rotateSecret();
      res.setHeader(
        "Set-Cookie",
        sessionCookie(
          issueToken(user.username, Number(user.sv) || 0),
          SESSION_TTL,
          secure,
        ),
      );
      log("auth:rotate-secret");
      return json(res, 200, { ok: true, result: null });
    }

    if (route === "/api/auth/password" && method === "POST") {
      user = requireUser(req);
      const body = await readJson(req);
      const current = String(body.current || "");
      const next = String(body.next || "");
      if (current.length > MAX_PASSWORD || next.length > MAX_PASSWORD)
        throw new Error("密码长度超出限制");
      /* 改密也要限速：盗用会话 Cookie 后不能无限暴力猜当前密码 */
      const pwKey = `pw:${user.username}`;
      const pwGate = guard(pwKey, 10);
      if (!pwGate.allowed) {
        res.setHeader("Retry-After", String(pwGate.retryAfter));
        const error = new Error(
          `尝试次数过多，请 ${Math.max(1, Math.ceil(pwGate.retryAfter / 60))} 分钟后再试`,
        );
        error.status = 429;
        throw error;
      }
      if (!(await verifyPassword(current, user.password))) {
        noteFailure(pwKey);
        log("auth:password", { result: "fail" });
        throw new Error("当前密码不正确");
      }
      clearFailures(pwKey);
      if (next.length < MIN_PASSWORD)
        throw new Error(`新密码至少 ${MIN_PASSWORD} 位`);
      if (next === current) throw new Error("新密码不能与当前密码相同");
      const nextHash = await hashPassword(next);
      const users = readUsers();
      const index = users.findIndex((u) => u.username === user.username);
      if (index < 0) throw new Error("用户不存在");
      const version = (Number(users[index].sv) || 0) + 1;
      users[index] = {
        ...users[index],
        password: nextHash,
        sv: version,
      };
      writeUsers(users);
      /* 改密后其他设备的旧令牌全部失效，只给当前浏览器换发新令牌 */
      res.setHeader(
        "Set-Cookie",
        sessionCookie(issueToken(user.username, version), SESSION_TTL, secure),
      );
      log("auth:password", { result: "ok", version });
      return json(res, 200, { ok: true, result: null });
    }

    if (route === "/api/users" && method === "GET") {
      user = requireAdmin(req);
      return json(res, 200, { ok: true, result: readUsers().map(publicUser) });
    }

    if (route === "/api/users" && method === "POST") {
      user = requireAdmin(req);
      const body = await readJson(req);
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      if (!USERNAME_RE.test(username))
        throw new Error("用户名需为 2-32 位字母、数字、点或下划线");
      if (password.length < MIN_PASSWORD)
        throw new Error(`密码至少 ${MIN_PASSWORD} 位`);
      if (password.length > MAX_PASSWORD)
        throw new Error(`密码不能超过 ${MAX_PASSWORD} 位`);
      const passwordHash = await hashPassword(password);
      const users = readUsers();
      if (users.some((u) => u.username === username))
        throw new Error("用户名已存在");
      users.push({
        username,
        name: username,
        admin: !!body.admin,
        password: passwordHash,
        sv: 0,
        created: Date.now(),
      });
      writeUsers(users);
      log("user:create", { target: username, admin: !!body.admin });
      return json(res, 200, { ok: true, result: users.map(publicUser) });
    }

    if (route === "/api/users" && method === "DELETE") {
      const admin = requireAdmin(req);
      user = admin;
      const username = url.searchParams.get("username");
      const users = readUsers();
      const target = users.find((u) => u.username === username);
      if (!target) throw new Error("用户不存在");
      if (target.username === admin.username)
        throw new Error("不能删除当前登录的用户");
      if (target.admin && users.filter((u) => u.admin).length <= 1)
        throw new Error("不能删除最后一个管理员");
      writeUsers(users.filter((u) => u.username !== username));
      log("user:delete", { target: username });
      return json(res, 200, { ok: true, result: null });
    }

    if (route === "/api/audit" && method === "GET") {
      user = requireAdmin(req);
      return json(res, 200, {
        ok: true,
        result: readAudit(url.searchParams.get("limit") || 200),
      });
    }

    /* ---- 文件 ---- */

    if (route === "/api/fs/list" && method === "GET") {
      requireUser(req);
      const target = url.searchParams.get("path") || "/";
      return json(res, 200, { ok: true, result: await listDir(target) });
    }

    if (route === "/api/fs/operate" && method === "POST") {
      user = requireUser(req);
      const body = await readJson(req);
      context = {
        action: `fs:${body.action}`,
        paths: (body.paths || []).slice(0, 50),
        destination: body.destination || "",
        name: body.name || "",
        permanent: !!body.permanent,
      };
      const result = await operate(body, user);
      log(context.action, { result: "ok" });
      return json(res, 200, { ok: true, result });
    }

    if (route === "/api/fs/upload" && method === "POST") {
      user = requireUser(req);
      const target = url.searchParams.get("path") || "/";
      context = { action: "fs:upload", destination: target };
      const result = await upload(req, target);
      log("fs:upload", { result: "ok", name: result.name, size: result.size });
      return json(res, 200, { ok: true, result });
    }

    /*
     * 下载同时支持 POST 与 GET：
     * 浏览器里用 POST + JSON（可以带很长的路径列表）；
     * Android 系统下载管理器只会发 GET，也不能带 body，所以额外接受
     * ?paths=<JSON>&name=<文件名>，配合 Cookie 头使用。
     */
    if (route === "/api/fs/download" && (method === "POST" || method === "GET")) {
      user = requireUser(req);
      let items = [];
      let downloadName = "";
      if (method === "POST") {
        const body = await readJson(req);
        items = (body.paths || []).filter(Boolean);
        downloadName = String(body.name || "");
      } else {
        try {
          const parsed = JSON.parse(url.searchParams.get("paths") || "[]");
          items = Array.isArray(parsed) ? parsed.filter(Boolean) : [];
        } catch {
          throw new Error("路径参数格式错误");
        }
        downloadName = url.searchParams.get("name") || "";
      }
      if (!items.length) throw new Error("没有选中项目");
      context = { action: "fs:download", count: items.length };
      if (items.length === 1) {
        const abs = resolvePath(items[0]);
        const stat = fs.statSync(abs);
        if (!stat.isDirectory()) {
          log("fs:download", { result: "ok" });
          return sendFile(req, res, abs, { download: true });
        }
      }
      log("fs:download", { result: "ok", zip: true });
      return sendZip(res, items, downloadName);
    }

    /*
     * 浏览器流式下载票据：POST 创建一次性 ticket（body 里可以放很长的路径列表），
     * 随后用普通导航 GET /api/fs/download/ticket?id=... 触发浏览器原生下载。
     * 这样大文件/大 ZIP 直接落盘，不再经 fetch().blob() 整包进 JS 内存。
     */
    if (route === "/api/fs/download/ticket" && method === "POST") {
      user = requireUser(req);
      const body = await readJson(req);
      const paths = (body.paths || []).filter(Boolean);
      const name = String(body.name || "");
      if (!paths.length) throw new Error("没有选中项目");
      const ticket = createDownloadTicket(user.username, paths, name);
      return json(res, 200, { ok: true, result: ticket });
    }

    if (route === "/api/fs/download/ticket" && method === "GET") {
      user = requireUser(req);
      const ticketId = url.searchParams.get("id") || "";
      const ticket = takeDownloadTicket(ticketId, user.username);
      if (!ticket) throw new Error("下载链接已失效，请重新发起下载");
      context = { action: "fs:download", count: ticket.paths.length };
      if (ticket.paths.length === 1) {
        const abs = resolvePath(ticket.paths[0]);
        const stat = fs.statSync(abs);
        if (!stat.isDirectory()) {
          log("fs:download", { result: "ok" });
          return sendFile(req, res, abs, { download: true });
        }
      }
      log("fs:download", { result: "ok", zip: true });
      return sendZip(res, ticket.paths, ticket.name);
    }

    /* 内联预览：只放行 PDF，用浏览器自带的阅读器渲染 */
    if (route === "/api/fs/inline" && (method === "GET" || method === "HEAD")) {
      requireUser(req);
      const target = url.searchParams.get("path") || "";
      const abs = resolvePath(target);
      assertNoSymlinkTraversal(abs);
      if (insideTrash(abs)) throw new Error("回收站内的项目不支持预览");
      const ext = (path.basename(abs).split(".").pop() || "").toLowerCase();
      if (ext !== "pdf") throw new Error("此类型不支持内联预览");
      /* 允许同源 iframe 内嵌：全局安全头里的 X-Frame-Options: DENY 会挡住预览 */
      res.removeHeader("X-Frame-Options");
      res.setHeader("X-Frame-Options", "SAMEORIGIN");
      return sendFile(req, res, abs, { inline: true, type: "application/pdf" });
    }

    if (
      (route === "/api/fs/raw" || route === "/api/video") &&
      (method === "GET" || method === "HEAD")
    ) {
      requireUser(req);
      const target = url.searchParams.get("path") || "";
      const abs = resolvePath(target);
      assertNoSymlinkTraversal(abs);
      if (insideTrash(abs)) throw new Error("回收站内的项目不支持直接读取");
      return sendFile(req, res, abs);
    }

    /* 缩略图：服务端缩放，避免把几十 MB 的原图发给浏览器 */
    if (route === "/api/fs/thumb" && (method === "GET" || method === "HEAD")) {
      requireUser(req);
      const target = url.searchParams.get("path") || "";
      /* 网格缩略图一般 360~560px；全屏查看器与相册一致，默认 2K 预览。 */
      const width = Math.min(
        2048,
        Math.max(64, Number(url.searchParams.get("w")) || 480),
      );
      let made = null;
      try {
        made = await thumbnail(resolvePath(target), width);
      } catch (error) {
        console.warn(
          `[thumb] 请求失败 ${target}: ${String(error?.message || error).slice(0, 200)}`,
        );
        made = null;
      }
      if (!made) return json(res, 501, { ok: false, error: "缩略图不可用" });
      return sendFile(req, res, made.file, {
        type: made.type,
        immutable: true,
      });
    }

    if (route === "/api/fs/stat" && method === "GET") {
      requireUser(req);
      const abs = resolvePath(url.searchParams.get("path") || "");
      const stat = fs.lstatSync(abs);
      return json(res, 200, {
        ok: true,
        result: {
          isdir: stat.isDirectory(),
          size: stat.size,
          mtime: Math.floor(stat.mtimeMs / 1000),
        },
      });
    }

    /* ---- 回收站 ---- */

    if (route === "/api/fs/trash" && method === "GET") {
      user = requireUser(req);
      await maybeSweepTrash();
      return json(res, 200, { ok: true, result: await listTrash(user) });
    }

    if (route === "/api/fs/trash/restore" && method === "POST") {
      user = requireUser(req);
      const body = await readJson(req);
      const id = String(body.id || "");
      context = { action: "trash:restore", id };
      const record = await restoreFromTrash(id, user);
      log("trash:restore", {
        result: "ok",
        name: record.name,
        original: record.original,
      });
      return json(res, 200, { ok: true, result: record });
    }

    if (route === "/api/fs/trash/purge" && method === "POST") {
      user = requireUser(req);
      const body = await readJson(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      context = {
        action: "trash:purge",
        ids: ids.slice(0, 200),
        all: !!body.all,
      };
      const removed = await purgeTrash(ids, !!body.all, user);
      log("trash:purge", { result: "ok", removed: removed.length });
      return json(res, 200, { ok: true, result: removed });
    }

    /* ---- 相册 ---- */

    if (route === "/api/album/status" && method === "GET") {
      requireUser(req);
      return json(res, 200, { ok: true, result: album.status() });
    }

    if (route === "/api/album/timeline" && method === "GET") {
      requireUser(req);
      const status = album.status();
      if (!status.enabled)
        return json(res, 200, {
          ok: true,
          result: { groups: [], nextBefore: "", nextAfter: "", total: 0 },
        });
      return json(res, 200, {
        ok: true,
        result: album.timeline({
          before: url.searchParams.get("before") || "",
          after: url.searchParams.get("after") || "",
          at: url.searchParams.get("at") || "",
          limit: url.searchParams.get("limit") || 300,
          kind: url.searchParams.get("kind") || "",
        }),
      });
    }

    if (route === "/api/album/months" && method === "GET") {
      requireUser(req);
      const status = album.status();
      return json(res, 200, {
        ok: true,
        result: status.enabled ? album.months() : [],
      });
    }

    /* 目录选择器：只给管理员，返回服务端视角的路径，避免用户照抄宿主机路径 */
    if (route === "/api/album/browse" && method === "GET") {
      requireAdmin(req);
      const target = url.searchParams.get("path") || "/";
      try {
        return json(res, 200, { ok: true, result: await album.browse(target) });
      } catch (error) {
        return json(res, 400, {
          ok: false,
          error: String(error?.message || error).slice(0, 200),
        });
      }
    }

    if (route === "/api/album/photo" && (method === "GET" || method === "HEAD")) {
      requireUser(req);
      const target = url.searchParams.get("path") || "";
      const width = Number(url.searchParams.get("w")) || 0;
      /* 只允许读取已配置相册根目录下的图片：防止拿相册缓存给任意路径生成预览图 */
      if (!album.isInsideRoots(target)) {
        return json(res, 403, { ok: false, error: "该路径不在相册目录内" });
      }
      let made = null;
      try {
        made = await album.photo(target, width);
      } catch (error) {
        console.warn(
          `[album] 取图失败 ${target}: ${String(error?.message || error).slice(0, 200)}`,
        );
      }
      if (!made) return json(res, 501, { ok: false, error: "预览图不可用" });
      return sendFile(req, res, made.file, {
        type: made.type,
        immutable: true,
      });
    }

    if (route === "/api/album/config" && method === "GET") {
      requireAdmin(req);
      return json(res, 200, { ok: true, result: album.getConfig() });
    }

    if (route === "/api/album/config" && method === "POST") {
      user = requireAdmin(req);
      const body = await readJson(req);
      context = { action: "album:config" };
      const result = await album.setConfig(body);
      log("album:config", {
        result: "ok",
        roots: result.roots.length,
        enabled: result.enabled,
      });
      return json(res, 200, { ok: true, result });
    }

    if (route === "/api/album/scan" && method === "POST") {
      user = requireAdmin(req);
      context = { action: "album:scan" };
      const result = album.startScan({ generateAfter: true });
      log("album:scan", { result: "started" });
      return json(res, 200, { ok: true, result });
    }

    if (route === "/api/album/generate" && method === "POST") {
      user = requireAdmin(req);
      context = { action: "album:generate" };
      const result = album.generate();
      log("album:generate", { result: "started", total: result.total });
      return json(res, 200, { ok: true, result });
    }

    if (route === "/api/album/pause" && method === "POST") {
      user = requireAdmin(req);
      const body = await readJson(req);
      context = { action: "album:pause" };
      const result = album.pauseGenerate(body.paused !== false);
      log("album:pause", { result: result.paused ? "paused" : "resumed" });
      return json(res, 200, { ok: true, result });
    }

    if (route === "/api/album/cache/clear" && method === "POST") {
      user = requireAdmin(req);
      context = { action: "album:cache-clear" };
      await album.clearCache();
      log("album:cache-clear", { result: "ok" });
      return json(res, 200, { ok: true, result: album.status() });
    }

    /* ---- 兼容旧的 invoke 协议 ---- */

    if (route === "/api/invoke" && method === "POST") {
      const body = await readJson(req);
      const { cmd, args = {} } = body || {};
      switch (cmd) {
        case "accounts": {
          const me = currentUser(req);
          return json(res, 200, {
            ok: true,
            result: me ? [{ id: me.username, ...publicUser(me) }] : [],
          });
        }
        case "list_files":
          requireUser(req);
          return json(res, 200, {
            ok: true,
            result: await listDir(args.path || "/"),
          });
        case "operate":
          user = requireUser(req);
          context = {
            action: `fs:${args.action}`,
            paths: (args.paths || []).slice(0, 50),
          };
          return json(res, 200, {
            ok: true,
            result: await operate(args, user),
          });
        case "check_update":
          return json(res, 200, { ok: true, result: null });
        default:
          throw new Error("未知命令：" + cmd);
      }
    }

    return json(res, 404, { ok: false, error: "接口不存在" });
  } catch (error) {
    const status = error?.status || 400;
    const message = publicError(error);
    /* 客户端中途断开（下载/上传被打断）不是业务错误，不往审计日志里灌噪音 */
    const aborted =
      /请求被中断/.test(message) || error?.code === "ECONNRESET";
    if (!aborted) {
      audit({
        ip,
        user: user?.username || "-",
        action: "error",
        method,
        route,
        status,
        error: message,
        ...context,
      });
    }
    if (res.headersSent || res.writableEnded) {
      if (!res.writableEnded) res.end();
      return;
    }
    return json(res, status, { ok: false, error: message });
  }
}

export const config = {
  mount: MOUNT,
  dataDir: DATA_DIR,
  thumbTools,
};
export { listDir, sweepTrash };

/* 相册索引在进程启动时载入：MOUNT / DATA_DIR 就绪后即可 */
album.init({ mount: MOUNT, dataDir: DATA_DIR, skipNames: SKIP_NAMES });
