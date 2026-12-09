# 公开站：登录、个人隔离、个人 Bot 与 RSS

本文只讲「把资源雷达当公开站运营」这一层。单人自建不需要看，行为与以前完全一致。

## 1. 两种站点形态

| `SITE_MODE` | 适用场景 | 收藏 / 已读 / 屏蔽 / 关注词 | 管理区 |
| --- | --- | --- | --- |
| `selfhost` | 自己一个人用、内网用 | 全局（`items.starred`、`block_rules`、`subscriptions`） | 非生产未设 `ADMIN_TOKEN` 时开放；生产锁定 |
| `public` | 给一群人用 | 按登录用户隔离（`user_*` 表）；未登录访客只存浏览器 | **只认 `ADMIN_TOKEN`**，没配就锁死 |
| `auto`（默认） | 懒人模式 | 配齐 LINUX DO 或 GitHub 的 OAuth 凭据 → `public`，否则 `selfhost` | 同上 |

> 关键点：**LINUX DO 登录永远不构成管理权限**。管理员身份只来自 `.env` 里的 `ADMIN_TOKEN`，与 OAuth 完全正交。

## 2. 最小上线配置

```env
SITE_MODE=public
ADMIN_TOKEN=<换成一串足够长的随机密码>

# 在 https://connect.linux.do 申请，回调地址填 https://<你的域名>/api/auth/linuxdo/callback
LINUXDO_CLIENT_ID=
LINUXDO_CLIENT_SECRET=
PUBLIC_BASE_URL=https://<你的域名>

# 不填也行：首次启动自动生成并写入 settings 表，重启后 Session 与已加密的 Bot Token 不会失效
SESSION_SECRET=
```

启动后在「管理区 → 站点设置」里设：

- **登录入口**：开 / 关
- **注册模式**：开放注册 / 邀请码注册（默认）/ 停止新注册
- **最低信任等级**：0–4，低于门槛的 LINUX DO 账号会被挡在登录页
- **关闭登录时是否同步暂停个人端**：维护模式用

> 公开站默认是「邀请码注册」而不是「开放注册」——AI 一审和个人 Bot 推送都要花服务器出口，先控量更稳。

## 3. 邀请码

- 生成：`管理区 → 站点设置 → 生成邀请码`，可设次数（1–10000）、备注、有效期天数，也能指定自定义码（`^[A-Z0-9-]{4,32}$`）
- 核销是原子的：`BEGIN IMMEDIATE` 拿写锁 + 条件 `UPDATE ... WHERE used_count < max_uses`，靠 `changes === 1` 判定成功，并发不会超发
- 两种用法：
  1. 登录前在弹窗里填码 → 授权回调时直接核销建号
  2. 直接登录 → 回调发现是新用户且没带码 → 跳回前端补码（10 分钟签名凭证，过期需重新登录）
- 老用户永远免码；`停止新注册` 只拦新用户

## 3.5 账号密码登录（本地账号）

除了 LINUX DO / GitHub OAuth，站点还支持**账号密码登录**：没有第三方 id、只有用户名与密码的本地账号，或者给已有 OAuth 账号后补一个密码。适合「不想让成员必须注册某个平台」的部署，也是纯内网/自托管的默认登录方式。

判定口径是 **`password_hash IS NOT NULL`**（不再看 `linuxdo_id IS NULL`）：OAuth 账号在「我的 → 账号与密码」里设了密码之后，同样可以在「账号密码」tab 登录，两套入口并存。

### 怎么建账号

站点**不开放自助注册**（定位就是「不开放注册」）。本地账号只有两条来路：

1. 管理区 → 站点设置 → 已注册用户：`POST /api/admin/users/local`（面板上也能建），用户名 `3~32` 位 `[A-Za-z0-9_.-]`，初始密码 `8~128` 位。
2. 管理员给已有 OAuth 账号补一个密码：`POST /api/admin/users/:id/password`（不传 `password` 时生成一次性初始密码，只返回这一次）。

登录入口在登录弹窗/登录页的「账号密码」tab；登录成功后与 OAuth 完全同权（同一个 `sessions` 表、同一套个人状态）。

### 安全细节

| 项 | 做法 |
| --- | --- |
| 哈希 | `node:crypto` 的 `scrypt`，`N=16384 r=8 p=1`（OWASP 下限，16 MiB 内存），每用户 16 字节随机 salt，格式 `scrypt$N$r$p$salt$hash` |
| 校验 | `timingSafeEqual`；参数跟着哈希存，以后调参不用迁移老密码 |
| 账号不存在 | 也走一遍真实 scrypt（`burnPasswordCheck`），否则响应快慢就是「这个用户名有没有注册」的答案 |
| 失败限流 | 同一账号 **或** 同一 IP 5 分钟内 10 次失败 → 锁 5 分钟，返回 `429` + `Retry-After`（内存计数，进程重启即清零） |
| 密码规则 | 8~128 字符；`disabled=1` 的账号密码正确也拒绝登录（403） |
| 先校验后判封禁 | 先验密码再返回「已停用」，避免把封禁状态变成用户名探针 |

### 改密码

- 已登录用户在「我的」页顶部「账号与密码」里改：`POST /api/auth/password/set`。
- **已有密码必须验证旧密码**；OAuth 账号第一次设置密码不需要（当前会话本身就证明身份）。
- 管理员重置会直接覆盖哈希：旧密码立即失效，但已登录的会话不会被踢（登录态与密码是两件事）。

### v42 迁移（老库升级；上游 v41，我方顺延）

`linuxdo_id` 原来是 `INTEGER NOT NULL UNIQUE`，挡住本地账号；SQLite 又不能去掉 `NOT NULL` 或追加 `UNIQUE`，所以 v42 走**重建表**：

```
新建 users_v42（linuxdo_id 可空 + password_hash + password_updated_at）
  → 复制全部行（保留 id）
  → DROP TABLE users
  → ALTER TABLE users_v42 RENAME TO users
  → CREATE UNIQUE INDEX idx_users_local_username    ON users(LOWER(username)) WHERE linuxdo_id IS NULL
  → CREATE UNIQUE INDEX idx_users_password_username ON users(LOWER(username)) WHERE password_hash IS NOT NULL
  → PRAGMA foreign_key_check 确认无悬空引用
```

要点（踩过就知道为什么不能省）：

- `sessions` / `user_item_states` / `invite_redemptions` / `user_push_*` 都 `REFERENCES users(id)`，重建期间必须 `PRAGMA foreign_keys = OFF`（在事务外设置，事务里设置是空操作），否则 `DROP TABLE` 会失败或把子表级联删掉。
- 复制时**保留 id**：外键只认 id，重新分配等于把所有关联打断。
- 两条 `LOWER(username)` 的**部分唯一索引**，各管一段：
  - `idx_users_local_username`（`WHERE linuxdo_id IS NULL`）：本地账号之间不重名，OAuth 账号不参与；
  - `idx_users_password_username`（`WHERE password_hash IS NOT NULL`）：**能密码登录的账号**之间不重名——OAuth 账号后补密码后就进这个集合。
- 同名语义定死为「**先设密码者占用**」：OAuth 账号设密码或管理员重置密码时，若这个用户名已被另一个能密码登录的账号占用，返回 `409`（`该用户名已被其他账号用于密码登录，请换一个用户名或联系管理员`），原账号的密码不受影响。
- 迁移可重复执行：守卫查 `password_hash` 列是否存在，测试会回拨 `PRAGMA user_version` 验一遍。
- 升级后老会话照常有效（`sessions` 行没动），ID 不变。

### 常见问题

**Q：能不能加「注册」按钮？** 不加。账号要么由管理员创建，要么走邀请码 + OAuth；开放注册会让 AI 一审成本与滥用风险直接暴露给公网。

**Q：本地账号的用户名和 OAuth 用户名会冲突吗？** 分两种情况：OAuth 账号**没设密码**时用户名只是展示字段，可以和本地账号同名；**一旦某个账号设了密码**（本地账号，或 OAuth 账号后补密码），它就占用了这个用户名，另一个账号再设同名密码会 `409`。用同一手机号/邮箱做唯一键是另一件事，这里没做。

**Q：忘记密码怎么办？** 管理员在「已注册用户」里重置，或直接在服务器上改 `users.password_hash`（不推荐）；没有邮件找回。

## 4. 个人状态隔离是怎么做的

- 公开站下 `/api/items`、`/api/stats`、条目详情、日报都会按当前登录用户的 `user_item_states` 过滤
- 过滤条件写成自包含的 `EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id ...)`，因为 `merge=1` 时的窗口函数子查询只查 `items` 单表，拿不到外层 JOIN 别名
- 未登录访客：`PATCH /api/items/:id` 一律 401，前端改成本地 `localStorage`（`radar_guest_state_v1`），并在顶栏显示「本机偏好」计数；登录后可以一键合并到账号
- 数据保留策略删除条目时会排除「被任意登录用户收藏」的条目

## 5. 个人 Telegram Bot

用户侧（`我的` 页签）：

1. 在 @BotFather 建 Bot，拿 Token
2. 粘贴 Token → 保存（服务端 AES-256-GCM 加密，接口只回打码值 `123456:AA***9xyz`）
3. 给自己的 Bot 发一句 `/start`，点「探测 Chat ID」自动回填
4. 发测试消息 → 调阈值 → 试算 → 开开关

服务端行为：

- 与全局推送共用过滤/攒批/免打扰引擎，但**去重、限流、日志都按 `user_id` 独立**（`user_push_deliveries` / `user_push_logs`）
- 去重只用标题聚类 + `canonical_id`，不会按用户数重复调付费 LLM
- 个人上限受 `USER_PUSH_MAX_PER_HOUR` / `USER_PUSH_MAX_PER_INSTANT` 夹紧
- 连续 3 次 `401/403/chat not found` 自动停用该用户的推送并记录 `last_error`
- **全局没配 `TELEGRAM_BOT_TOKEN` 也能跑**：只要有人开了个人推送，采集后仍会走「AI 一审 → 派发」，后台补审通过后也会二次派发
- Bot Token 的 `apiBase` / 代理固定用服务端配置，不接受用户填写任意 URL（防 SSRF）

## 6. RSS

| 地址 | 说明 |
| --- | --- |
| `/rss.xml` | 公开源，支持 `preset` `kind` `category` `excludeCategory` `source` `obtain` `minScore` `freeOnly` `hasCodes` `lang` `search` `limit` |
| `/api/rss` | 同上，别名 |
| `/rss/u/<token>.xml` | 个人源：自动排除你关掉的条目 + 你的个人屏蔽词 |
| `/rss/u/<token>.xml?mode=push` | 完全按你的个人推送规则过滤 |
| `/rss/u/<token>.xml?mode=subs` | 只输出命中你关注关键词的条目 |

- 响应带 `ETag`，命中返回 `304`；个人源为 `private, no-store`，不能作为公共 CDN 缓存
- 描述用 CDATA 包纯文本（不是 HTML），阅读器不会把正文里的 `<` 当标签
- 个人链接本身就是凭据，泄露了就到「我的」里重置 Token
- **游客可见性对公开源同样生效**：`/rss.xml`、`/api/rss`、`/api/digests/:date`、`/api/items/:id`、`/api/items/:id/related`、`/api/hot`、`/api/export` 与网页列表共用同一套口径（`src/server/routes.ts` 的 `guestHiddenClause`），公开站未登录访客拿不到 `GUEST_HIDDEN_CATEGORIES`（默认 pan/course）与非 `active` 状态。隐藏分类的条目在详情与相关条目里按 404 / 空列表处理，**其它分类的详情照旧返回正文全文**——只拦分类，不砍游客的阅读
- **日报在生成期就按公开口径生成**：日报/周报的正文与热词是生成时固化的（`src/server/digest.ts` 的 `digestHiddenCategories`），所以隐藏分类在 `pickDaily` / `pickWeekly` 与周报热词那一步就剔掉，而不是等响应时再过滤；`SITE_MODE=selfhost` 下不生效
- **个人 token 源按账号口径，不按游客口径**：`/rss/u/<token>.xml` 带的是某个登录用户的身份，`GUEST_HIDDEN_CATEGORIES` 只拦未登录访客，所以它和 `/api/items` 登录态看到的内容一致（个人稿与推送里出现网盘条目是预期的）。若要「连登录用户也隐藏」，那是另一个开关，不要复用游客这个
## 7. 入站提示

`settings.onboarding` 存标题、正文、引导卡片开关与版本号：

- 前端按 `radar_onboarding_seen_v<version>` 记一次
- 站长点「保存并重新弹出」时版本号 +1，所有访客下次进站会重新看到
- 引导卡片按站点形态动态显示（访客隔离 / 登录与个人 Bot / RSS）

### 首次部署的聚光灯导览

除了弹窗式公告，还有一个**分步聚光灯导览**（频道 → 排序与视图 → 筛选条 → 搜索 → RSS → 推送/Bot），首次部署进站会自动走一遍：

- 走完/跳过/按 `Esc` 后记 `radar_tour_seen_v<tourVersion>`，之后不再自动弹；后台「站点设置 → 入站公告与新手引导 → 重置导览（所有人重看）」会把 `tourVersion` +1，所有人下次进站重看一次（`bumpVersion` 也会顺带递增导览版本）。
- 自建站、或没开登录墙的公开站才自动开始；开了登录墙的公开站里访客只看得到登录页，导览只留给站长在后台手动「查看导览」。
- 目标元素用 `data-tour="..."` 属性定位，元素不存在就当步跳过（移动端只有频道/工具栏/搜索/账号这些在场，步数会少于 6 步）；不做代替用户点击、不写库、不跳外链。
- `tourEnabled=false` 可整体关掉；`Esc` 关闭、`Tab` 焦点锁在气泡内、`aria-live` 播报步骤、`prefers-reduced-motion` 下关闭过渡与呼吸动画。

## 8. 版本检测与一键更新

`管理区 → 站点设置 → 版本与更新`：

| 环境 | 判定 | 能做什么 |
| --- | --- | --- |
| `git` | 仓库里有 `.git` 且 `git` 可用 | 真一键：脏工作区拒绝 → `VACUUM INTO` 备份 DB → `git pull --ff-only` → `pnpm install --frozen-lockfile` → `pnpm build` → 重启 |
| `docker-webhook` | 容器内无 `.git`，但配了 `UPDATE_WEBHOOK_URL` | POST 到宿主机脚本触发重建 |
| `docker-readonly` | 标准容器 | 只看变更 + 复制宿主机命令，**不会假装能自更新** |

- 重启方式：配了 `SELF_UPDATE_RESTART_CMD` 就执行它，否则进程自行退出，交给 systemd / pm2 / `docker restart` 拉起
- `/health` 返回 `commit`，前端轮询它判断新版本是否真的起来了
- 备份保留最近 3 份，在 `data/backups/`

## 9. 本地验证多账号隔离

```env
SITE_MODE=public
NODE_ENV=development
AUTH_DEV_MOCK=true      # 还必须通过 localhost/127.0.0.1 访问
ADMIN_TOKEN=test-admin-secret
```

打开站点 → 顶栏「LINUX DO 登录」→ 底部出现「账号 A / 账号 B」两个按钮：

1. 用 A 登录，关掉几条、收藏几条
2. 退出，用 B 登录 → B 完全看不到 A 的操作
3. 各自在「我的」里绑不同的 Bot，验证互不串台

> `AUTH_DEV_MOCK` 上线前务必关掉。

## 10. 常见问题

**Q：公开站没配 `ADMIN_TOKEN` 会怎样？**
管理写接口直接返回 `403`（`adminLocked`），前端管理区显示「已锁定」。这是刻意设计：公开站不能让任何登录用户顺手改全站配置。

**Q：能不能让某个 LINUX DO 账号当管理员？**
不能，也不打算加。管理权限只认 `ADMIN_TOKEN`；需要多人管理就共享密码，或者自己在前面加一层反向代理鉴权。

**Q：用户 A 把条目「关掉」了，别人会看不到吗？**
不会。公开站下 A 的关闭只写 `user_item_states.hidden`，只影响 A 自己的列表、统计、个人 RSS 与个人推送。

**Q：个人 Bot 推送会不会把 AI 额度烧光？**
不会。AI 一审是全局共用的（一条内容只审一次），个人推送只做规则过滤与标题聚类去重。

## 11. 多登录渠道、名额上限与 Webhook

### GitHub 登录

与 LINUX DO 并存，两个按钮都在登录弹窗里。配置：

```bash
GITHUB_CLIENT_ID=Ov23xxx
GITHUB_CLIENT_SECRET=xxx
# 留空则用 PUBLIC_BASE_URL + /api/auth/github/callback 推导
GITHUB_REDIRECT_URI=https://radar.example.com/api/auth/github/callback
```

GitHub OAuth App 里的 Redirect URI 必须与上面**逐字符一致**（末尾别加斜杠）。差异点：

- GitHub 没有 `trust_level`，所以「最低信任等级」这道门槛对它不生效（按 0 处理）
- 内部用负数 id 做命名空间，两个渠道的用户 id 不会撞车
- 邀请码、名额上限、登录开关、封禁对两个渠道一视同仁

### 注册名额上限

后台「访问控制 → 注册名额上限」，`0` 表示不限。满了之后：

- 新用户注册被拒（回调跳 `/#quota-full`，接口返回「站点名额已满（x/y）」）
- **老用户照常登录**，不受影响

### Webhook 推送（含 QQ）

个人中心 → 推送渠道选 `Webhook`，填地址即可，不需要 Bot Token。请求体：

```json
{ "source": "freebie-radar", "text": "推送正文", "sentAt": "2026-11-15T14:02:09.494Z" }
```

带 `X-Radar-Secret` 头（填了校验密钥时）。可直接对接 Bark、飞书、钉钉、Slack、自建服务。

**QQ 为什么不用官方 Bot**：QQ 官方机器人只有被动回复（必须带 `msg_id`，同一条最多回 5 条），没有主动推送通道，定时推福利做不到。可行路径是 NapCat / Lagrange 这类 OneBot 实现，它们暴露 HTTP 接口，填成 webhook 地址即可。

## 12. 登录墙（`LOGIN_REQUIRED`）与站点级 Feed Token

公开站默认「不登录也能读，只是看不到隐藏分类」。想让内容对搜索引擎之外的匿名访客完全不可见，开登录墙：

```env
SITE_MODE=public
LOGIN_REQUIRED=1
LINUXDO_CLIENT_ID=...       # 任一登录方式即可（LINUX DO / GitHub）
LINUXDO_CLIENT_SECRET=...
SITE_FEED_TOKEN=            # 留空：首次启动生成并写入 settings 表
```

- 生效条件：`SITE_MODE=public` **且** 配了任一登录方式。`selfhost` 下忽略（启动日志会写明），因为自建站没有「访客」这个概念。
- 未登录访客：首屏只渲染登录页（OAuth 按钮 + 邀请码入口），列表、频道、统计一个都不渲染；`/api/items`、`/api/stats`、`/api/hot`、`/api/digests`、`/api/digests/:date`、`/api/taxonomy`、`/api/export`、`/api/items/:id`、`/api/items/:id/related` 等读接口一律 `401 {"error":"login_required","loginRequired":true}`。
- 放行：`/api/auth/*`（含 `/api/auth/check`、OAuth 回调、`/api/auth/dev-login`）、`/api/site/bootstrap`、`/api/ingest`（自带 `INGEST_TOKEN`）、`/health`、静态资源，以及持 `ADMIN_TOKEN` 的管理员。守卫只有 `src/server/login-wall.ts` 一处实现，新读接口默认被挡。
- 前端拿到 `loginRequired` 是走 `/api/site/bootstrap`：前端据此决定「首屏只渲染登录页」，不需要额外接口。

Feed：

- 开启登录墙时 `/rss.xml`（含别名 `/api/rss`）只认 `?token=<站点级 token>`；无 token / 错 token 的未登录请求 401，token 正确 200。已登录成员不需要 token。
- token 来源优先级：`SITE_FEED_TOKEN` 环境变量 → `settings.site_feed_token`（没有就生成一把写进去）。管理区和面板都能重置，但环境变量接管时面板重置会返回 409（`SITE_FEED_TOKEN` 由部署配置管理）。
- 重置立即生效：token 每个请求现读，进程内没有缓存；已分发的订阅链接需要重新分发。
- 关闭 `LOGIN_REQUIRED` 时 `/rss.xml` 行为完全不变（不带 token 也能读）。

> 为什么不做第三种 `SITE_MODE`：`siteMode === "public"` 在代码里有二十多处判断，改枚举会顺手改掉「游客口径」「个人状态隔离」等既有语义。登录墙只是 public 之上的一个开关，关掉时逐条回到改动前。
