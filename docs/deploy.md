# 部署与运维指南

> 公网上线先阅读 [安全边界与管理入口隔离](security.md)。当前 Docker 默认只向宿主机回环地址发布端口；生产环境必须设置 `ADMIN_TOKEN`。

## Docker Compose 一键部署（推荐）

本项目使用 `node:24-alpine` 单容器运行（成品镜像 ~340 MB），内置 Node.js 原生 `node:sqlite`（WAL 模式，自动增量迁移至 Schema v32），无需外接 PostgreSQL / Redis，且设置了 V8 堆与 SQLite 缓存限制，主服务容器实测常驻内存约 **80–100 MiB**。

### 用官方镜像（不构建）

镜像已发布到 Docker Hub：`zichuanlan/freebie-radar`。`latest` 跟随最新构建，同时按 GitHub Release 打 `v1.1.4` 这类版本标签、按构建提交打 git 短 SHA 标签（如 `19eb371`），生产环境建议固定版本标签。

```bash
# 最省事：不 clone、不构建
docker run -d --name radar --restart unless-stopped \
  -p 127.0.0.1:8788:8788 \
  -v radar-data:/data \
  -e TZ=Asia/Shanghai \
  -e ADMIN_TOKEN=<24 位随机串> \
  zichuanlan/freebie-radar:latest
```

用 compose 管理则把镜像版本写进 `.env`，`docker compose pull` 只拉取、不构建：

```bash
git clone https://github.com/ZiChuanLan/freebie-radar.git
cd freebie-radar
cp .env.example .env
# 可选：固定版本而非 latest（默认 zichuanlan/freebie-radar:latest）
# echo "RADAR_IMAGE=zichuanlan/freebie-radar:v1.1.4" >> .env
docker compose pull
docker compose up -d
```

`docker compose` 里 `build: .` 与 `image:` 同时存在：镜像已在本地就用本地，缺失时 `up` 会自动构建；要强制按源码重建用 `docker compose up -d --build`。

### 从源码构建

```bash
git clone https://github.com/ZiChuanLan/freebie-radar.git
cd freebie-radar

# 可选：复制并编辑环境变量（配置 ADMIN_TOKEN / Telegram 推送 / 代理等）
cp .env.example .env

# 启动主服务（会自动建表；不设 ADMIN_TOKEN 时生产管理区锁定）
docker compose up -d --build
```

验证健康检查：

```bash
curl http://127.0.0.1:8788/health
# {"ok":true,"version":"1.1.4",...}
```

### 可选：拉起 FlareSolverr 过 Cloudflare 护盾

大多数数据源（包括 `linux.do` RSS、OpenRouter、Epic、Steam、GamerPower、NodeSeek RSS 等）均可由容器内 `curl` / `fetch` 直连。如果你开启了需要复杂 Cloudflare 挑战的站点，可启用内置的 `cf` profile：

```bash
# 在 .env 中添加：FLARESOLVERR_URL=http://flaresolverr:8191
docker compose --profile cf up -d --build
```

> 服务已内置会话空闲 **90 秒** 自动销毁释放浏览器内存的机制，避免空闲时长期占用数百 MB RAM。

## 环境变量速查

`.env` 只管进程级变量；AI 模型、提示词、推送路由、屏蔽词等策略都在网页管理区热改，重启不丢。

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `PORT` / `HOST` | `8788` / `0.0.0.0` | HTTP 监听端口与地址 |
| `DATABASE_PATH` | `./data/radar.db` | SQLite 路径（Docker 内固定 `/data/radar.db`） |
| `ADMIN_TOKEN` | 留空（开放） | 管理区密码；**部署到公网强烈建议设置强密码** |
| `ADMIN_HOSTS` | 留空 | 绑定专用管理域名，其他域名访问管理接口一律拒绝 |
| `FLARESOLVERR_URL` | 留空 | FlareSolverr 地址，如 `http://flaresolverr:8191` |
| `HTTP_PROXY` / `HTTPS_PROXY` | 留空 | 采集出口代理（海外服务器可留空） |
| `PUSH_CHANNEL` | `none` | 设为 `telegram` 启用推送 |
| `TELEGRAM_BOT_TOKEN` | 留空 | Telegram Bot Token（`@BotFather` 获取） |
| `TELEGRAM_CHAT_ID` | 留空 | 接收推送的个人/群组 Chat ID |
| `TELEGRAM_PROXY` | 留空 | 仅用于 Telegram 推送的代理 |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | 留空 | 首次启动默认 AI 参数，之后推荐在网页「AI 引擎」修改 |
| `AI_PROTOCOL` | 留空 | 留空沿用 Chat Completions（`/chat/completions`）；`response` 用 Responses（`/responses`）；`anthropic` 用 Anthropic Messages（`/messages`）。基础地址保留 `/v1`，不含具体接口路径 |
| `PROMPT_URL` / `PROMPT_EXTRA_URL` | 留空 | 云端提示词地址（system / extra），改口径不用发版，见 [AI 语义审核](ai.md#云端提示词) |
| `PROMPT_SYNC_MINUTES` | `0` | 云端提示词轮询间隔（分钟），`0` 只在启动时同步一次 |
| `INGEST_TOKEN` | 留空（禁止写入） | 给 `scripts/pw-collect.mjs` 或油猴脚本回传数据的 Bearer Token |
| `GITHUB_TOKEN` | 留空 | 可选，将 GitHub 采集限额从 60/h 提升到 5000/h |
| `ENABLE_SCHEDULER` | `true` | 是否开启内置采集、攒批、每日精选与清理调度 |
| `DAILY_CRON` / `DAILY_TOP_N` | `30 8 * * *` / `12` | 每日精选生成时间与条数 |
| `SITE_MODE` | `auto` | 一键切换部署形态，见下 |
| `GUEST_HIDDEN_CATEGORIES` | `pan,course` | 公开站对未登录访客隐藏的分类；自部署模式自动失效 |
| `LOGIN_REQUIRED` | `0` | 公开站登录墙：`1` 时未登录访客只看得到登录页，数据接口一律 401；只在 `SITE_MODE=public` 且配好任一登录方式时生效，`selfhost` 自动忽略 |
| `SITE_FEED_TOKEN` | 首次启动自动生成 | 登录墙开启时 `/rss.xml` 需要的站点级 token；留空则生成后写入 `settings` 表，管理区可重置 |
| `EPIC_CLAIMER_URL` | 留空 | 单独部署的 Epic 领取器地址，配上才显示入口卡片 |
| `SLOW_QUERY_MS` | `0`（关） | 排障开关：打印耗时超过该阈值的 SQL（prepare 与执行分开记）。定位「某条查询变慢」用 |
| `EVENT_LOOP_LAG_MS` | `0`（关） | 排障开关：主线程被同步代码占住超过该阈值时打印「阻塞多少毫秒 + 当时在处理哪个请求」。定位「不是 SQL 慢而是同步 JS 把事件循环堵住」用，见 [perf.md](perf.md) |
| `DB_BUSY_TIMEOUT_MS` | `2000` | 常态下等 SQLite 写锁的上限（毫秒）。`node:sqlite` 是同步的，等待期间整个进程不响应任何请求，所以默认压到 2 秒：撞上别的进程的长事务时快速失败并让调用方重试。采集/CLI 这类批处理进程可以单独调大。见 [perf.md](perf.md) 第 6 节 |
### 公开站 vs 自部署：只改一个变量

`SITE_MODE` 决定整个站点的形态，其余配置会自动跟随：

| | `SITE_MODE=selfhost`（自部署自用） | `SITE_MODE=public`（公开演示站） |
|---|---|---|
| 登录按钮 | 不显示，无需配 OAuth | 显示，需配 LINUX DO / GitHub OAuth |
| 收藏/已读/屏蔽词 | 全局共享，存在本地 | 按登录用户隔离 |
| 网盘/网课分类 | **全部可见** | 未登录访客不可见 |
| 个人 RSS / Telegram Bot | 不需要 | 支持每个用户绑定自己的 |

`auto`（默认）会看有没有配 OAuth：配了就按 `public` 跑，没配就按 `selfhost` 跑。

所以自部署只要不填 OAuth 凭据，什么都不用改；想跑公开站就填 OAuth 并设 `SITE_MODE=public`。**不需要分别设置登录开关和分类可见性** —— `GUEST_HIDDEN_CATEGORIES` 只在 `public` 模式下生效，`selfhost` 下自动忽略。

公开站若想连网盘/网课分类也公开（自行承担版权合规责任），设 `GUEST_HIDDEN_CATEGORIES=`（空值）即可。

这条限制覆盖**所有未登录可取的公开通道**：网页列表与统计、`/api/export`、`/rss.xml`（`/api/rss`）、`/api/digests/:date`、`/api/items/:id`、`/api/items/:id/related`、`/api/hot`。隐藏分类的条目在详情里直接 404、在「其它来源报道」里返回空列表（避免按 id 枚举把内容整份拉走），其它分类的详情照旧返回正文；热点报告把隐藏分类在查询层剔除，并且缓存键带上这组分类，不会把游客的过滤结果发给登录用户。日报/周报的正文与热词在**生成期**就按这个口径生成，不靠响应时过滤。登录用户的个人 token 源按账号口径，不受这条限制——见 [公开站：登录与个人隔离](accounts.md) 第 6 节。


### 登录墙：不开放注册，也要登录才可见

`LOGIN_REQUIRED=1` 让公开站变成「必须先登录」：未登录访客首屏只有登录页，读接口一律 `401 {"error":"login_required"}`。它**不是第三种站点形态**，只是叠在 `SITE_MODE=public` 上的一个开关；`selfhost` 下设置会被忽略，启动日志会写明原因（`LOGIN_REQUIRED=1 未生效：SITE_MODE=selfhost ...`）。

拦截范围（deny by default，只有下面这些放行）：

| 放行 | 原因 |
|---|---|
| `/api/auth/*`、`/api/auth/check`、OAuth 回调、`/api/auth/dev-login` | 不放行就没人能登录 |
| `/api/site/bootstrap` | 前端第一屏要判断「是否登录墙、当前是谁」 |
| `/api/ingest` | 自带 `INGEST_TOKEN`，是采集器回传而不是读接口 |
| `/health`、静态资源 | 不在 `/api/*`、`/rss` 前缀里 |
| 管理员（`ADMIN_TOKEN`） | 那是另一套凭据，不是成员权限。登录页底部的「站长？/ 管理员登录」进 `#admin`，两侧都按 isAdmin 放行 |

其余出口——`/api/items`、`/api/items/:id`、`/api/items/:id/related`、`/api/stats`、`/api/hot`、`/api/digests`、`/api/digests/:date`、`/api/taxonomy`、`/api/export`、`/api/sources`、`/rss.xml`、`/api/rss`——未登录一律 401。守卫只有一处实现（`src/server/login-wall.ts` 的 `loginWallReject`），新增读接口不用手写一遍，默认就被挡住。

**最小部署步骤**：

```env
SITE_MODE=public
LOGIN_REQUIRED=1
LINUXDO_CLIENT_ID=...          # 或 GITHUB_CLIENT_ID/SECRET；两个都不配，登录墙不会生效
LINUXDO_CLIENT_SECRET=...
ADMIN_TOKEN=<够长的随机串>      # 否则管理区锁死，连自己都改不了设置
# SITE_FEED_TOKEN 留空即可：首次启动自动生成并写进 settings 表
```

1. 配好一种登录方式（OAuth）并设 `LOGIN_REQUIRED=1`，重启。
2. 访问首页应当只看到登录页；直接 `curl /api/items` 应当得到 401。
3. 进「管理区 → 站点设置 → 登录墙」复制站点级 Feed 链接（`/rss.xml?token=...`）分发；泄漏时点「重置」，旧链接立即失效。
4. 若把 `SITE_FEED_TOKEN` 写死在环境变量里，面板只能读取不能重置（接口返回 409），换 token 要改部署配置并重启。
5. 站长自己想进后台：登录页底部「站长？ / 管理员登录」→ `#admin` → 填 `ADMIN_TOKEN`。这条路径只认管理凭据，不会给游客任何成员权限。

登录墙开启时 `/rss.xml` 与 `/api/rss` 的行为：无 `token` 的未登录请求 401，错 token 401，对 token 200；**已登录成员不需要 token**（站内 RSS 弹窗发的就是无 token 链接）。关闭 `LOGIN_REQUIRED` 时 `/rss.xml` 完全回到改动前：任何人不带 token 都能读。

### 镜像标签

| 标签 | 含义 |
|---|---|
| `latest` | 最新构建（跟主干） |
| `v1.3.0` | 对应 GitHub Release / git tag，生产环境建议固定到这种 |
| `19eb371` | 构建时的 git 短 SHA，可精确回滚到某次提交 |

镜像基于 `node:24-alpine` 多阶段构建，运行时只保留生产依赖与 `dist/web`，常驻内存约 80–100 MiB。

## 反向代理（Nginx / Caddy）

建议使用 Caddy 或 Nginx 配置 HTTPS 反代并设置强 `ADMIN_TOKEN`：

```caddyfile
radar.example.com {
    reverse_proxy 127.0.0.1:8788
}
```

## 常用运维命令

```bash
cd freebie-radar

# 查看实时采集与推送日志
docker compose logs -f --tail 50

# 手动全量采集一次 / 或采集指定源
docker compose exec radar node --no-warnings src/server/cli.ts collect
docker compose exec radar node --no-warnings src/server/cli.ts collect linuxdo-welfare

# 批量 AI 补审或重审（pending | recent | rejected）
docker compose exec radar node --no-warnings src/server/cli.ts ai-review 100 pending

# 重新生成今日精选（--dry-run 只预览不写入/推送）
docker compose exec radar node --no-warnings src/server/cli.ts daily --dry-run

# 用镜像升级（推荐固定版本标签）
docker compose pull
docker compose up -d

# 从源码升级（数据保存在 ./data/radar.db 不会丢失）
git pull origin main
docker compose up -d --build
```

## 推送语义：at-least-once

推送队列（`push_pending` + `push_pending_claims`）是 **at-least-once**，不是恰好一次：

- 发送成功后，删待发行、删认领、写 `items.pushed_at` 在**同一个事务**里完成，崩溃窗口只有「HTTP 请求返回 → 事务提交」这一瞬；
- 如果进程正好在这个窗口里被杀掉，认领行不会被清理，**5 分钟租期**后同一条会被重新认领并再发一次；
- 数据库与推送是两个系统，没有跨系统事务，所以「零重复」做不到；宁可重复一条，也不要静默丢一条。
- 一次 flush 的正文超过 Telegram 4096 上限时会**按条目边界切成多段**依次发送，每段单独落库：某段失败只把该段的条目留在队列，已成功段落的条目不会再发；
- 失败分两类：网络 / 5xx / 429 计入 `attempts`（8 次后放弃，`push_pending.last_error` 保留），4xx（400 正文超限、401 token 失效、403 bot 被踢、404 chat 不存在）属于配置问题，**一次都不重试**，标记落在 `push_permanent_failures`，两类都在推送面板上计数；
- 个人投递（`user_push_deliveries`）同样先认领再发送：`status='queued'` 用条件 UPDATE 改成 `sending`（`changes === 1` 才算拿到），发送成功写 `sent`、失败回 `queued`（可重试）或 `failed`（永久），崩溃留下的 `sending` 超过 5 分钟租期会复位成 `queued`（认领时间在 `user_push_delivery_claims`）。

要消除重复只能靠下游幂等（例如按 `item.id` 去重）。排查重复推送时先看 `push_pending_claims.claimed_by` 与 `push_log`，再确认是否发生过重启。
## 公开站的日报与周报

- 日报/周报正文在**生成时**固化到 `digests.payload.text`；公开站（`SITE_MODE=public`）对未登录游客返回的
  是**按游客可见条目重写**的版本：隐藏分类（`GUEST_HIDDEN_CATEGORIES`，默认网盘/网课）的标题不会出现在正文里。
- 周报的区间与热词都取**存档**值（`payload.range` / `payload.hotWords`），不会在响应时刻重算。
- **游客版不出热词段**：热词是聚合结果，存档里只有词本身、没有出处条目，无法可靠地按可见性逐词过滤；
  与其冒险泄露某个隐藏条目的标题词，不如整段省略。登录用户与自建站仍看到完整的热词行。
## 登录态站点接入（知乎 / 小红书 / 小黑盒）

这三类站点要求浏览器会话与前端动态签名，采用 **零 Cookie 上传** 方案：

1. 在你自己的桌面电脑或带图形界面的环境运行回环助手：
   ```bash
   HELPER_HOST=0.0.0.0 SERVER_URL=https://your-radar-domain.com INGEST_TOKEN=your_token node scripts/pw-collect.mjs serve
   ```
   - **不要在雷达容器里跑**：运行时镜像只 `COPY` 了 `dist`、`src/server`、`src/shared`，既没有 `scripts/pw-collect.mjs` 也没有 Playwright（它是 devDependency），在容器里执行只会 `MODULE_NOT_FOUND`（issue #17 就是这么踩的）。请在自己的机器、仓库目录里跑。
   - 助手监听 **18789**（`HELPER_PORT` 可覆盖），不是 18790；`8788` 只是雷达网页本体。
   - 在后台「数据源运维 → Cookie 托管」填 `http://<那台机器的 IP>:18789`（只有同机才用 `127.0.0.1`），并确保打开雷达的浏览器能直连这个端口。
   - **跨机访问必须显式设 `HELPER_HOST=0.0.0.0`**（默认只监听 `127.0.0.1`，别的机器连不上），并放行那台机器的防火墙 / 云安全组的 18789 端口。
2. 打开雷达网页「数据源运维」，点击对应源的 **「扫码登录」** 按钮：会跳往本地 `http://127.0.0.1:18789/login` 弹窗扫码；登录成功后自动采集一轮公开帖子推入 `/api/ingest`，**立即关闭浏览器释放全部内存并跳回雷达页面**。
3. 不想安装 Node / Playwright 的用户，也可在「数据源运维 → 登录态接入」中一键复制 **Tampermonkey 油猴脚本**，直接在日常浏览器里触发回传。

## 站点形态与外部工具入口

- **单人自建 vs 公开站（`SITE_MODE`）**：默认 `auto`（配齐 LINUX DO / GitHub OAuth 凭据即按公开站运行，否则按单人自建）。公开站账号隔离、邀请码与个人 Bot/RSS 详见 [公开站：登录与个人隔离](accounts.md)。
- **外部工具（`EPIC_CLAIMER_URL`）**：若单独部署了 Epic 喜加一领取器，在 `.env` 配置 `EPIC_CLAIMER_URL=https://你的领取器地址` 后，会在「数据源运维 → 外部工具」显示快捷入口卡片；未配置时不渲染。

