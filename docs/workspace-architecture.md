# 工作台结构与数据边界

记录当前前端工作台的页面组织、URL 状态、请求作用域与组件归属，供后续改动判断「该改哪一层」。视觉规则见根目录 `DESIGN.md`，产品定位见 `PRODUCT.md`。

## 页面与 URL

页面由 hash 决定，筛选条件与作用域由 search 决定，两者互不覆盖。

- 页面：`src/web/src/lib/navigation.ts` 的 `TABS` 是唯一清单（`feed`/`hot`/`digest`/`me`/`rules`/`push`/`ai`/`ops`/`site`/`admin`）。`readTab(hash)` 非法值回落 `feed`；`tabUrl(pathname, search, tab)` 让 `feed` 不带 hash，其余带 `#tab`。
- 筛选：`src/web/src/lib/feedQuery.ts`。`readFeedState` 逐字段校验并回落默认值，`writeFeedSearch` 只增删自己拥有的键（`preset`、`q`、`source`、`category`、`filterLang`、`sort`、`range`、`price`、`score`、`obtain`、`kind`、`unread`），保留 `login_*`、语言和 `workspace` 等外部参数。界面语言（`lang`）与标题语言（`filterLang`）是两个字段。
- 作用域：`?workspace=site` 表示站级设置，缺省为个人。
- 筛选状态与 URL 双向同步：`App` 用 `history.replaceState` 写入，在 `popstate`/`hashchange` 时由 `applyFeedState` 回读全部筛选（包括频道）。`localStorage` 保存语言、视图模式（`radar_view_mode`）、摘要密度（`radar_row_summary`）与访客本地状态等偏好，不替代可分享的筛选参数。
- 显式导航（切页面、切作用域）走 `pushState`，产生可回退的历史；同步筛选走 `replaceState`，不堆历史。

## 查询构建与频道默认

`buildFeedQuery(state, now, channels)` 生成 `/api/items` 的查询串，最后由 `src/shared/channel-query.ts` 的 `applyChannelQuery(input, channels = DEFAULT_CHANNELS)` 收口：

- 频道默认：由 `channelQueryDefaults(channel)` 从频道的分类集合推导，不再手写一张表。出厂且没动分类的频道原样沿用历史口径（`verified` 补 `unexpired=1`、`aiOnly=1`、`kind=freebie`、`obtain=free,conditional`、`maxAgeDays=7`）；固定视图（`codes`/`urgent`/`starred`/`hidden`/`review`/`all`）走 `FIXED_VIEW_DEFAULTS`。
- 频道排除：`channelExcluded(preset, channels)` 追加 `excludeCategory`，显式选择可以收窄频道，但不能绕开排除项。自建频道与改过分类的出厂频道还会把显式 `category` 与 `categories − exclude` 取交集：交集为空时用 `NO_CATEGORY_MATCH` 占位、命中 0 条，既不会退回频道默认集合，也不会退化成整站流（旧 RSS/导出链接因此不会漏出改分类之后的内容）。出厂且没动分类的频道保持历史行为。空 / 纯空白的 `category=` 按「没传」处理（`applyChannelQuery` 先归一化再填默认值）：否则它会以「已定义」的身份挡住频道默认分类，显式空值反而放宽成「不过滤」——列表、RSS、导出三处都会混入频道外的分类。
- 服务端同一函数：`src/server/routes.ts` 的 `buildItemsQuery` 调用 `applyChannelQuery(input, getChannels())`，所以网页、导出与 RSS 共用一套频道口径，前端不另抄一份默认值。
- 时效：`range=all` 写成 `maxAgeDays=all`，服务端在该值下只判断 `expires_at`、不加保鲜期；其余档位按天数换算并夹在 1–365 天。
- 界面说明：`feedPolicyLabels(query)` 按实际生效的参数生成「审核保留 / 隐藏审核拒绝 / 未过期 / 近 7 天 / 直接或有条件领取」，不把「审核保留」说成「免费」。
- 取数门槛：`feedStateReady(status, synced)` —— `loading` 期间一个请求都不发（配置没回来就把 preset 发出去，已删除的 preset 会被服务端按「未知 preset」处理，即不注入任何口径＝全站流；改过分类的频道还会因为客户端旧默认值误判成空），列表与统计停在加载占位；`ready` 还要求「地址栏已按运行时频道重读过」（`synced`，每次重新取配置都会把它清掉，保证重试后先校验 URL）。
- 配置加载失败（`error`）时不白屏也不冒用出厂频道：`requestPreset` 把非固定视图的 preset 降到「全部收录」，`tabChannels` 只留固定视图（不渲染频道 tab），地址栏原样保留并在重试成功后重新校验；频道面板仍只读，前台和面板都给「重新加载」。
- 保存频道配置只处理「当前频道被删掉」（`presetAfterSave` 回落到第一个可见频道，且 `switchPreset(..., { keepFilters: true })` 只改 preset），不动用户正在用的筛选：被移出频道的合法分类继续留在地址栏与请求里，由「交集为空 = 0 条」表达。
- 降级态的文案按实际视图写：`requestPreset` 换掉 preset 之后，筛选条的继承标签走 `inheritedFilterLabels(preset)`（降级时是「全部 / 不限 / 不限」），提示条写「正在显示「{view}」」，不再拿原频道的名字与时效糊弄用户。
- 地址栏里的 `preset` 永远显式写入（`writeFeedSearch`），不再「等于第一个可见频道就省略」：省略的语义会随频道顺序变化。
- 重新载入频道配置（409 / 手动重试）必须先进 `loading`：留在 `ready` 时地址栏重读 effect（`shouldResyncUrl`）会拿旧配置把 `feedSynced` 置回 true，于是白跑一轮旧口径请求、新配置到达后反而不重读。
- 配置到达后的同步**只**归一化 `preset`（`resyncPreset`），不按 URL 整份覆盖筛选：降级/加载窗口里改过的分类、搜索、时间必须留着。归一化规则：地址栏显式写了 preset、或加载期间用户点过频道 → 只校验它是否还存在（被删就落到第一个可见频道）；首页（无 preset、也没手动选过）→ 按**运行时**顺序取第一个可见频道（站点设置把「实物福利」拖到首位后，首页就落在它上面，写进 URL 的值与请求口径一致）。未识别的 key 绝不原样发给服务端——那会被当成「未知 preset」退化成全站流。取配置本身带 8 秒超时（`fetchChannelsBounded`），加上加载态里的「重新加载」，`loading` 不会有出不来的死路；`popstate` 回放只在 `ready` 时校验 `preset`（`resolveUnknownPreset`），未就绪时原样保留 URL 里的值（待定，等配置到达再判）。
- 列表请求的 `since` 用固定锚点（进入页面一次、手动刷新时推进），`feedItemsUrl` 只接收已经拼好的 query：不要在渲染里重新 `buildFeedQuery`，否则请求串每次渲染都变，`useApi` 会被持续触发。

### 频道配置（可自定义）

频道（主页顶部的大类，URL 的 `?preset=`）是运行时数据：定义在 `src/shared/channels.ts`（唯一来源），读写走 `src/server/channels.ts`，存在 `settings` 表单行 `key = 'channels'`。没写过这条记录就等于使用出厂频道（`DEFAULT_CHANNELS`），所以「不配置时行为与改动前一致」不靠默认值列表，而靠「读不到就是出厂」。

```json
{
  "channels": [
    {
      "key": "verified",
      "label": "真福利",
      "categories": ["ai", "software", "game", "cloud"],
      "exclude": ["pan", "course", "offline", "lottery", "opensource"],
      "visible": true,
      "order": 0,
      "labelStyle": "category"
    }
  ]
}
```

- 数组顺序即展示顺序；`order` 由服务端按数组下标归一化写入（读入时忽略客户端传的 `order`），返回时始终带 `order` 方便第三方客户端排序。
- `labelStyle`：`category` 用 `CATEGORY_LABEL`，`news` 用 `NEWS_CATEGORY_LABEL`（取代原先硬编码 `preset === "news" || "info"` 的判断）。
- `exclude` 优先于 `categories`，且允许排除不在 `categories` 里的分类（出厂 `verified` 就这样排掉 pan/course）。
- 读接口：`GET /api/taxonomy` 返回 `channels`（运行时，含 `visible:false`）、`defaultChannels`（出厂快照）与 `channelsVersion`（写接口必须原样带回的版本号）。公开只读，10 秒公共缓存靠 `dbRevision()` 失效。
- 写接口：`PUT /api/channels`（body `{ "channels": [...], "version": N }`）、`POST /api/channels/reset`（body `{ "version": N }`）。两者都不在公开 GET 白名单里，落在「仅 ADMIN_TOKEN」那段鉴权，并受同源写校验约束。版本号缺省或非整数回 400；落后于当前版本回 **409**（`{ error, version }`），整份拒绝、不写入——两个页面各改一行再各自保存时，后提交的那份不会覆盖前一份。版本存在 `settings` 同一行的 JSON 里（`rev`），无记录为 0，**每次成功写入都 +1，恢复出厂也 +1（不删记录、不归零）**，否则重置后再保存会让版本回退，旧页面又能覆盖新配置。
- 校验整份拒绝（`validateChannels`）：列表非空、≤ 12 个、`key` 匹配 `^[a-z0-9][a-z0-9-]{0,23}$` 且不与 `FIXED_VIEW_KEYS` 重名、`key` 不重复、标签 1–16 字、至少 1 个合法分类、排除分类合法、包含与排除不能完全重叠、`visible` 为布尔（缺省 true）、`labelStyle` 为 `category|news`（缺省 category）、至少 1 个可见频道。`defaults`/`query` 这类字段一律拒绝——口径只能由分类集合推导，不允许手写 `status=review`、`starred=1`。
- 口径推导三条规则：① 出厂且没动分类 → 逐字节沿用出厂参数；② 改过分类的出厂频道 → 保留形态/时效口径（真福利仍是 `kind=freebie`、近 7 天），但正向 `category` 按新集合重算；③ 自建频道 → `unexpired=1` + `hideRejected=1` + 正向 `category`。
- `key` 创建后不可修改：它是 `?preset=` 的 URL 契约（书签、RSS 示例、导出链接）。删掉频道后旧链接按「未知 preset」打开——不注入默认、不排除分类，等价于全部收录。
- 固定视图（`codes`/`urgent`/`starred`/`hidden`/`review`/`all`）不是频道，不可配置。`items.category` 词表也不随频道变化。
- 隐藏频道（`visible:false`）只是 UI 不提供 tab：`?preset=` 直连 API/RSS 仍可用，前端白名单会把它回落成第一个可见频道。
- 配置损坏（坏 JSON 或校验不过）时读路径回退出厂频道并 `console.warn` 一次，站点不 500。

## 请求作用域

设置类接口按身份分两条基线，由 `navigation.ts` 决定，`App` 不自行拼接：

- `configurationScope(requested, publicSite, signedIn)`：只有「公开站且已登录」才允许个人作用域，其余一律站级。
- `configurationBase(...)`：站级返回 `/api`（需管理员就绪，否则 `null`，即不发请求），个人返回 `/api/me`（需已登录，否则 `null`）。

实际路径因此是两套：`/api/block-rules`、`/api/subscriptions`、`/api/push` 属站级；`/api/me/block-rules`、`/api/me/subscriptions`、`/api/me/push` 属个人。条目状态同样分叉：自部署 `/api/items/:id`，公开站 `/api/me/items/:id`。管理员登录不会顶替已登录用户的个人作用域，切换作用域或身份会关闭所有浮层并丢弃详情与规则预览缓存。

公开站未登录时走访客模式：收藏、已读、关闭条目与屏蔽词只写本机，不发请求。

## 组件归属

- `App.tsx`：负责启动、身份/作用域、查询装配、全局提示及页面操作回调；尚不是完全拆分后的纯容器。大型管理面板按需 `lazy` 加载，查询与导航的纯逻辑已经抽出。
- `lib/feedQuery.ts`：筛选状态的读写与查询构建（纯函数，有测试）。
- `lib/navigation.ts`：页面与作用域的读写、接口基线选择（纯函数）。
- `shared/taxonomy.ts`：前后端共用分类、形态、获取方式定义；`shared/channels.ts`：频道（可配置）的唯一来源，含出厂频道、校验与口径推导；`lib/sources.ts` 转发这两份定义，并维护前端来源分组和显示辅助函数。
- `components/FeedViewSwitch.tsx`：列表 / 双列 / 三列的唯一视图控件，桌面与移动端共用同一份标记，不再各写一套。
- `components/FeedToolbar.tsx`：频道条件（可展开核对完整规则）、结果计数与视图切换合一的一行；滚动列表时固定在顶部。
- `components/ActiveFilters.tsx`：把生效的筛选渲染成可逐个移除的胶囊，每个 × 是真正的按钮，支持键盘与读屏；「全部清除」是 Feed 内唯一的清除入口。
- `components/SourcePanel.tsx`：快捷视图与数据源树，桌面侧栏和移动筛选面板共用同一份实现。
- `components/WorkspaceScope.tsx`：把「仅当前账号 / 作用全站」和该页影响范围说清，仅在有权限时给出切换，推送页另给「配置通知渠道」入口。
- `components/Dialog.tsx`：站点说明、登录和 RSS 三类居中弹层复用原生 `dialog.showModal()`，限制焦点、支持 Escape 和返回原焦点。CSS 显式居中并保留遮罩；背景滚动由 `body:has(.site-dialog[open])` 锁定。详情与快捷屏蔽仍由 `ItemView.tsx` 的既有浮层逻辑管理。
- `components/ItemView.tsx`：列表行、卡片与详情抽屉；详情正文按需请求，不随列表下发。
- `components/ChannelsPanel.tsx`：站点设置里的「内容频道」面板（标签、收录/排除分类、顺序、显隐、栏目名口径），保存走 PUT 整份提交，失败保留草稿。
- 清除动作只保留一处：Feed 内由筛选胶囊的「全部清除」承担；筛选面板折叠时，移动端摘要条提供「清除」。
- 设置分层：`site` 管访问权限、用户、公告、版本与资源流频道（标签/分类/顺序/显隐）；`ops` 管采集开关、间隔与数据清理；`rules` 与 `push` 按作用域呈现为「我的…」或「全站…」。

## 已知边界

- 人工分类覆盖只锁定 `category` / `kind`，不锁 `obtain`，也不取消 `ai_keep=false`。获取方式、保留结论与个人收藏/已读分别处理，不能用「人工改分类」冒充审核改判。
- 个人设置与站级设置是两条数据路径，不存在「个人设置回落站级」的隐式继承。
- 本轮只调整查询参数的时效枚举与校验，未改后端评分、规则或推送判定。
