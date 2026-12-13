# FnFileDesk

面向飞牛 fnOS 的网页版文件管理器。前端 React / TypeScript，服务端是一个零依赖的 Node 进程：**把 fnOS 的卷直接挂进容器，用文件系统 API 读写**，不再走 OAuth 授权和 fnOS 接口。

> 账号由 FnFileDesk 自己维护（`users.json` + 签名 Cookie），登录一次后 30 天内免登录，容器重启也不会掉。

## 架构

```
浏览器 ──HTTP──► Node 服务 (容器, 端口 1420)
                    ├─ /            served from dist/
                    ├─ /api/auth/*  自建账号：登录、改密、用户管理
                    └─ /api/fs/*    直接读写挂载进来的 /mnt
```

- 卷挂载：宿主机 `/vol4`、`/vol5` → 容器 `/mnt/vol4`、`/mnt/vol5`
- 目录：根目录就是挂载根 `/mnt`，左侧树直接展示每个卷及其真实子目录
- 路径：`/vol5/1002/Sorted12` 这类可读路径，内部映射到真实绝对路径，并做越界校验
- 上传 / 下载 / ZIP / Range 全部由 Node 直接处理，没有第三方依赖

## 部署（fnOS Docker）

已部署目录 `/vol4/1000/docker/fnfiledesk`，容器 `fnfiledesk-web`，端口 `8092 → 1420`，**以 HTTPS 提供服务**。

浏览器访问：

```text
https://lanqiao.hyieq.org:8092/
```

证书由 NAS 上的 acme.sh 用 Cloudflare DNS-01 签发并自动续期，挂在容器 `/certs`（只读），
续期后服务端会在 60 秒内自动热加载，不需要重启。局域网内也可用 `https://192.168.3.3:8092/`
访问，但证书不匹配 IP，浏览器会告警。

首次打开会要求创建管理员账号（用户名 + 密码），之后用该账号登录。

重建容器（新增卷、改挂载时也要重建；`container update` 只支持重启/内存/CPU，改不了挂载和 env）：

```bash
fnos-cli --profile home --host 192.168.3.3 --port 5667 --tls-insecure \
  docker container create \
  --image node:20-alpine \
  --name fnfiledesk-web \
  --start --restart \
  --port 8092:1420 \
  --mount /vol4/1000/docker/fnfiledesk:/app \
  --mount /vol1/@team/Workshop:/mnt/Workshop \
  --mount /vol1/1000/Photos/PhotosGallery:/mnt/LanqiaoGallery:ro \
  --mount /vol1/1000/Tools/headscale/deploy/certs:/certs:ro \
  --env FN_MOUNT=/mnt \
  --env FN_UIDS=1000 \
  --env FN_DATA=/app/data \
  --env PORT=1420 \
  --env FN_TLS_CERT=/certs/fullchain.pem \
  --env FN_TLS_KEY=/certs/privkey.pem \
  --cmd node --cmd /app/server/standalone.mjs \
  --yes
```

更新代码：

```bash
npm run build
# 上传 dist/index.html、dist/assets/*、dist/preview.{html,js,css}、server/api.mjs、server/security.mjs、server/thumbs.mjs、server/standalone.mjs 到部署目录
fnos-cli --profile home --host 192.168.3.3 --port 5667 --tls-insecure \
  docker container restart fnfiledesk-web --yes
```

上传覆盖必须用 `--overwrite replace`，`rename` 只会生成 `xxx_1` 副本。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `FN_MOUNT` | `/mnt` | 卷挂载根目录，容器内即 `/mnt/vol4`、`/mnt/vol5` |
| `FN_UIDS` | 自动 | 额外纳入的 uid 目录，逗号分隔；默认自动发现卷下所有数字目录 |
| `FN_DATA` | `<cwd>/data` | 账号、密钥、缩略图缓存目录，容器里必须指到挂载卷上 |
| `FN_THUMBS` | `<FN_DATA>/thumbs` | 缩略图缓存目录，上限 512MB，超出后按最久未访问清理 |
| `PORT` | `1420` | 监听端口 |
| `FN_DIST` | `<repo>/dist` | 静态文件目录 |
| `FN_TRASH_DAYS` | `30` | 回收站保留天数，0 表示不自动清理 |
| `FN_RUN_UID` | `1000` | 进程启动后降权到的 uid（容器以 root 启动时生效） |
| `FN_RUN_GID` | 同 `FN_RUN_UID` | 降权到的 gid |
| `FN_DROP_PRIVILEGES` | `1` | 设为 `0` 关闭降权（卷文件属主不允许时用） |
| `FN_TRUST_PROXY` | `0` | 置 1 时信任 `X-Forwarded-For` / `X-Forwarded-Proto`（放在反代后面才开） |
| `FN_SECURE_COOKIE` | `0` | 置 1 时给会话 Cookie 加 `Secure`（必须已有 HTTPS） |
| `FN_TLS_CERT` | 空 | 证书链路径（`fullchain.pem`）。与 `FN_TLS_KEY` 同时存在即以 HTTPS 启动 |
| `FN_TLS_KEY` | 空 | 私钥路径（`privkey.pem`） |
| `FN_TLS_PASSPHRASE` | 空 | 私钥口令，未加密的私钥不要设 |
| `FN_TLS_RELOAD_MS` | `60000` | 证书 mtime 轮询间隔，续期后自动热加载，无需重启 |
| `FN_HSTS_MAX_AGE` | `15552000` | HTTPS 模式下的 HSTS 有效期（秒），`0` 关闭 |

### HTTPS

设置 `FN_TLS_CERT` + `FN_TLS_KEY` 即以 HTTPS 启动；**两者都设了但读不出文件时进程会直接退出**，不会静默退回明文。

```bash
--mount /vol1/1000/Tools/headscale/deploy/certs:/certs:ro \
--env FN_TLS_CERT=/certs/fullchain.pem \
--env FN_TLS_KEY=/certs/privkey.pem \
```

要点：

- 会话 Cookie 的 `Secure` 由 `req.socket.encrypted` 自动判定，不需要再设 `FN_SECURE_COOKIE`。
- HSTS 按**主机名**生效、不区分端口，一旦下发，同一域名下所有端口都会被强制走 HTTPS；因此默认不带 `includeSubDomains` 和 `preload`，需要时用 `FN_HSTS_MAX_AGE=0` 关闭。
- 证书文件在降权**之前**以 root 读取，所以私钥是 `0600 root` 也能启动；但热加载是以 `FN_RUN_UID`（默认 1000）身份读的，若要续期后自动生效，私钥需要对 1000 可读：

```bash
ls -l /vol1/1000/Tools/headscale/deploy/certs/   # 确认权限
chmod 644 /vol1/1000/Tools/headscale/deploy/certs/{fullchain,privkey}.pem
```

- 暴露到公网前请自查：管理员密码强度、`FN_TRUST_PROXY` 保持关闭（直连时开着会允许伪造来源 IP 绕过登录限速）、以及是否真有必要把整个 `/vol1` `/vol4` 读写权限放到公网上。


`data/` 里是 `users.json`（scrypt 哈希 + 会话版本号）、`secret`（Cookie 签名密钥）、`trash.json`（回收站索引）、`audit.log`（审计日志）和 `thumbs/`（缩略图缓存）。

### 回收站

删除默认移入回收站：文件被**改名移动**到所在卷根目录下的 `.filedesk-trash/<id>`（与源文件同盘，移动是瞬时的，不会复制大文件），原路径、删除人、删除时间记在 `data/trash.json`。左侧「回收站」里可以还原（放回原位置）或彻底删除，管理员可以清空；超过 `FN_TRASH_DAYS` 天的条目自动清理。删除对话框里的「彻底删除」会绕过回收站直接删盘。挂载根目录和整个卷不允许删除。

### 审计日志

登录、改密、用户增删、文件写操作、回收站还原/清理、越界与失败请求都会写进 `data/audit.log`（JSON Lines，5MB 轮转保留 3 份）。管理员在左侧「审计日志」里看最近 200 条。

### 权限

容器仍以 root 启动（fnOS 的容器创建界面没有 `user` 选项），但 `standalone.mjs` 在监听端口之前会 `setuid` 到 `FN_RUN_UID`（默认 1000），之后所有读写都以普通用户身份进行。**降权前请确认数据目录和卷文件对 uid 1000 可读写**：

```bash
# 数据目录属主（一次性）
fnos-cli ... file chown --uid 1000 --sub /vol4/1000/docker/fnfiledesk/data --yes
# 探测某个 uid 能否读写各卷与数据目录
docker run --rm -v /vol4/1000/docker/fnfiledesk:/app -v /vol4:/mnt/vol4 -v /vol5:/mnt/vol5 \
  node:20-alpine node /app/scripts/probe-nonroot.mjs
```

若某个卷的属主不是 1000，用 `FN_RUN_UID` 指定对应 uid，或临时 `FN_DROP_PRIVILEGES=0`。

### 缩略图

网格视图不再把原图当缩略图，改由服务端生成：图片用 `sharp` 缩放到 360/420/560 像素的 WebP，视频用 `ffmpeg` 抓第 3 秒的一帧存成 JPEG，结果按「路径 + 修改时间 + 大小 + 宽度」缓存到 `data/thumbs`。一张 14MB 的照片会变成约 12KB。

这两个依赖是可选的，缺失时接口返回 501，前端自动退回「原图 / 浏览器端抓帧」。安装方式（在 NAS 上执行一次即可，装进挂载目录所以重建容器不会丢）：

```bash
docker run --rm -v /vol4/1000/docker/fnfiledesk:/app -w /app \
  --registry https://registry.npmmirror.com \
  node:20-alpine sh -c "npm install --prefix /app --registry=https://registry.npmmirror.com sharp @ffmpeg-installer/ffmpeg"
```

## 本地开发

只需要 Node.js 20+：

```bash
npm ci
npm run dev          # Vite + 内置 /api，指向默认 /mnt
```

本地没有 `/mnt` 时可以指向测试目录：

```bash
FN_MOUNT=.dev-mnt FN_DATA=.dev-data npm run dev
```

想在本地也看到真实缩略图，需要临时装两个可选依赖（不进 package.json）：

```bash
npm install --no-save sharp @ffmpeg-installer/ffmpeg
```

生产模式（单进程，等同容器内运行）：

```bash
npm run build
FN_MOUNT=.dev-mnt FN_DATA=.dev-data PORT=4399 npm start
```

## 功能

- 自建账号：首次初始化管理员、登录、修改密码、退出全部设备、管理员增删用户
- 回收站与审计日志（管理员）
- 目录浏览：网格 / 列表、排序、过滤、路径输入、前进后退、收藏夹、目录树
- 操作：新建文件夹、重命名、复制、移动、删除（先进回收站，可还原 / 彻底删除）
- 上传：文件选择、文件夹递归上传、拖拽上传；同名覆盖
- 下载：单文件流式下载，多选或文件夹自动打包 ZIP（UTF-8 文件名）
- 预览：图片直出原图，视频走 Range 支持拖动进度
- 快捷键：Ctrl+A/C/X/V、F2、Delete、F5、Alt+↑、Ctrl+L、右键菜单、拖框多选

## 安全

已做的加固：

- 路径沙箱：所有路径经 `resolvePath` + `realpathSync` 校验；新建 / 重命名 / 上传的文件名禁止分隔符、控制字符与 `..`，拼接后再做一次越界校验
- 会话：HMAC 签名 Cookie（`HttpOnly; SameSite=Lax`，HTTPS 下加 `Secure`），令牌带会话版本号，改密 / 删除用户 / 「退出全部设备」会让旧令牌立即失效；管理员可轮换签名密钥
- 登录限速：同一账号 10 分钟内最多失败 5 次、同一 IP 20 次，超限返回 429 与 `Retry-After`；未知用户名也会跑一遍 scrypt，避免用响应时间枚举账号；密码最少 8 位
- 响应头：`nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、COOP/CORP、页面 CSP；卷内文件响应一律带 `Content-Security-Policy: sandbox`，HTML/JS/XML 等类型强制下载（防存储型 XSS）
- 写接口校验 `Origin`，挡住同 IP 其他端口应用发起的跨站请求
- 进程级兜底：畸形 URL、畸形 Cookie、任何未捕获异常都只记日志，不会让服务退出
- 降权运行（见上文「权限」）、删除进回收站、全量写操作审计

仍然需要注意：

- **HTTP 是明文的**。局域网内任何设备都能嗅探会话 Cookie，务必只在内网暴露，或在前面放 Caddy / Nginx 上 TLS（届时设 `FN_TRUST_PROXY=1`，Cookie 会自动带 `Secure`）。
- 所有账号对所有挂载卷都是可读可写可删，没有只读角色和路径 ACL。
- 卷里的文件本身不受保护：能往卷里放文件的人，等于能影响所有登录用户看到的目录树。
- 挂载什么就能看到什么：根目录等于 `/mnt`，卷内的用户目录（`1000`、`1002` 等）也会显示；`@*`、`thumb`、`lost+found` 等系统目录会被过滤。
- 新增存储卷需要重建容器补 `--mount`，目录内容无需配置，刷新即可看到。
- 删除默认进回收站（`<卷>/.filedesk-trash`），「彻底删除」是物理删除。
- ZIP 采用存储方式（不压缩），打包大目录时速度取决于磁盘。
- HEIC、RAW 等在浏览器中无法直接解码的格式会无法预览。

## 代码结构

- `server/api.mjs`：账号体系（scrypt + HMAC Cookie）、路径解析、目录读写、回收站、上传下载、流式 ZIP、Range。
- `server/security.mjs`：安全响应头、审计日志、登录限速、客户端识别、启动降权。
- `server/standalone.mjs`：静态文件 + `/api` 的独立 HTTP 服务，容器入口。
- `server/vite-plugin.mjs`：开发模式下把 `/api` 挂进 Vite 中间件。
- `src/App.tsx`：主界面与交互。
- `src/AccountPanel.tsx`：登录、创建管理员、改密、用户管理。
- `src/webApi.ts`：前端调用层，封装 `/api` 请求与浏览器上传下载。
- `src-tauri/`：早期桌面版遗留代码，Web 版不需要。
