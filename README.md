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
# 上传 dist/index.html、dist/assets/*、dist/boot.js、dist/preview.{html,js,css}、
# server/api.mjs、server/album.mjs、server/security.mjs、server/thumbs.mjs、server/standalone.mjs 到部署目录
fnos-cli --profile home --host 192.168.3.3 --port 5667 --tls-insecure \
  docker container restart fnfiledesk-web --yes
```

上传覆盖必须用 `--overwrite replace`，`rename` 只会生成 `xxx_1` 副本。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `FN_MOUNT` | `/mnt` | 卷挂载根目录，容器内即 `/mnt/vol4`、`/mnt/vol5` |
| `FN_DATA` | `<cwd>/data` | 账号、密钥、缩略图缓存目录，容器里必须指到挂载卷上 |
| `FN_THUMBS` | `<FN_DATA>/thumbs` | 缩略图缓存目录，上限 512MB，超出后按最久未访问清理 |
| `PORT` | `1420` | 监听端口 |
| `FN_DIST` | `<repo>/dist` | 静态文件目录 |
| `FN_TRASH_DAYS` | `30` | 回收站保留天数，0 表示不自动清理 |
| `FN_RUN_UID` | `1000` | 进程启动后降权到的 uid（容器以 root 启动时生效） |
| `FN_RUN_GID` | 同 `FN_RUN_UID` | 降权到的 gid |
| `FN_DROP_PRIVILEGES` | `1` | 设为 `0` 关闭降权（卷文件属主不允许时用） |
| `FN_TRUST_PROXY` | `0` | 信任哪些反代来源：`0` 关闭；`1` 信任所有来源（兼容旧行为，直连时不要开）；推荐填反代地址列表如 `172.17.0.1,127.0.0.1`，只信任这些来源的 `X-Forwarded-For` / `X-Forwarded-Proto`，并取链上最靠近客户端的地址 |
| `FN_SECURE_COOKIE` | `0` | 置 1 时给会话 Cookie 加 `Secure`（必须已有 HTTPS） |
| `FN_MAX_UPLOAD` | `68719476736` | 单文件上传上限（字节），默认 64GB，`0` 不限制 |
| `FN_THUMB_CONCURRENCY` | `2` | 缩略图/视频抽帧并发上限，保护 NAS CPU |
| `FN_THUMB_SWEEP_MS` | `600000` | 缩略图缓存体积检查间隔（毫秒），默认 10 分钟 |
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

网格视图不再把原图当缩略图，改由服务端生成：图片用 `sharp` 缩放到 360/420/560 像素的 WebP，视频用 `ffmpeg` 抓第 3 秒的一帧存成 JPEG，结果按「路径 + 修改时间 + 大小 + 宽度」缓存到 `data/thumbs`。一张 14MB 的照片会变成约 12KB。全屏查看器与相册默认请求 2048px 预览，服务端不再把它截成 1280px。

这两个依赖是可选的，缺失时接口返回 501。视频网格可退回浏览器按需抓帧；图片网格只显示失败占位，不能因预览失败自动下载原图。安装方式（在 NAS 上执行一次即可，装进挂载目录所以重建容器不会丢）：

```bash
docker run --rm -v /vol4/1000/docker/fnfiledesk:/app -w /app \
  --registry https://registry.npmmirror.com \
  node:20-alpine sh -c "npm install --prefix /app --registry=https://registry.npmmirror.com sharp @ffmpeg-installer/ffmpeg"
```

## 相册

时间轴相册：管理员指定若干目录，服务端递归扫描并按**拍摄时间**建立索引，前端按天分组展示。

配置入口：「我的 → 相册设置」（管理员）。填挂载点内的绝对路径（如 `/vol1/1000/照片`），保存后点「开始扫描」。

### 拍摄时间怎么来

优先级从高到低，每条记录都带 `source` 字段说明来源：

1. EXIF `DateTimeOriginal`（有 `OffsetTimeOriginal` 时按它换算时区，没有就按服务器时区）
2. EXIF `CreateDate` / 视频 `creation time`
3. 文件名里的日期：`IMG_20240101_120000`、`2024-01-01 12.00.00`、微信 `mmexport<13 位毫秒>`
4. 文件修改时间

解析用 `exifr`（纯 JS，无原生依赖）。装不上时自动退到第 3、4 级，设置页会给出提示。

### 三块数据

| 位置 | 内容 | 说明 |
|---|---|---|
| `data/album/config.json` | 目录列表、开关、容量上限 | 管理员可改 |
| `data/album/index.json` | 索引（路径、拍摄时间、宽高、时长） | 3 万条约 5MB，扫描后整体原子替换 |
| `data/album/{thumb,preview}` | 400px 缩略图 + 2K 预览 | **不走** `data/thumbs` 的 512MB LRU |

索引全量放内存（`Map` + 按时间倒序的数组），时间轴分页用「拍摄时间|路径」游标，
同秒多张不会丢。扫描是增量的：大小和修改时间没变的文件直接复用旧记录，不重读 EXIF。

游标定位用二分查找（不是 `findIndex`），`kind` 过滤后的派生视图和月份聚合都带缓存，
索引重排时一起作废。3 万张实测：索引 4MB、启动加载约 40ms、单页分页 0.26ms、堆增约 10MB
（`node scripts/bench-album.mjs 30000`）。

### 时间轴：年月跳转与窗口化

- **年月跳转**：点相册标题打开月份面板（按年分组、带每月张数），选某月直接从那个月开头加载。
  跳转当帧不自动往上补，先把目标月锚定在顶部；但 `nextAfter` 必须保留。手动上拉始终可请求较新日期，用户离开顶部后再回来也会恢复自动补页，不能用一次性触屏门控把列表锁在旧年份。
- **时间轴快滑**：气泡固定在屏幕中部偏左，避开右侧手指；每帧最多处理一次，跨月只保留最后一个请求并中止旧请求。
  缩略图由可见区域观察器按需加载，不能一次发出整窗口的请求；失败自动重试一次，占位可轻触重试。
- **窗口化**：已加载条目上限 4000（`Album.tsx` 的 `MAX_ITEMS`）。往下翻超限时丢掉最早的整组，
  往上滚到头时用 `after` 游标反向补齐，所以 3 万张也不会把手机 WebView 的 DOM 撑爆。
- **位置补偿**：增删分组前后锚定视口顶部那张图（`data-path`），按它的位移补 `scrollTop`。
  **不要用 `scrollHeight` 差值** —— 往下追加内容时 scrollTop 本来就不该动，
  只有上方被裁掉才要补，混在一起算会让画面瞬移。
- **切 Tab 不丢位置**：相册组件常驻挂载，切走只 `display:none`，回来恢复滚动位置；
  首次真正显示时才拉数据（`active` prop）。

三个必须知道的坑：

1. 相册页 `.album-page` 是 `position: fixed` + `z-index`，**自带层叠上下文**。
   里面的 `fixed` 浮层永远压不过底部 Tab（`z-index: 40`）。所以：
   年月面板用 `createPortal` 挂到 `body`；多选操作条改成 `position: absolute` 贴在相册页内。
   （早期版本的操作条就是被 Tab 盖住的，截图里只能隐约看到。）
2. 缩略图请求失败（RAW / HEIC 这类 sharp 解不了的格式、缺 ffmpeg 的视频）会 501，
   磁贴要有 `onError` 占位，否则是破图。
3. 长按手势、抬手保护窗口的规则与文件列表一致（见「移动端」小节）。

### 扫描的两种失败模式（都在 `album.scan()` 里处理）

- **卷没挂上**：某个 root 这次不可访问时，记为 `skipped`，**它下面的索引一条都不删**。
  否则容器重启时卷还没就绪，一次扫描就会把 3 万条记录连同拍摄时间全部清空。
- **格式解不了**：`render()` 拿不回来的文件记进失败表（键含 size+mtime，文件变了自动重试），
  预生成不再反复重试同一个坏文件，`photo()` 也直接回空，避免前端每滚一格就解码一次。
  `status().unsupported` 会暴露数量和样本，设置页据此提示。清缓存时失败表一起清空。

### 自动增量扫描

默认每 24 小时一次（`autoScanHours`，设置页可选 只手动 / 6h / 12h / 每天 / 3 天）。
启动后等 90 秒再跑第一次 —— 容器刚起来时卷可能还没挂好，等一等能少扫一次空。
扫完如果预生成没在跑，会自动接着补齐新照片的缩略图。

手动点「开始扫描」也会在扫描结束后自动接预生成：点扫描的人通常就是刚丢进一批新照片。

### 预生成

`album.generate()` 按时间倒序逐张生成（最近拍的先做），走 `thumbs.mjs` 的全局并发闸门，
和按需缩略图共享 CPU 预算。缓存超过 `maxBytes`（默认 30GB）自动停下，设置页会提示。
**进度按媒体文件计数**：每项包含缩略图与 2K 预览两档缓存，不能显示成照片数的两倍。
新任务用 `generate.unit="media"` 标识；前端兼容旧后端正在运行的两档任务，发布前端无需中断生成。

容量参考：缩略图约 25KB/张，2K 预览约 200~400KB/张，1 万张合计约 3GB。

### 取图快路径

`photo()` 优先用索引里已记录的 `size + mtime` 直接算缓存 key（`thumbs.lookup()`，只查文件不 stat），
命中就返回，命中不了才走完整渲染。滚动时这个接口最密集，省掉一次 `stat` 实测 0.4ms/次。
索引里的 size/mtime 和实际文件不一致时最多脏一次，下次扫描就修正。

### 接口

| 方法 | 路由 | 说明 |
|---|---|---|
| GET | `/api/album/status` | 索引量、扫描与预生成进度、缓存占用 |
| GET | `/api/album/timeline` | `before` / `after` / `at=YYYY-MM` + `limit`，返回按天分组 |
| GET | `/api/album/months` | 按月聚合计数，供年月跳转 |
| GET | `/api/album/photo` | `path` + `w`，缩略图或 2K 预览直出 |
| GET / POST | `/api/album/config` | 管理员读写配置 |
| POST | `/api/album/scan` | 触发增量扫描（后台跑，接口立即返回） |
| POST | `/api/album/generate` / `/pause` | 预生成与暂停 |
| POST | `/api/album/cache/clear` | 清空缓存 |

### 验收脚本（本地）

```bash
npm run test:album                    # 时间轴 18 项 + 扫描健壮性 18 项
npm run bench:album                   # 3 万条索引压测
npm run test:gestures                 # 手势数学 20 项（纯函数，无需服务）
node scripts/verify-album-window.mjs  # 窗口化、位置补偿、年月跳转、Tab 往返、层级、兜底
node scripts/verify-album-scrub.mjs   # 慢网跨月、请求取消、缩略图、反向补页、气泡避手（默认 1462）
# 可用环境变量指定目标：APP_URL、ALBUM_OLD_MONTH、ALBUM_OLDER_MONTH、
# ALBUM_RECENT_MONTH、ALBUM_TARGET_YEAR；专项回归应包含 2021 → 2022。
node scripts/verify-media-loading.mjs # 两入口默认 2K、横滑无原图、主动原图、缩略图失败占位
node scripts/verify-media-viewer.mjs  # 全屏查看器：沉浸态、点击显隐、双指缩放、翻页、原图
node scripts/verify-back.mjs          # 相册内返回键层级
node scripts/verify-back-tab.mjs      # 相册在后台不吞返回键
node scripts/verify-picker.mjs        # 相册目录选择器
```

CDP 系列需要一个装满照片的本地实例（`FN_MOUNT=... FN_DATA=... PORT=1461 node server/standalone.mjs`）
和开着 `--remote-debugging-port=9340` 的浏览器。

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

## 移动端

同一套前端，不分叉：`useIsMobile()`（`matchMedia("(max-width: 760px)")`）命中后切到竖屏外壳，
`src/mobile.css` 的规则全部挂在 `.app.mobile` 下，桌面端零影响。

- 单列布局 + 底部 Tab（文件 / 收藏 / 传输 / 我的），侧栏收起成「收藏与位置」页
- 10 个工具栏按钮收进悬浮按钮 + 底部动作面板（bottom sheet）
- 5 列表格改成两行式单列（文件名 + 大小·时间副行），网格改三列方形磁贴
- 触屏语义：长按 450ms 进多选，多选态单击切换勾选，单击打开；图片查看器支持左右滑动翻页
- 适配 `env(safe-area-inset-*)`、`100dvh`，用 `@media (hover: none)` 清掉残余 hover

**长按的两条硬约束**（改这里之前务必看）：

1. 计时器必须容忍手指抖动。手指按下必然有 1~2px 位移，容差给到 14px 才取消，
   否则 `pointermove` 会把计时器清掉，长按永远等不到 450ms。
2. 手势走 touch 通道（`touchstart/touchmove/touchend`），pointer 只处理鼠标和触控笔。
   WebView 长按会弹文本选择、打断 pointer 序列，pointer 单通道在真机上不可靠。

长按触发后会立刻出现底部操作条，手指抬起产生的那次 click 会落在新元素上。
`selectArmedAt` 是为此设的 420ms 保护窗口：窗口内的 click 一律忽略，避免刚选中就被取消或误触按钮。
面板遮罩同理，用 `pointerdown` 关闭而不是 `click`。

**滚动只有一个容器**：`.file-area`。它的高度由 `.app.mobile main` → `.content-wrap` → `.file-area`
这条链上的 `flex: 1` + `min-height: 0` 锁死，少任何一层 `min-height: 0`，元素都会被内容撑高，
滚动条永远不触发（症状就是「页面拖不动」）。底部固定 Tab 栏占 54px，所以 `.file-area`
要留 `padding-bottom: calc(62px + env(safe-area-inset-bottom))`，否则最后一行被压在 Tab 下面点不到。

### 全屏查看器（照片 + 视频）

`src/MediaViewer.tsx`，照片和视频共用一套，因为原生相册里它们本来就在同一条时间轴上。

交互约定：

- **打开即沉浸**：连系统状态栏和导航栏一起隐藏，画面上没有任何文字 UI
- **点一下才出现 UI**：顶栏（关闭 / 文件名 / 拍摄时间 / 下载）和底栏（查看原图 / 旋转）淡入，再点收起
- **双指缩放跟手**：以两指中点为锚，缩放和平移同时跟随；松手低于 1.08 倍自动归位
- **1 倍时单指拖动换张，放大后单指拖动平移**；拖动跟手位移，松手按「距离 + 速度」决定翻页或回弹
- **照片默认 2K 预览**，点「查看原图」才拉 `/api/fs/raw`；原图加载失败会静默退回预览
- **视频点开即播**，进度条 / 播放键随点击出现

三个实现上必须知道的点：

1. **手势数学单独放在 `src/photoGestures.ts`**，纯函数，有 20 条单测
   （`node --experimental-strip-types scripts/test-photo-gestures.mjs`）。
   `zoomAt` 的锚点公式、`clampPan` 的旋转取宽高互换，都不适合写在组件里边试边调。
2. **顶栏底栏始终挂载，靠 CSS 淡入淡出**。条件渲染会让每次点击都重建节点，动画和焦点都丢。
   但要注意 `.mv-head` / `.mv-foot` 共用定位样式，必须显式写 `top: auto` / `bottom: auto` ——
   否则绝对定位元素被 top/bottom 同时夹住，高度会被锁成剩余空间（实测 37px，38px 的按钮直接被裁出屏幕）。
3. **查看器是 portal 到 body 的**，但手势结束后浏览器补发的 click 的 target 可能仍指向底下的相册图块，
   图块的 onClick 会把查看器关掉（症状是「点一下照片就没了」）。
   所以 `.mv` 上加了 `onClickCapture` 截断 click 冒泡（顶栏/底栏/翻页按钮除外）。

### 真全屏为什么要改 APK

网页里的 Fullscreen API 在 Android WebView 中**不会隐藏系统状态栏和导航栏**，
只有原生的 `setSystemUiVisibility` + `SYSTEM_UI_FLAG_IMMERSIVE_STICKY` 能做到。
所以 `src/fullscreen.ts` 做了一层桥：

- 原生壳里调 `FileDeskBridge.setImmersive(true/false)`
- 纯浏览器里退化为 Fullscreen API
- **引用计数**：照片和视频查看器可能同时要求全屏，谁先退出不能把另一个的也撤掉

原生侧（`MainActivity.applyImmersive`）进入前保存 `getSystemUiVisibility()`，退出时原样还原；
`applyBarColors` 在沉浸期间直接返回，避免页面同步状态栏颜色时把全屏顶掉。

## Android 客户端

`android/` 是一个零第三方依赖的 WebView 壳。它不打包前端资源，始终加载你配置的服务器地址，
所以后端更新后 App 不必重新发版。

### 构建

前置只有 JDK 17 与 Android SDK（`platforms;android-34`、`build-tools;34.0.0`），不需要 Gradle：

```bash
export ANDROID_HOME=/path/to/android-sdk
export JAVA_HOME=/path/to/jdk-17
node android/make-icons.mjs          # 只有改了 icon.svg 才需要
node android/build.mjs               # 产出 android/release/FnFileDesk-<版本>.apk
node android/build.mjs --publish     # 顺带推到 OSS 并刷新版本清单
```

版本号要改**两处**，构建脚本会校验一致，不一致直接报错停下：

1. `android/version.json` 的 `versionCode`（必须递增）与 `versionName`
2. `android/app/src/main/java/org/hyieq/fnfiledesk/AppInfo.java` 的 `VERSION_NAME`

`notes` 会原样显示在更新弹窗里，所以写用户能看懂的人话，别写 commit message。

构建链路是 `aapt2 compile` → `aapt2 link` → `javac` → `d8` → 写入 `classes.dex` → `zipalign` → `apksigner`，
脚本会额外校验 `resources.arsc` 仍是未压缩存储（API 30+ 安装时会检查这一条）。

签名库在 `android/keystore/fnfiledesk.jks`，口令取 `FD_KEYSTORE_PASS`，默认值写在 `build.mjs` 里。
**这个文件必须跟着仓库活着**：签名一换就无法覆盖安装，只能让用户卸载重装。

### 壳补了哪些WebView 做不到的事

- 服务器地址可配（默认 `https://lanqiao.hyieq.org:8092/`），入口在「我的 → 服务器地址」；连不上时的错误页也能直接改
- `window.FileDeskBridge`：`download(pathsJson, name)` 第一次弹系统文件夹选择器（SAF `ACTION_OPEN_DOCUMENT_TREE`）授权一个目录，
  记在 `SharedPreferences`（`download_dir_uri` + `download_dir_doc_id`）；之后每次下载都打开**应用内文件夹选择器**
  （`showFolderChooser`，基于已授权的 SAF 目录树，从上次保存的文件夹打开，逐级进入/返回/「其他位置…」重新授权），
  不依赖系统选择器对 `EXTRA_INITIAL_URI` 的支持（很多国产 ROM 会忽略它导致每次都回到根目录）。文件用
  `DocumentsContract.createDocument` 写入，带进度框可取消；写入失败时退回 MediaStore 公共「下载/蓝乔文件」目录。
  另有 `checkUpdate()`、`getVersion()`、`openSettings()`、`setStatusBar(color, dark)`

> 应用显示名已改为「蓝乔文件」（`strings.xml` 的 `app_name`、网页 `<title>`、侧栏品牌、桌面窗口标题同步改名）。
- 返回键先问页面（`window.__fdBack()`）：关掉浮层 → 退到上一级目录；页面回 `exit` 表示已经到根目录，
  此时原生提示「已到根目录，再按一次退出」
- 状态栏与导航栏颜色跟随页面主题：页面把背景色和 `data-theme` 同步给原生
- 显式 `setUseWideViewPort(true)`：不打开时部分 WebView 会按宽视口（≈980px）排版，
  760px 断点失效、整站退回桌面版，手机上表现为「列表拖不动」；UA 里的 `FileDeskApp` 作为兜底也会强制走移动端
- 拍照上传：`<input capture>` 触发时把相机挂进文件选择器，写入走自实现的 `FileDeskProvider`
  （一个极简 ContentProvider，因此整个壳不需要 AndroidX）
- UA 带 `FileDeskApp/1.0.0 (Android)`，Web 侧据此把无法内嵌预览的 PDF 换成下载按钮
- **不做 SSL 容错**：证书校验失败直接拦掉，不给「继续访问」的口子

### 应用内更新

版本清单与安装包都在 OSS：

- `oss://cactusbox-games/demo/FnFileDesk/version.json`
- `oss://cactusbox-games/demo/FnFileDesk/FnFileDesk-<版本>.apk.bin`

启动后静默检查一次，也可以在「我的 → 检查更新」手动触发。只有 `versionCode` 大于当前安装包才提示，
下载完先校验 sha256 再交给系统安装器（Android 8.0+ 需要先允许「安装未知应用」）。

两个已经踩过的坑：

- **安装包在 OSS 上必须是 `.apk.bin` 后缀**。阿里云会拦掉 `.apk` 的公网直链
  （`ApkDownloadForbidden`，要求走 CNAME），改后缀就能正常下载；客户端下载完按 `.apk` 落盘，
  完整性由 sha256 兜住。`publish.mjs` 发布后会实测一次能否公读。
- **`version.json` 必须 `Cache-Control: no-cache`**，否则客户端长期读到旧版本号，表现为「怎么点都是最新版」。

手机想直接装，也可以打开 `https://lanqiao.hyieq.org:8092/FnFileDesk-1.0.0.apk`
（NAS 静态目录里放了同一份，sha256 与 OSS 上的一致）。

## 安全

已做的加固：

- 路径沙箱：所有路径经 `resolvePath` 校验；目标不存在时会回溯到最深的已存在祖先做 realpath 再拼回剩余片段，防止「祖先是指向挂载外的符号链接」；所有读写/写操作/下载还额外沿路径逐级 `lstat` 拒绝经过任何符号链接。新建 / 重命名 / 上传的文件名禁止分隔符、控制字符、`..`、以 `.` 或 `@` 开头的隐藏名，拼接后再做一次越界校验
- 会话：HMAC 签名 Cookie（`HttpOnly; SameSite=Lax`，HTTPS 下加 `Secure`），令牌带会话版本号，改密 / 删除用户 / 「退出全部设备」会让旧令牌立即失效；管理员可轮换签名密钥。签名密钥启动时校验长度（≥32 字节），空文件/损坏会自动重建，避免退化为空密钥
- 密码哈希：`scrypt` 异步执行（不阻塞事件循环）；密码 8–256 位；登录同一账号 10 分钟最多失败 5 次、同一 IP 20 次；改密也有独立限速（10 分钟 10 次）；未知用户名也会跑一遍 scrypt，避免用响应时间枚举账号
- 响应头：`nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、COOP/CORP、页面 CSP；卷内文件响应一律带 `Content-Security-Policy: sandbox`，HTML/JS/XML 等类型强制下载（防存储型 XSS）
- 写接口校验 `Origin`，挡住同 IP 其他端口应用发起的跨站请求
- 回收站隔离：列表/读写/下载/重命名/移动/复制都拒绝回收站目录内的项目，用户不能把回收站条目挪走来绕过「只能处理自己删除的项目」；彻底删除（`permanent`）仅管理员可用
- 移动 / 复制：拒绝把目录移入或复制进自身子目录；目标位置已存在同名项目时整体拒绝，不静默覆盖
- 下载：`/api/fs/raw`、`/api/video`、`/api/fs/inline`、ZIP 都不会把 `.filedesk-trash`、`@*` 等隐藏/系统目录打包或读出；ZIP 超过 4GB 或单文件超过 4GB 明确拒绝，不产出溢出包；ZIP 计算使用原生 `zlib.crc32`（无则回退表驱动）
- 流健壮性：上传/下载/ZIP 全部走 `stream.pipeline`，客户端中途断开不会残留临时文件、不会泄漏 fd、不会误把不完整文件重命名为正式文件；上传默认上限 64GB（`FN_MAX_UPLOAD` 可调）
- Android 壳：`isSameServer` 同时校验 scheme/host/port，只允许同协议页面留在 WebView 内（原生桥不会暴露给明文页面）；服务器地址明文 HTTP 只允许私网/本机；更新清单与安装包强制 HTTPS 且必须有 64 位 sha256
- 进程级兜底：畸形 URL、畸形 Cookie、任何未捕获异常都只记日志，不会让服务退出；客户端中途断开不灌审计噪音
- 降权运行（见上文「权限」）、删除进回收站、全量写操作审计；反向代理下的来源 IP 只信任 `FN_TRUST_PROXY` 指定的代理（取转发链最靠近客户端的地址），直连时开 `=1` 允许伪造 IP 绕过限速

仍然需要注意：

- **HTTP 是明文的**。局域网内任何设备都能嗅探会话 Cookie，务必只在内网暴露，或在前面放 Caddy / Nginx 上 TLS（届时设 `FN_TRUST_PROXY=<反代IP>`，Cookie 会自动带 `Secure`）。
- 所有账号对所有挂载卷都是可读可写可删，没有只读角色和路径 ACL。
- 卷里的文件本身不受保护：能往卷里放文件的人，等于能影响所有登录用户看到的目录树。
- 挂载什么就能看到什么：根目录等于 `/mnt`，卷内的用户目录（`1000`、`1002` 等）也会显示；`@*`、`thumb`、`lost+found` 等系统目录会被过滤。
- 新增存储卷需要重建容器补 `--mount`，目录内容无需配置，刷新即可看到。
- 删除默认进回收站（`<卷>/.filedesk-trash`），「彻底删除」仅管理员可用且是物理删除。
- ZIP 采用存储方式（不压缩）、非 ZIP64，单包超过 4GB 会拒绝并提示分批；打包大目录时速度取决于磁盘。
- 缩略图/相册缓存依赖可选的 `sharp` / `ffmpeg` / `exifr`；ffmpeg 抽帧有 20 秒超时，生成失败有 10 分钟负缓存（同一文件不再反复解码）。
- HEIC、RAW 等在浏览器中无法直接解码的格式会无法预览。
- 浏览器下载走「一次票据 + 原生导航」：票 60 秒有效、用后即焚；下载仍在进行时刷新页面会中断当前下载，重新发起即可。

## 代码结构

- `server/api.mjs`：账号体系（scrypt + HMAC Cookie）、路径解析、目录读写、回收站、上传下载、流式 ZIP、Range、下载票据。
- `server/album.mjs`：相册索引、拍摄时间解析、扫描与预生成队列。
- `server/thumbs.mjs`：缩略图渲染（`render()` 可指定输出目录，按需缓存与相册预生成共用，带并发闸门/负缓存/LRU）。
- `server/security.mjs`：安全响应头、审计日志、登录限速、客户端识别、启动降权。
- `server/standalone.mjs`：静态文件 + `/api` 的独立 HTTP 服务，容器入口（ETag/压缩协商、HEAD、压缩缓存）。
- `server/vite-plugin.mjs`：开发模式下把 `/api` 挂进 Vite 中间件。
- `src/App.tsx`：主界面与交互（含移动端外壳与底部 Tab）。
- `src/AccountPanel.tsx`：登录、创建管理员、改密、用户管理。
- `src/webApi.ts`：前端调用层，封装 `/api` 请求与浏览器上传下载（流式导航下载、XHR 上传进度、可取消）。
- `src/useIsMobile.ts`：移动端断点（760px），单一来源。
- `src/mobile.css`：移动端全部样式，规则只在 `.app.mobile` 下生效。
- `src/FileEntry.tsx`：文件行/磁贴，含长按多选与两行式副行。
- `src/ImageViewer.tsx`：图片查看器，含缩放与左右滑动翻页。
- `src/Album.tsx`：时间轴相册（按天分组、游标分页、长按多选）。
- `src/AlbumSettings.tsx`：相册设置（目录、扫描、预生成进度）。
- `src/albumApi.ts` / `src/album.css`：相册接口封装与样式。
- `android/`：Android WebView 壳（`build.mjs` 免 Gradle 构建，`publish.mjs` 发版到 OSS）。
- `scripts/test-server-hardening.mjs`：服务端安全/健壮性回归（起真实服务，39 项用例）。
- `public/boot.js`：启动过渡页（外链脚本，避免被页面 CSP 拦截）。
- 早期 Windows 桌面版（Tauri / MSI / LibVLC 解码器）已移除，只保留 Web + Android 两个形态。
