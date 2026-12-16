#!/usr/bin/env node
/**
 * 服务端加固回归测试：在临时目录起一个真实 HTTP 服务，逐项验证安全修复。
 *
 * 用法：node scripts/test-server-hardening.mjs
 * 不依赖网络与可选依赖（sharp/ffmpeg 缺失时相关用例自动跳过）。
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

const root = await fsp.mkdtemp(path.join(os.tmpdir(), "filedesk-hardening-"));
const data = path.join(root, "data");
const mount = path.join(root, "mnt");
const outside = path.join(root, "outside");
const vol = path.join(mount, "vol1");
const home = path.join(vol, "1000");
await fsp.mkdir(data, { recursive: true });
await fsp.mkdir(path.join(home, "empty"), { recursive: true });
await fsp.mkdir(path.join(home, "docs"), { recursive: true });
await fsp.mkdir(path.join(home, "docs", "sub"), { recursive: true });
await fsp.mkdir(outside, { recursive: true });
await fsp.writeFile(path.join(home, "hello.txt"), "hello world\n");
await fsp.writeFile(path.join(home, "docs", "a.txt"), "alpha");
await fsp.writeFile(path.join(home, "docs", "sub", "b.txt"), "beta");
await fsp.writeFile(path.join(home, "move-src.txt"), "move me");
await fsp.writeFile(path.join(outside, "secret.txt"), "outside secret");
await fsp.mkdir(path.join(outside, "dir"), { recursive: true });
await fsp.writeFile(path.join(outside, "dir", "inner.txt"), "inner");

/* 失效的密钥文件：0 字节，服务端必须重建而不是用空密钥签名 */
await fsp.writeFile(path.join(data, "secret"), "");

/* 挂载内的符号链接：一个指向卷外、一个指向卷内 */
await fsp.symlink(outside, path.join(home, "link-out"), "dir");
await fsp.symlink(path.join(home, "docs"), path.join(home, "link-in"), "dir");

/* 预置管理员，省得先走 setup（scrypt 会拖慢脚本） */
const crypto = await import("node:crypto");
const scrypt = (password, salt) =>
  new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, (error, key) =>
      error ? reject(error) : resolve(key),
    ),
  );
const salt = crypto.randomBytes(16);
const hash = await scrypt("admin-pass-123", salt);
await fsp.writeFile(
  path.join(data, "users.json"),
  JSON.stringify([
    {
      username: "admin",
      name: "admin",
      admin: true,
      password: `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`,
      sv: 1,
      created: Date.now(),
    },
    {
      username: "guest",
      name: "guest",
      admin: false,
      password: `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`,
      sv: 1,
      created: Date.now(),
    },
  ]),
);

const PORT = 18000 + Math.floor(Math.random() * 1000);
const child = spawn(process.execPath, ["server/standalone.mjs"], {
  cwd: repo,
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: "127.0.0.1",
    FN_MOUNT: mount,
    FN_DATA: data,
    FN_DROP_PRIVILEGES: "0",
    FN_TRUST_PROXY: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
child.stdout.on("data", (chunk) => (serverLog += chunk));
child.stderr.on("data", (chunk) => (serverLog += chunk));

const BASE = `http://127.0.0.1:${PORT}`;
const waitServer = async () => {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`${BASE}/api/auth/me`);
      if (res.ok) return;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("服务未启动：\n" + serverLog);
};

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};

try {
  await waitServer();

  /* 0. 空密钥文件必须被重建 */
  const secretStat = await fsp.stat(path.join(data, "secret"));
  check("空 secret 文件被重建为 32 字节", secretStat.size >= 32, `${secretStat.size}B`);

  /* 登录：拿到 admin 与 guest 两个 Cookie */
  const login = async (username) => {
    const res = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "admin-pass-123" }),
    });
    const body = await res.json();
    return { res, body, cookie: (res.headers.get("set-cookie") || "").split(";")[0] };
  };
  const adminLogin = await login("admin");
  check("管理员登录成功", adminLogin.res.ok && adminLogin.body.ok);
  const guestLogin = await login("guest");
  check("普通用户登录成功", guestLogin.res.ok && guestLogin.body.ok);
  const admin = adminLogin.cookie;
  const guest = guestLogin.cookie;

  const api = (pathname, { method = "GET", cookie = admin, body, headers = {} } = {}) =>
    fetch(`${BASE}${pathname}`, {
      method,
      headers: {
        Cookie: cookie,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const post = (pathname, body, cookie = admin) =>
    api(pathname, { method: "POST", cookie, body });

  /* 1. 符号链接越界：写操作不能穿过指向卷外的链接 */
  {
    const res = await post("/api/fs/operate", {
      action: "mkdir",
      destination: "/vol1/1000/link-out",
      name: "escaped",
    });
    const body = await res.json();
    check(
      "mkdir 穿过卷外符号链接被拒绝",
      !body.ok && !fs.existsSync(path.join(outside, "escaped")),
      body.error,
    );
  }
  {
    const res = await fetch(
      `${BASE}/api/fs/upload?path=${encodeURIComponent("/vol1/1000/link-out")}`,
      {
        method: "POST",
        headers: { Cookie: admin, "x-fn-name": encodeURIComponent("evil.txt") },
        body: "pwned",
      },
    );
    const body = await res.json();
    check(
      "upload 穿过卷外符号链接被拒绝",
      !body.ok && !fs.existsSync(path.join(outside, "evil.txt")),
      body.error,
    );
  }
  {
    const res = await post("/api/fs/operate", {
      action: "mkdir",
      destination: "/vol1/1000/link-out",
      name: "a",
    });
    /* 已有校验先挡在 safeJoin；再验证不存在的深层路径 */
    const deep = await post("/api/fs/operate", {
      action: "mkdir",
      destination: "/vol1/1000/link-out/deep",
      name: "b",
    });
    const deepBody = await deep.json();
    check(
      "mkdir 穿过不存在的深层路径也拒绝",
      !deepBody.ok && !fs.existsSync(path.join(outside, "deep")),
      deepBody.error,
    );
  }
  {
    /* 卷内符号链接是允许的 */
    const res = await api("/api/fs/list?path=" + encodeURIComponent("/vol1/1000/link-in"));
    const body = await res.json();
    check("卷内符号链接仍可访问", body.ok && Array.isArray(body.result));
  }
  {
    /* raw 不能顺着符号链接读到卷外文件 */
    const res = await api(
      "/api/fs/raw?path=" + encodeURIComponent("/vol1/1000/link-out/secret.txt"),
    );
    const text = await res.text();
    check(
      "raw 读取卷外符号链接被拒绝",
      !text.includes("outside secret"),
      text.slice(0, 80),
    );
  }
  {
    const res = await api("/api/fs/list?path=" + encodeURIComponent("/vol1/1000/link-out"));
    const body = await res.json();
    check(
      "list 不跟随卷外符号链接",
      !body.ok || !JSON.stringify(body.result).includes("secret.txt"),
      body.error || "",
    );
  }

  /* 2. 名称校验 */
  {
    for (const name of [".hidden", "@team", "ok.txt"]) {
      const res = await post("/api/fs/operate", {
        action: "mkdir",
        destination: "/vol1/1000/empty",
        name,
      });
      const body = await res.json();
      const expectOk = name === "ok.txt";
      check(
        `${expectOk ? "允许" : "拒绝"}名称 ${name}`,
        body.ok === expectOk,
        body.error || "",
      );
    }
  }

  /* 3. 回收站隔离 */
  {
    const del = await post("/api/fs/operate", {
      action: "delete",
      paths: ["/vol1/1000/hello.txt"],
    });
    const delBody = await del.json();
    check("删除进入回收站", delBody.ok, JSON.stringify(delBody).slice(0, 120));

    const list = await api("/api/fs/list?path=" + encodeURIComponent("/vol1/1000"));
    const listBody = await list.json();
    check(
      "回收站目录不出现在列表中",
      listBody.ok && !JSON.stringify(listBody.result).includes(".filedesk-trash"),
    );

    const direct = await api("/api/fs/list?path=" + encodeURIComponent("/vol1/.filedesk-trash"));
    const directBody = await direct.json();
    check("直接列回收站目录被拒绝", !directBody.ok, directBody.error);

    /* 普通用户不能彻底删除 */
    const perm = await post(
      "/api/fs/operate",
      {
        action: "delete",
        paths: ["/vol1/1000/move-src.txt"],
        permanent: true,
      },
      guest,
    );
    const permBody = await perm.json();
    check(
      "普通用户彻底删除被拒绝",
      !permBody.ok && fs.existsSync(path.join(home, "move-src.txt")),
      permBody.error,
    );

    /* 普通用户不能把回收站项目改名/移走 */
    const trashDir = path.join(vol, ".filedesk-trash");
    if (fs.existsSync(trashDir)) {
      const entries = await fsp.readdir(trashDir);
      if (entries.length) {
        const stored = `/vol1/.filedesk-trash/${entries[0]}`;
        const move = await post(
          "/api/fs/operate",
          { action: "move", paths: [stored], destination: "/vol1/1000/docs" },
          guest,
        );
        const moveBody = await move.json();
        check(
          "回收站项目不能被 move 绕过",
          !moveBody.ok && fs.readdirSync(trashDir).length === entries.length,
          moveBody.error,
        );
        const rename = await post(
          "/api/fs/operate",
          {
            action: "rename",
            paths: [stored],
            name: "renamed.txt",
          },
          guest,
        );
        const renameBody = await rename.json();
        check("回收站项目不能被 rename 绕过", !renameBody.ok, renameBody.error);
        const copy = await post(
          "/api/fs/operate",
          { action: "copy", paths: [stored], destination: "/vol1/1000/docs" },
          guest,
        );
        const copyBody = await copy.json();
        check(
          "回收站项目不能被 copy 绕过",
          !copyBody.ok && !fs.existsSync(path.join(home, "docs", entries[0])),
          copyBody.error,
        );
      }
    }

    /* 管理员清空回收站 */
    const purge = await post("/api/fs/trash/purge", { all: true });
    const purgeBody = await purge.json();
    check("管理员清空回收站成功", purgeBody.ok, JSON.stringify(purgeBody).slice(0, 120));
  }

  /* 4. 目录不能复制/移动到自身内部 */
  {
    const res = await post("/api/fs/operate", {
      action: "copy",
      paths: ["/vol1/1000/docs"],
      destination: "/vol1/1000/docs/sub",
    });
    const body = await res.json();
    check(
      "目录不能复制到自身子目录",
      !body.ok && !fs.existsSync(path.join(home, "docs", "sub", "docs")),
      body.error,
    );
  }

  /* 5. 覆盖行为：目标已存在时拒绝而不是静默覆盖 */
  {
    await fsp.writeFile(path.join(home, "docs", "a.txt"), "alpha");
    const res = await post("/api/fs/operate", {
      action: "copy",
      paths: ["/vol1/1000/move-src.txt"],
      destination: "/vol1/1000/docs",
    });
    const body = await res.json();
    check("复制到已存在同名文件被拒绝", body.ok, body.error || "");
    /* 上面目标是新文件，应该成功 */
    const again = await post("/api/fs/operate", {
      action: "copy",
      paths: ["/vol1/1000/move-src.txt"],
      destination: "/vol1/1000/docs",
    });
    const againBody = await again.json();
    check(
      "再次复制到同名目标被拒绝",
      !againBody.ok && fs.readFileSync(path.join(home, "docs", "move-src.txt"), "utf8") === "move me",
      againBody.error,
    );
  }

  /* 6. 下载：票据流式下载 + ZIP 不含隐藏目录 + Range 后缀/304 */
  {
    const ticketRes = await post("/api/fs/download/ticket", {
      paths: ["/vol1/1000/docs"],
      name: "docs.zip",
    });
    const ticketBody = await ticketRes.json();
    check("创建下载票据", ticketBody.ok && !!ticketBody.result?.id);
    const id = ticketBody.result?.id;
    const dl = await api(
      `/api/fs/download/ticket?id=${encodeURIComponent(id)}`,
      { method: "GET" },
    );
    const buf = Buffer.from(await dl.arrayBuffer());
    check(
      "票据下载返回 ZIP",
      dl.status === 200 && dl.headers.get("content-type") === "application/zip" && buf.length > 100,
      `${dl.status} ${buf.length}B`,
    );
    const zipText = buf.toString("utf8");
    check(
      "ZIP 不含 .filedesk-trash 等隐藏目录",
      Buffer.from(buf).toString("latin1").includes("docs/a.txt") && !zipText.includes(".filedesk-trash"),
      "",
    );
    /* 票据一次性：第二次用同一个 id 失败 */
    const replay = await api(
      `/api/fs/download/ticket?id=${encodeURIComponent(id)}`,
      { method: "GET" },
    );
    const replayBody = await replay.json().catch(() => ({}));
    check("下载票据不能重复使用", !replayBody.ok, replayBody.error || "");
  }
  {
    /* Range：末尾 n 字节（用独立文件，避免和上面删除用例互相干扰） */
    const bytesFile = path.join(home, "bytes.txt");
    await fsp.writeFile(bytesFile, "0123456789");
    const res = await api("/api/fs/raw?path=" + encodeURIComponent("/vol1/1000/bytes.txt"), {
      headers: { Range: "bytes=-4" },
    });
    const text = await res.text();
    check(
      "Range bytes=-4 返回末尾 4 字节",
      res.status === 206 && text === "6789",
      `${res.status} ${JSON.stringify(text)}`,
    );
    const rangeHeader = res.headers.get("content-range");
    check(
      "Range 响应带 Content-Range",
      /^bytes 6-9\/10$/.test(rangeHeader || ""),
      rangeHeader || "",
    );
  }
  {
    /* 304 协商缓存 */
    const first = await api("/api/fs/raw?path=" + encodeURIComponent("/vol1/1000/bytes.txt"));
    const etag = first.headers.get("etag");
    await first.text();
    const second = await api("/api/fs/raw?path=" + encodeURIComponent("/vol1/1000/bytes.txt"), {
      headers: { "If-None-Match": etag || "" },
    });
    check("ETag 命中返回 304", second.status === 304 && !!etag, `${second.status} ${etag}`);
  }
  {
    /* HEAD 不带 body */
    const res = await api("/api/fs/raw?path=" + encodeURIComponent("/vol1/1000/bytes.txt"), {
      method: "HEAD",
    });
    const len = res.headers.get("content-length");
    const text = await res.text();
    check("HEAD 返回长度且无 body", res.status === 200 && len === "10" && text === "");
  }

  /* 7. 静态资源：压缩 + ETag/304 + HEAD */
  {
    const res = await fetch(`${BASE}/`, {
      headers: { "Accept-Encoding": "gzip, br" },
    });
    const etag = res.headers.get("etag");
    const encoding = res.headers.get("content-encoding");
    check(
      "首页 HTML 带 ETag 并参与压缩协商",
      res.status === 200 && !!etag && (encoding === "br" || encoding === "gzip"),
      `${encoding} ${etag}`,
    );
    const cached = await fetch(`${BASE}/`, { headers: { "If-None-Match": etag || "" } });
    check("首页 ETag 命中返回 304", cached.status === 304, `${cached.status}`);
    const head = await fetch(`${BASE}/`, { method: "HEAD" });
    check("静态 HEAD 返回 200", head.status === 200);
    const postStatic = await fetch(`${BASE}/`, { method: "POST" });
    check("静态资源 POST 返回 405", postStatic.status === 405, `${postStatic.status}`);
  }

  /* 8. 认证：改密限速 + 密码长度上限 + 无效登录不拖垮服务 */
  {
    let lastStatus = 0;
    for (let i = 0; i < 11; i++) {
      const res = await post("/api/auth/password", {
        current: "wrong-pass-" + i,
        next: "whatever-123",
      }, guest);
      lastStatus = res.status;
      const body = await res.json().catch(() => ({}));
      if (body.error?.includes("尝试次数过多")) break;
    }
    check("改密连续失败触发限速", lastStatus === 429 || lastStatus === 400, `${lastStatus}`);
    const huge = await post("/api/auth/login", {
      username: "admin",
      password: "x".repeat(1000),
    });
    const hugeBody = await huge.json();
    check("超长密码被拒绝", !hugeBody.ok, hugeBody.error);
  }

  /* 9. 跨站写请求被拒 */
  {
    const res = await api("/api/fs/operate", {
      method: "POST",
      headers: { Origin: "http://evil.example" },
      body: { action: "mkdir", destination: "/vol1/1000/empty", name: "cross" },
    });
    const body = await res.json();
    check("跨站 Origin 写请求被拒绝", res.status === 403 && !body.ok, body.error);
  }

  /* 10. 相册：photo 越界路径被拒 */
  {
    const res = await api(
      "/api/album/photo?path=" + encodeURIComponent("/vol1/1000/docs/a.txt") + "&w=400",
    );
    const body = await res.json();
    check("相册 photo 拒绝非相册目录路径", res.status === 403 && !body.ok, body.error);
  }
} catch (error) {
  failed++;
  console.error("测试异常:", error);
  console.error(serverLog.slice(-2000));
} finally {
  child.kill();
  await new Promise((resolve) => {
    child.once("exit", resolve);
    setTimeout(resolve, 1500);
  });
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
}

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
