/**
 * FnFileDesk 服务端：自建账号体系 + 直接读写挂载进来的卷。
 *
 * 环境变量：
 *   FN_MOUNT      卷挂载根目录，默认 /mnt（容器内为 /mnt，宿主机 /vol1 -> /mnt/vol1）
 *   FN_UIDS       额外纳入的 uid 目录，可逗号分隔；默认自动发现卷下所有数字目录
 *   FN_DATA       账号与密钥存放目录，默认 <cwd>/data
 *   FN_TRASH_DAYS 回收站自动清理天数，默认 30；设 0 表示不自动清理
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { thumbnail, tools as thumbTools } from "./thumbs.mjs";
import * as album from "./album.mjs";
import {
  applySecurityHeaders,
  audit,
  clearLoginFailures,
  clientIp,
  FILE_CSP,
  isSecureRequest,
  loginGuard,
  noteLoginFailure,
  readAudit,
  sameOrigin,
} from "./security.mjs";

const MOUNT = path.resolve(process.env.FN_MOUNT || "/mnt");
const DATA_DIR = path.resolve(
  process.env.FN_DATA || path.join(process.cwd(), "data"),
);
const UIDS = (process.env.FN_UIDS || "")
  .split(",")
  .map((x) => x.trim())
  .filter(Boolean);

const SESSION_COOKIE = "fn_session";
const SESSION_TTL = 60 * 60 * 24 * 30;
const SKIP_NAMES = new Set(["lost+found", "thumb", "mediasrv.transcode"]);
/** 回收站目录名：放在每个卷根下，隐藏（以 . 开头）且与源文件同盘，移动是瞬时的 */
const TRASH_NAME = ".filedesk-trash";
const TRASH_DAYS = Math.max(0, Number(process.env.FN_TRASH_DAYS ?? 30));
const MIN_PASSWORD = 8;
const USERNAME_RE = /^[\w.-]{2,32}$/;
const ZIP_MAX_FILES = 20000;

/* ------------------------------------------------------------------ 存储 */

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function usersPath() {
  return path.join(DATA_DIR, "users.json");
}

function readUsers() {
  try {
    const list = JSON.parse(fs.readFileSync(usersPath(), "utf8"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function writeUsers(list) {
  ensureDataDir();
  const tmp = usersPath() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, usersPath());
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(password), salt, 64);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

function verifyPassword(password, stored) {
  const [scheme, salt, hash] = String(stored || "").split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  const actual = crypto.scryptSync(
    String(password),
    Buffer.from(salt, "hex"),
    expected.length,
  );
  return (
    expected.length === actual.length &&
    crypto.timingSafeEqual(expected, actual)
  );
}

let cachedSecret = null;
function secret() {
  if (cachedSecret) return cachedSecret;
  const file = path.join(DATA_DIR, "secret");
  try {
    cachedSecret = fs.readFileSync(file);
  } catch {
    ensureDataDir();
    cachedSecret = crypto.randomBytes(32);
    fs.writeFileSync(file, cachedSecret, { mode: 0o600 });
  }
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
  cachedSecret = crypto.randomBytes(32);
  fs.writeFileSync(path.join(DATA_DIR, "secret"), cachedSecret, {
    mode: 0o600,
  });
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

function insideMount(abs) {
  let real;
  try {
    real = fs.realpathSync(abs);
  } catch {
    return abs;
  }
  const mountReal = fs.realpathSync(MOUNT);
  return real === mountReal || real.startsWith(mountReal + path.sep)
    ? real
    : null;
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

const BAD_NAME = /[/\\\u0000-\u001f]/;

/** 新建 / 重命名 / 上传的文件名：不允许路径穿越、分隔符、控制字符和隐藏目录名。 */
export function assertSafeName(name) {
  const value = String(name ?? "");
  if (!value) throw new Error("请输入名称");
  if (value.length > 255) throw new Error("名称不能超过 255 个字符");
  if (BAD_NAME.test(value)) throw new Error("名称不能包含路径分隔符或控制字符");
  if (value === "." || value === "..") throw new Error("名称无效");
  if (/[. ]$/.test(value)) throw new Error("名称不能以空格或点结尾");
  if (SKIP_NAMES.has(value)) throw new Error("该名称被系统保留");
  return value;
}

/** 把用户给的名字拼到已校验的目录后面，并再确认一次结果没有跳出挂载点。 */
export function safeJoin(base, name) {
  const abs = path.join(base, assertSafeName(name));
  if (abs !== MOUNT && !abs.startsWith(MOUNT + path.sep))
    throw new Error("非法的路径访问");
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
    const alive = [];
    for (const record of records) {
      const abs = storedPath(record);
      if (abs && fs.existsSync(abs)) alive.push(record);
    }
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

/* ------------------------------------------------------------------ 写操作 */

async function operate({ action, paths, destination, name, permanent }, user) {
  const list = (paths || []).map((p) => ({ posix: p, abs: resolvePath(p) }));
  const dest = destination ? resolvePath(destination) : null;
  switch (action) {
    case "mkdir": {
      if (!dest) throw new Error("缺少目标目录");
      const abs = safeJoin(dest, name);
      await fsp.mkdir(abs);
      return null;
    }
    case "rename": {
      if (list.length !== 1) throw new Error("一次只能重命名一个项目");
      const from = list[0].abs;
      const to = safeJoin(path.dirname(from), name);
      if (fs.existsSync(to)) throw new Error("同名项目已存在");
      await fsp.rename(from, to);
      return null;
    }
    case "delete": {
      if (!list.length) throw new Error("没有选中项目");
      for (const item of list) assertDeletable(item.abs);
      if (permanent) {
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
      for (const item of list) {
        const to = path.join(dest, path.basename(item.abs));
        if (to === item.abs) continue;
        if (action === "move") await fsp.rename(item.abs, to);
        else await fsp.cp(item.abs, to, { recursive: true, force: true });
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
  await fsp.mkdir(dir, { recursive: true });
  const finalPath = safeJoin(dir, name);
  const tempPath = path.join(
    dir,
    `.upload-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tempPath);
      req.pipe(out);
      req.on("aborted", () => reject(new Error("上传被中断")));
      out.on("error", reject);
      out.on("finish", resolve);
    });
    await fsp.rename(tempPath, finalPath);
  } catch (error) {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
  const mtime = Number(req.headers["x-fn-mtime"] || 0);
  if (mtime > 0) {
    const date = new Date(mtime * 1000);
    await fsp.utimes(finalPath, date, date).catch(() => {});
  }
  return { name, size: fs.statSync(finalPath).size };
}

/* -------------------------------------------------------------- 下载 / ZIP */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buffer, previous = 0) {
  let crc = previous ^ -1;
  for (let i = 0; i < buffer.length; i++)
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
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
      if (item.name.startsWith(".upload-")) continue;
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
    const stat = await fsp.lstat(abs);
    const name = path.basename(abs);
    if (stat.isDirectory()) await collectFiles(abs, `${name}/`, files);
    else files.push({ abs, name, size: stat.size, mtime: stat.mtime });
  }
  if (!files.length) throw new Error("没有可下载的文件");
  if (files.length > ZIP_MAX_FILES)
    throw new Error(`文件太多（${files.length} 个），请分批下载`);

  const stamp = new Date();
  const { time, day } = dosTime(stamp);
  const central = [];
  let offset = 0;
  const zipName = downloadName || `filedesk-${stamp.toISOString().slice(0, 10)}.zip`;

  res.writeHead(200, {
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${encodeURIComponent(zipName)}"; filename*=UTF-8''${encodeURIComponent(zipName)}`,
    "Cache-Control": "no-store",
  });

  for (const file of files) {
    const nameBuffer = Buffer.from(file.name, "utf8");
    const header = Buffer.concat([
      writeU32(0x04034b50),
      writeU16(20),
      writeU16(0x0800), // UTF-8 名称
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
    await new Promise((resolve, reject) => {
      const stream = fs.createReadStream(file.abs);
      stream.on("data", (chunk) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        crc = crc32(buffer, crc);
        written += buffer.length;
        if (!res.write(buffer)) {
          stream.pause();
          res.once("drain", () => stream.resume());
        }
      });
      stream.on("error", reject);
      stream.on("end", resolve);
    });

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
        writeU16(0x0800),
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

function sendFile(
  req,
  res,
  abs,
  { download = false, type = "", immutable = false, inline = false } = {},
) {
  const stat = fs.statSync(abs);
  const name = path.basename(abs);
  const ext = name.split(".").pop()?.toLowerCase() || "";
  const headers = {
    "Content-Type": type || mimeOf(name),
    /* inline 预览（PDF）交给浏览器内置阅读器：不加 sandbox CSP，否则阅读器被拦 */
    ...(inline ? {} : { "Content-Security-Policy": FILE_CSP }),
    "Accept-Ranges": "bytes",
    "Cache-Control": immutable
      ? "private, max-age=31536000, immutable"
      : "private, max-age=0, must-revalidate",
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

  const range = req.headers.range;
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (match) {
      let start = match[1] ? Number(match[1]) : 0;
      let end = match[2] ? Number(match[2]) : stat.size - 1;
      if (
        Number.isNaN(start) ||
        Number.isNaN(end) ||
        start > end ||
        start >= stat.size
      ) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        res.end();
        return;
      }
      end = Math.min(end, stat.size - 1);
      res.writeHead(206, {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Content-Length": end - start + 1,
      });
      fs.createReadStream(abs, { start, end }).pipe(res);
      return;
    }
  }
  res.writeHead(200, { ...headers, "Content-Length": stat.size });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  fs.createReadStream(abs).pipe(res);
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

/** 用户不存在时也跑一遍 scrypt，避免用响应时间枚举用户名。 */
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString("hex"));

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("请求格式错误"));
      }
    });
    req.on("error", reject);
  });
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
      /* 校验与写入之间没有 await，单进程内不会被并发请求插队 */
      writeUsers([
        {
          username,
          name: username,
          admin: true,
          password: hashPassword(password),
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
      const guard = loginGuard(ip, username);
      if (!guard.allowed) {
        res.setHeader("Retry-After", String(guard.retryAfter));
        log("auth:login", {
          result: "throttled",
          retryAfter: guard.retryAfter,
        });
        const error = new Error(
          `尝试次数过多，请 ${Math.max(1, Math.ceil(guard.retryAfter / 60))} 分钟后再试`,
        );
        error.status = 429;
        throw error;
      }
      const found = readUsers().find((u) => u.username === username);
      const ok = verifyPassword(password, found?.password || DUMMY_HASH);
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
      if (!verifyPassword(String(body.current || ""), user.password)) {
        log("auth:password", { result: "fail" });
        throw new Error("当前密码不正确");
      }
      const next = String(body.next || "");
      if (next.length < MIN_PASSWORD)
        throw new Error(`新密码至少 ${MIN_PASSWORD} 位`);
      if (next === String(body.current || ""))
        throw new Error("新密码不能与当前密码相同");
      const users = readUsers();
      const index = users.findIndex((u) => u.username === user.username);
      const version = (Number(users[index].sv) || 0) + 1;
      users[index] = {
        ...users[index],
        password: hashPassword(next),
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
      const users = readUsers();
      if (users.some((u) => u.username === username))
        throw new Error("用户名已存在");
      users.push({
        username,
        name: username,
        admin: !!body.admin,
        password: hashPassword(password),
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

    /* 内联预览：只放行 PDF，用浏览器自带的阅读器渲染 */
    if (route === "/api/fs/inline" && (method === "GET" || method === "HEAD")) {
      requireUser(req);
      const target = url.searchParams.get("path") || "";
      const abs = resolvePath(target);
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
      return sendFile(req, res, resolvePath(target));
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
      const stat = fs.statSync(abs);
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
      const result = album.startScan();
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
    if (res.headersSent) {
      res.end();
      return;
    }
    return json(res, status, { ok: false, error: message });
  }
}

export const config = {
  mount: MOUNT,
  dataDir: DATA_DIR,
  uids: UIDS,
  thumbTools,
};
export { listDir, sweepTrash };

/* 相册索引在进程启动时载入：MOUNT / DATA_DIR 就绪后即可 */
album.init({ mount: MOUNT, dataDir: DATA_DIR, skipNames: SKIP_NAMES });
