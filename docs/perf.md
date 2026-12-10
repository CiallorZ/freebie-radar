# 性能与排障

> 这份文档回答两个问题：**列表接口为什么曾经要几十秒**，以及**下次再变慢时怎么在 5 分钟内定位**。
> 它不是基准测试报告 —— 所有数字都来自「19522 条 items、26 分类 × 5 kind、摘要按 RSS 实际长度（平均 603 字符）」的本地库。

## 1. 成本模型（先记住这一条）

一次列表请求的成本，取决于四个相乘的东西：

```
耗时 ≈ 扫描遍数 × 行数 × 屏蔽词条数 × 单条文本长度
```

行数是 2 万，屏蔽词通常十几条，摘要 600~1200 字符 —— 于是**扫描遍数**就是唯一能靠代码改动的杠杆。
`/api/items` 在事故里扫了 4 遍（计数两遍 + 取数两遍），`/api/stats` 又扫 5 遍，
而 `/rss.xml`（0.29s）只扫 1 遍、还只读摘要前 1200 字符 —— 这就是「同一个进程，一个接口 40s、另一个 0.29s」的原因：
**不是全局过载，是特定路径把事件循环占住了。**

## 2. 已经修掉的

### 2.1 v48：`deleted_at` 的部分索引

v46 给 `items` 加了 `deleted_at` 之后，所有列表查询都带 `items.deleted_at IS NULL`，
但索引里没有这一列，于是「扫索引数一下」退化成「逐行回表看这一列」：

| 查询 | 加索引前 | 加索引后 |
|---|---|---|
| `COUNT(*) WHERE status='active' AND deleted_at IS NULL`（2 万行） | 27.8ms | 0.3ms |
| `/api/stats` 的 `GROUP BY category` | 28.4ms | 0.7ms |
| 生产给的 `WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1` | `SCAN items` | `SCAN items USING INDEX idx_items_live_id` |

五个索引全部是**部分索引**（`WHERE deleted_at IS NULL`），理由是：软删行永远不进列表，
把它们排除在索引之外以后，索引条目数 = 可见条目数，2 万行与 20 万行两种规模都成立；
而且查询条件与索引的 `WHERE` 逐字相同，SQLite 不需要 `ANALYZE` 就能用上（谓词蕴含是语法层面的）。

### 2.2 合并视图的计数只扫一遍

旧写法把「代表条目」的子查询塞进外层 `WHERE` 再 `COUNT(*)`，SQLite 必须扫两遍
（外层扫一遍、窗口函数再扫一遍），而列表查询又把这两遍各跑一次 = 一次请求 4 遍全表过滤。
现在计数直接数分组：

```sql
SELECT COUNT(*) FROM (
  SELECT CASE WHEN LENGTH(CAST(title_key AS BLOB)) >= 6 THEN 1 ELSE 0 END AS keyed,
         ROW_NUMBER() OVER (PARTITION BY title_key, <时间桶> ORDER BY score DESC, id) AS rn
    FROM items WHERE <全部过滤>
) WHERE keyed = 0 OR rn = 1
```

等价性：可合并行的 `title_key` 长度都 ≥ 6，长度相同才可能相同，所以「只对 keyOk 行分组」
与「对全部行分组」得到的分组完全一致；`keyed = 0` 覆盖「标题太短/为空，不参与合并」那批。
实测 19522 行：107.6ms → 44.8ms，结果逐条相同（14531）。

### 2.3 聚类候选池的谓词

`WHERE kind IS ? AND category IS ?` 这种「列 IS 绑定参数」SQLite 用不上索引（参数可能为 NULL，
规划期定不下来），于是每一组候选池都要顺着时间轴把所有 active 条目扫一遍。
拆成「值是 NULL 用 `IS NULL`，否则用 `=`」之后，130 组全量冷建：**514ms → 8ms**。

#### 生产形状的端到端复核（v1.7.1 之前做的回归基准）

造库按线上实测的形状：**107 个不同的 `(kind, category)` 组合、17868 条 active、摘要平均 666 字符、
`published_at` 分布在 3 天内**，并让时间轴交错，使「最新 240 条候选」正好覆盖全部 107 个组合
（`fetchLimit = min(max(offset + limit*3, 240), 600)`）。三条代码各起真实进程，请求全部带
`cache-control: no-cache` 绕开 10 秒响应缓存，量到的是路由真实成本：

| 场景 | v1.7.0 (main) | v48 索引 | + 聚类池谓词 |
|---|---|---|---|
| 冷缓存裸 `?limit=5` | 11128ms | 10069ms | **490ms** |
| 温缓存（第 2/3 次） | 424 / 404ms | 563 / 706ms | **136 / 146ms** |
| `preset=verified`（1 个组合，冷） | 805ms | 741ms | **669ms** |
| 连打 20 次裸请求 | max 770 / p50 589ms | max 800 / p50 752ms | max 618 / p50 528ms |

冷建索引的分解（`CLUSTER_TIMING=1` 打出来的每池耗时）：

| | v1.7.0 | v48 索引 | + 聚类池谓词 |
|---|---|---|---|
| 池数 | 108 | 108 | 108 |
| 合计 | 10890ms | 9831ms | **341ms** |
| 单池均值 / 最大 | 100.8 / 238.3ms | 91.0 / 205.3ms | **3.2 / 13.2ms** |

两件事值得记下来：

1. **v48 的索引对这条路径没有帮助**（10069ms vs 11128ms）—— 慢的是「每组池子都要全表扫」，
   不是 `deleted_at` 让计数退化。索引和谓词是两笔独立的账，别混在一起归因。
2. 修复后剩下的 490ms 里，约 **150ms 是列表本身**（合并计数 56ms + 取数 76ms，
   两条都在窗口函数上），另外 341ms 仍然是 108 个池的串行构建。
   「一条查询按时间窗把全部池子捞出来、在 JS 里按组合分组」留作 follow-up，
   它能去掉的是 108 次查询的固定开销，去不掉 `TitleDeduper` 的按池成本。

#### 2.4 真实库上规划器没换索引 —— 所以把索引钉死

上面那 490ms 是在**没有 `sqlite_stat1` 的本地库**上测的。同一个提交拿到 RN 上（v41 生产备份库
20555 条升级到 v48）跑出来是 **3.62 秒**，`preset=verified` 0.28s、连打 10 次 p50 4.2ms ——
只有第一条慢，而且跨过 5 分钟 TTL 之后那条仍然是 3.62s。

```
IS ? → SEARCH TABLE items USING INDEX idx_items_kind (kind=?)   -- 旧谓词
= ?  → SEARCH TABLE items USING INDEX idx_items_kind (kind=?)   -- 新谓词，一模一样
```

**谓词改对了，规划器没换索引。** `idx_items_kind` 只有一列，`kind='deal'` 有 3284 行：
每组池子都要回表把这 3284 行按 category / status / 时间逐行过滤再排序 —— 单池 30ms 量级。
而同一份谓词在本地（没有 `sqlite_stat1`）规划器**就选对了**。也就是说这个选择随分布漂移，
不能靠它。

三件事一起做：

1. **`INDEXED BY idx_items_active_group_time`**：这条查询的形状（status / kind / category 三个
   前缀等值 + 表达式排序 + LIMIT 150）和 v48 那个索引严丝合缝，没有别的合理解。
   索引不存在时（老库还没跑到 v48）退回不带提示的 SQL —— `INDEXED BY` 在索引缺失时是**硬报错**；
   用不了（老版本 SQLite 不支持部分索引 + 表达式组合）也退回默认计划并留一条 `[cluster]` error。
2. **迁移收尾跑一次 `ANALYZE`**（只在版本号真的前进的那一次）：19.5k 行实测 30ms 左右。
   **空库要跳过** —— 对空表 `ANALYZE` 会写 `stat='0 0'`，之后灌进数据规划器还以为表是空的，
   反而更爱全表扫（`tests/index-readpath.test.ts` 的一条计划断言就是被这个坑打红的）。
3. **测试钉「计划」而不是「耗时」**：`tests/cluster-pool-plan.test.ts` 在生产形状的库上断言
   `EXPLAIN QUERY PLAN` 里必须出现 `idx_items_active_group_time`，不能出现 `idx_items_kind` /
   `idx_items_status_time` / `SCAN items`。计划断言不随机器负载漂移。

实测（19553 行 / 107 组合 / 摘要 666 字符）：

| | 改之前 | 钉死索引 + ANALYZE |
|---|---|---|
| 候选池 SQL 单条（`deal\|trade`） | 39.3ms（`idx_items_status_time`） | **0.70ms** |
| 107 条合计 | 4200ms 量级 | **75ms** |

剩下的冷启动成本**不再是 SQL**：108 个池的 `buildClusterIndex`（`TitleDeduper`）约 3.4ms/池、
合计 360ms 量级，加上列表本身 150ms，冷缓存请求在 0.5s 上下。要再往下压得动 `TitleDeduper`
的按池成本（peer 列表上限），那属于聚类语义，单独讨论。

#### 2.5 两条窗口函数：一次请求只开一次窗，时间桶物化

生产（RN，20555 条真实库）用 `SLOW_QUERY_MS=200` 抓到的两条 SQL 占了整次请求的 79%：

```
[slow-sql] 1604ms op=get params=36 :: SELECT COUNT(*) AS n FROM ( SELECT CASE WHEN LENGTH(CAST(title_key AS BLOB)) >= 6 …
[slow-sql] 1354ms op=all params=73 :: SELECT id, source_id, … SUBSTR(summary,1,1200) …
```

拆开量（20555 行、107 组合、`title_key` 有大量重复、30 条屏蔽词）：

| 写法 | 耗时 |
|---|---|
| 纯计数（不带窗口，30 条规则跑一遍） | 808~1084ms |
| 计数 + `ROW_NUMBER()` 窗口 | 1074ms |
| 计数 + `GROUP BY`（另一种写法） | 1486ms |
| 纯取数（不带窗口，顺着时间索引够 240 条就停） | **26ms** |
| 取数 + `id IN (窗口)`（改前） | **2828ms** |

两件事看清楚了：

1. **窗口本身在计数里几乎是免费的**（1074 vs 1077ms）—— 那 1 秒是 30 条屏蔽词 × 2 万行的
   `LOWER(title || ' ' || summary) NOT LIKE`。
2. **列表里它是致命的**：不带窗口时 SQLite 顺着 `idx_items_active_time` 拿到 240 条就停（26ms），
   一旦套上 `id IN (子查询)` 就必须把两万行全扫完再排序（2828ms）。

改动：

- **一次请求只开一次窗**：`INSERT INTO temp.radar_list_reps SELECT …` 把「算得上一条」的 id
  （`rn=1` 的代表 + 标题太短不参与合并的行）物化进临时表；计数直接数这张表，列表按 id 取数，
  重新拿到「够 240 条就停」的能力。
- **时间桶物化（v49）**：`PARTITION BY title_key, <CASE … julianday(…) …>` 里的表达式让索引完全
  失效。改成虚拟生成列 `dedup_bucket` + `idx_items_title_bucket(status, title_key, dedup_bucket,
  `score DESC, id) WHERE deleted_at IS NULL`，窗口顺着索引流式跑，不需要临时 B-Tree。
  用**虚拟**生成列而不是普通列：写路径不用维护、老库不用回填。
- 临时表写入会抬高 `total_changes()`，而 `dbRevision()` 拿它当缓存版本号 —— 不处理的话 10 秒
  响应缓存每个请求都被打穿。所以写完临时表调用一次 `excludeTempWritesFromRevision()`，
  把这段增量从 revision 里扣掉。

实测（同一份库、30 条屏蔽词）：

| | 改前 | 改后 |
|---|---|---|
| 计数 SQL | 1074ms | 0ms（数临时表） |
| 列表 SQL | 2828ms | 31ms |
| 一次请求里这两步 | ~3.9s | ~0.96s（其中 929ms 是建代表集那一次规则扫描） |

**仍然没解决的部分**：那 929ms 是 30 条关键词规则 × 2 万行的字面扫描，与窗口无关。
把它压到 200ms 以内只有两条路，都需要产品决定：
① 规则只匹配标题（实测 96ms，语义变化）；② 预计算 `search_blob` / blocked 集（实测 635ms，
收益有限）。见第 5 节。

#### 2.6 关键词屏蔽命中持久化（v50）

上一条改完之后，一次裸请求的 SQL 只剩一条：`INSERT INTO radar_list_reps …`。生产实测它 **1.5 秒**，
而且它是**每个带屏蔽规则的读接口**各付一遍（列表、归档、统计、RSS、日报、热点）。

那条 SQL 里没有窗口成本，全是这一组谓词：

```sql
AND LOWER(title || ' ' || COALESCE(summary,'')) NOT LIKE ?   -- × 规则条数
```

`LIKE '%词%'` 用不上任何索引，所以成本 = **规则数 × 行数**。20555 行 × 30 条 ≈ 60 万次字面扫描。

改法（正则规则 v34 起就是这么做的，关键词照搬）：**命中在写入时算好，读路径只做一次 `NOT IN`**。

| | 改前 | 改后 |
|---|---|---|
| 代表集 INSERT（20555 行 / 30 条全局规则） | 762ms | **28ms** |
| 冷缓存裸 `GET /api/items?limit=5` | 1328ms | **596ms** |
| 其中 >200ms 的 SQL | 1 条（1.5s 级） | **无** |

（本机数；生产 2 核 VPS 按同一条 SQL 的 1.5s/929ms ≈ 1.6 倍折算，代表集约 45ms。）

**边界 —— 只持久化 `scope='all'` 的站点规则**：

- `scope=<source_id>` 的规则只屏蔽特定来源，而 `blocked_keyword_items` 没有来源维度，进去就变成全站屏蔽；
- `user_block_rules` 是每个用户自己的规则，进共享表等于把个人偏好广播给所有访客。

这两类继续留在 SQL 里逐条 `NOT LIKE`（`blockRuleWhere` 里 `origin` 区分站点规则与个人规则）。
它们通常只有几条，不构成瓶颈。

写入与重建沿用既有流程：

- 新增/更新/标题变更 → 采集写入路径的 `syncBlockedForItems` 一次判定（O(规则数)）；
- 规则增删改 → `rebuildRegexBlocked()`：一次扫描同时算正则与关键词两套命中，先在内存里分批算完，
  再在一个短事务里整表替换；计算期间旧集合一直可用，失败保留旧集合；
- 启动回填的指纹覆盖两套规则，任一变化都会重跑；`blocklistBackfillNeedsAwait()` 在「有全局关键词规则
  但命中表还是空的」时也会等回填跑完再放行请求。

**注意**：读路径现在信任落库的集合，所以**直接往 `items` 里写 SQL**（测试/离线导入）不会自动命中——
真实写入路径只有 `collectors/index.ts` 一处，它会调用 `syncBlockedForItems`。

#### 2.7 SQLite 存储参数（v50 起）

一次冷请求里 `radar_list_reps` 要把 **1.7 万行**写进 TEMP 表。原来配的是
`temp_store = FILE`，page cache 一冷就变成磁盘写（现场实测 `drop_caches` 之后 232ms → 2781ms）。

| PRAGMA | 旧值 | 新值 | 为什么 |
|---|---|---|---|
| `temp_store` | `FILE` | `MEMORY` | 1.7 万行 × 8B ≈ 137KB，放内存没有压力；FILE 模式在冷 IO 下慢 12–15 倍 |
| `cache_size` | `-8000`（8MB） | `-65536`（64MB） | 91MB 库 + 23 个索引，8MB 每个冷请求都要重新读同一批页 |
| `mmap_size` | `0` | `268435456`（256MB） | 省一次内核态拷贝；只映射实际文件大小，可回收 |

三个值都能用环境变量覆盖，**512MB 容器上如果 RSS 顶到上限不用改代码就能退半步**：

```bash
DB_TEMP_STORE=FILE        # 大 GROUP BY 把内存吃满时退回磁盘临时表
DB_CACHE_SIZE_KB=16000    # 页缓存降到 16MB
DB_MMAP_BYTES=0           # 关掉 mmap（RSS 里不再计入文件页）
```

实测（生产形状库：20555 行 / 107 组合 / 30 条全局关键词规则 / 8814 个代表分区，page cache 热、
应用缓存冷、每次新进程）：

| | 请求总耗时 | `INSERT INTO radar_list_reps` | RSS 峰值 |
|---|---|---|---|
| 旧参数（FILE/8MB/0） | 374–388ms | 16–17ms | 130–146MB |
| 新参数（MEMORY/64MB/256MB） | 352–386ms | 15–17ms | 140MB |

本机 page cache 一直是热的，所以这两档差别落在噪声里（±5%）；收益只在**冷 IO** 那一档，
也就是容器刚重启、内核把页缓存丢掉之后的第一击。RSS 没有可观测的增长（+0 ~ +10MB）。

**这一档跑完还剩 ~350ms**（本机）：`radar_list_reps` 只有 16ms，剩下全是 5 分钟 TTL 的聚类池重建
（`dedup.ts` 的 `extractTopicProfile` / `TitleDeduper` / `normalizeCnTitle` / `fuzzyTokens` /
`buildClusterIndex`），2 核 VPS 上上报 ~600ms。要再往下压得动那块（延长 TTL 或增量更新），
不在本版范围。

#### 2.8 聚类池按组合指纹增量失效

聚类索引缓存原来是个纯 TTL：5 分钟一到，107 个 `(kind, category)` 组合全部重算。
每个组合都要跑一遍 `TitleDeduper`（`normalizeCnTitle` / `fuzzyTokens` / `extractTopicProfile`），
本机 369ms、2 核 VPS 约 600ms，而且是在请求路径上同步跑 —— 每 5 分钟就有一个请求被拖住。

采集是 3 小时一轮、AI 审核分批，两次 TTL 之间通常只有一两个组合真的变了。所以 TTL 到期的语义改成
**检查指纹**而不是全量重建：

```sql
-- 一次 GROUP BY 拿到全部组合的指纹
SELECT kind, category, COUNT(*) AS n, MAX(id) AS maxId, MAX(last_seen_at) AS maxSeen,
       COALESCE(SUM(score),0) AS scoreSum, COALESCE(SUM(COALESCE(canonical_id,0)),0) AS canonSum
  FROM items WHERE status='active' AND deleted_at IS NULL GROUP BY kind, category
```

五列各自对应一种变化：`n` 增删/关闭、`maxId` 换了一批、`maxSeen` 重采或改标题、
`scoreSum` 只改分数、`canonSum` AI 审核写入 `canonical_id`。任一列变了就重算那个组合，
没变的直接 `builtAt = now` 续期。指纹只在**真的遇到过期条目**时才查一次，全命中的请求是零成本。

实测（20555 行 / 107 组合 / 30 条全局关键词规则，本机）：

| 场景 | 耗时 | 重建组合数 |
|---|---|---|
| 冷缓存（进程刚起，缓存空） | 369ms | 95 |
| TTL 到期、数据没变（**改前每 5 分钟一次**） | **33ms** | **0** |
| 只改了一个组合（`deal::trade`）的分数 | **37ms** | **1** |
| 缓存热（请求落在 TTL 内） | ~48ms | 0 |

也就是说：**周期性卡顿没有了**；剩下的 369ms 只出现在「进程刚启动、缓存还是空的」那一次，
生产上由启动时的 `warmClusterCache()` 在后台分批预热（每组合之间 `setTimeout(20)` 让出事件循环），
用户第一个请求通常已经能命中大部分组合。要把这 369ms 也压下去，得动 `dedup.ts` 本身
（单个组合 ~3.9ms 的 TitleDeduper 开销），不在本版范围。

`CLUSTER_CACHE_TTL_MS` 可以调整 TTL（测试用它设成 1ms 来模拟「到期」）。

#### 2.9 预热带进启动、列表只取 200 字摘要

生产实测最后一击暴露两件事：

**① 预热从来没跑过。** `warmClusterCache()` 原来是 `setTimeout(..., 2000)` 的后台任务，
启动日志里没有任何痕迹，容器起来后的第一个请求自己触发了全量构建：第一击 1.13s、第二击 7.8ms。
现在改成 **`await` 在 `listen` 之前跑完**，并打一条固定格式的日志：

```
[warm] cluster cache 108 combos, built 108, reused 0, 857ms
[radar] listening on http://0.0.0.0:8788
```

启动多花几百毫秒换第一击不再 1.1 秒：容器 healthcheck 有宽限期，等得起。
本机实测（`tsx src/server/index.ts`，20555 行）：预热 857ms / 108 个组合，
预热后第一击 197ms、第二击 5ms、第三击 3ms。

**② 主列表 SELECT 271ms。** `LIST_COLUMNS` 一直用 `SUBSTR(summary, 1, 1200)`，
240 行 × 30 列 × 1200 字符 ≈ 288KB，而卡片上只显示两行摘要。
`/api/items` 的三条查询改用 `FEED_COLUMNS`（同样的列，只有摘要截 200）：
本机主列表 SELECT 27ms → 6ms，`limit=40` 的响应体 69KB → 20KB 量级。
导出与日报正文重拼仍用 `LIST_COLUMNS`，它们真的会读更长的摘要。

（没有做「先取 id 再 N+1 补齐」——那只会更慢；也没有动 `dedup.ts` 的算法。）

#### 2.10 列表分段计时 `FEED_TIMING=1`

生产现场还剩一个说不清的形态：「第一击 294ms 通过，常态 #1 346ms、#2 298ms、#3 起 3.7ms，
CPU 峰值只有 42.88%」。光看总耗时只能猜，所以 `FEED_TIMING=1` 时一次请求会打两类日志：

```
[feed-cache] clear 0 entries rev (初始) → 1:234:2
[feed-cache] miss /api/items?limit=5 cleared=1 present=0 expired=0
[feed] sql_ms=57 map_ms=1 dedupe_ms=2 json_ms=0 other_ms=0 total_ms=61 rows=5 bytes=6516 rev_changed=0 changes=8604
[feed-cache] hit /api/items?limit=5 age=44ms
```

- `sql` 取数（reps 物化 / 计数 / 候选 SELECT）、`dedupe` 聚类折叠、`map` shape + applyUserStates、
  `json` 就是 `JSON.stringify` 本身；四段 + `other` 恰好等于 `total`，**不硬凑**。
- `rev_changed` / `changes` 回答「这次请求自己有没有写库」：`changes` 里含 reps 临时表那 8-17k 行
  （已从 revision 里扣掉，所以 `rev_changed=0`）。
- `[feed-cache]` 三态区分「缓存没命中」的三种原因：被 revision 变化清掉（`cleared=1`）、
  过期（`expired=1`）、本来就没有（`present=0`）。**「#2 也慢」只可能是 `cleared=1`。**

本机实测（20555 行 / 108 组合 / page cache 热）：

| 请求 | 整请求 | 处理函数 | 其中 sql |
|---|---|---|---|
| `?limit=5`（合并视图，第一次） | 212ms | **75ms** | 72ms |
| `?limit=40`（紧接） | 39ms | **32ms** | 31ms |
| `?limit=5&merge=0` | 11ms | **6ms** | 6ms |

`json_ms` 一直是 0（6.5KB / 52KB 的 `JSON.stringify` 都在 1ms 以内）——
「240 行 × 40 列序列化很贵」这个猜测不成立；`sql` 才是大头，第一次请求另外还有 ~140ms
在**处理函数之外**（进程内第一次请求的 JIT / 中间件初始化），第二次起回到 5-7ms。

#### 2.11 列表外查询补谓词 + 代表集复用（v1.7.1 收尾）

两个独立的问题，一次改完：

**① 主列表 SELECT 143-145ms（RN）：索引早就有了，查询没给它条件。**

v48 建的 `idx_items_active_time` 是
`(status, COALESCE(published_at, first_seen_at) DESC) WHERE deleted_at IS NULL`，
完全对得上列表的 `ORDER BY COALESCE(published_at, first_seen_at) DESC`。
但合并视图的外查询只写 `id IN (SELECT id FROM radar_list_reps)` —— 最左前缀 `status` 没有等值条件，
规划器用不上它，只能把 1.4 万行全取出来算表达式再全排序：

```sql
-- 改前
SELECT … FROM items WHERE id IN (SELECT id FROM radar_list_reps)
  ORDER BY COALESCE(published_at, first_seen_at) DESC LIMIT 240
-- SEARCH items USING INTEGER PRIMARY KEY (rowid=?) + USE TEMP B-TREE FOR ORDER BY   46.9ms

-- 改后（代表集本来就是 active + 未软删的子集，补谓词语义完全等价）
SELECT … FROM items WHERE status = 'active' AND deleted_at IS NULL
  AND id IN (SELECT id FROM radar_list_reps)
  ORDER BY COALESCE(published_at, first_seen_at) DESC LIMIT 240
-- SEARCH items USING INDEX idx_items_active_time (status=?)                      0.8ms
```

**没有新增 `sort_at` 生成列，也没有新建索引**：它们会是 `idx_items_active_time` 的重复副本，
白白多一份写放大和一次迁移风险。缺的一直是谓词，不是列。
补谓词只在「内层确实只装 active + 未软删」时做（`feedOuterWhere`）：`status=all`、
管理员的待复核/已关闭视图里代表集含非 active 行，补上去会把它们错杀。

**② `INSERT INTO radar_list_reps` 93-119ms（RN）：同一份数据每请求重算一遍。**

代表集只依赖「过滤条件 + 数据版本」，与 `limit` / `offset` / `sort` 无关。
现在用 `dbRevision()|分组表达式|过滤条件|参数` 当签名，签名没变直接复用临时表（0 次写入），
数据一变（任何主库写入都会推高 `dbRevision`）自动重建。

本机实测（20555 行 / 108 组合 / page cache 热 / **开发机单核约为 RN 的 3-4 倍**）：

| 指标 | 改前 | 改后 |
|---|---|---|
| 主列表 SELECT | 46.9ms | **0.8ms** |
| `[feed] sql_ms`（首次，含建 reps） | 72ms | **20ms** |
| `[feed] sql_ms`（复用命中） | 72ms | **4-5ms** |
| `changes`（临时表写入行数） | 8604 | **0（复用）** |

换算到 RN 只能估：主列表那一条按 47 → 0.8 的比例是数量级改善，不受单核差影响；
reps 重建在 RN 上是 93-119ms，复用后归零——**这两条都不再依赖机器快慢**。

## 3. 怎么观测（默认全关）

```bash
# 慢在哪条 SQL
SLOW_QUERY_MS=200 pnpm dev

# 主线程被占住多少毫秒、当时在处理什么请求
EVENT_LOOP_LAG_MS=1000 pnpm dev
```

两个开关的判据不一样，别混：

| 看到什么 | 说明 | 下一步 |
|---|---|---|
| `[slow-sql] 812ms (prepare 0 / exec 812) op=get params=62 :: SELECT COUNT(*) …` | 单条 SQL 慢 | 看 `EXPLAIN QUERY PLAN`，找索引或改写 |
| `[event-loop] 主线程被占用 3400ms，阻塞结束时仍在处理 /api/ai/reclassify`，同时 slow-sql 里**没有**对应记录 | 慢在同步 JS（正则扫全表 / 大批量分类 / 大事务），索引救不了 | 改分批 + 让出事件循环，见第 4 节 |

`/health` 超时但 `/rss.xml` 正常，就是第二种：请求排在一条长同步任务后面。

## 4. 仍然存在的同步阻塞候选（未在本轮重构）

按「会不会在 2 万条规模上占住主线程几十秒」排序：

| 位置 | 形态 | 量级判断 |
|---|---|---|
| `POST /api/ai/reclassify`（`routes.ts`） | 一个请求里 `for (0..40)` 批次连续跑 `reclassifyStoredItems`，每批 500 行、每行 `SUBSTR(content,1,12000)` 走完整套规则分类 | **最可能几十秒**：2 万行 = 40 批 × 500 行 × 12KB 正则，中间没有 `await` |
| `POST /api/admin/classification/audit` | 后台批次，批间让出事件循环 | 单批 500 行，约 0.3~1s；不阻塞但会拉高延迟 |
| `blockRuleStats()`（`/api/block-rules`） | 把全部 active 条目拉进 JS，跑「规则数 × 条目数」次正则/子串匹配 | 30 条规则 × 2 万行 ≈ 每秒几万次匹配；按 `dbRevision` 缓存，但采集器一写库就失效 |
| `ensureBlockedItemsBackfill()`（启动） | 全表跑正则规则、写 `blocked_items` | 启动期几秒；空表 + 有正则规则时会 `await` 再 listen |
| 采集批处理（`collectors/*`） | 单源串行、每源一个事务 | 单轮 1~5 秒（见 [timing.md](timing.md)），偶发大源会到十几秒 |
| `retention.runCleanup`（启动 + 每 12 小时） | 多条 `DELETE`，含「用户关闭」的软删判定 | 2 万行量级是百毫秒级；行数上一个数量级前不用管 |
| 聚类索引冷建（`warmClusterCache` / `createClusterScope`） | 启动预热 + 5 分钟 TTL 过期后首次请求补建 | 130 组 × 8ms ≈ 1s（谓词修好后）；`kind IS ?` 时期是 514ms |

## 5. 还没解决的那一块：屏蔽词下推

`blockRuleWhere()` 给每条关键词规则生成一个
`LOWER(title || ' ' || COALESCE(summary,'')) NOT LIKE '%词%'`，每一行都要为每条规则重算一次。

实测（16 条规则、摘要 603 字符、19522 行，单遍计数）：

| 写法 | 耗时 |
|---|---|
| 现状（每条规则一个 `NOT LIKE`） | 962ms |
| 去掉冗余的 `LOWER()`（SQLite 的 `LIKE` 本身对 ASCII 不分大小写） | 891ms |
| 预先把小写文本存成一列（`search_blob`），规则直接扫这一列 | 396ms |
| 只扫标题（不参与摘要匹配） | 96ms |
| 无屏蔽词 | 0.3ms |

也就是说：**规则数 × 摘要长度决定了下限**，索引帮不上忙（`%词%` 用不了 B-tree）。
三条可选路线，按代价排序：

1. **规则只匹配标题**（96ms，2 万行/16 规则）—— 语义变化，需要产品确认；
2. **预计算 `search_blob` 列**（396ms）—— 语义不变，但要么重建表（STORED 生成列不支持 `ALTER TABLE ADD COLUMN`），
   要么挂触发器维护，写路径变慢、还得回填历史行；
3. **FTS5 trigram 索引**（理论上是索引级）—— 语义不变、最快，但要新增虚拟表 + 触发器 + 迁移，工作量最大。

在此之前，**先减少扫描遍数**比换写法更划算：`/api/stats` 目前仍为 4~5 个聚合各扫一遍全表。

---

## 6. 锁等待：为什么它能把「一次等待」放大成「全站停摆」

线上另有一组症状：请求随机 45~90 秒不返回、`/health` 也超时、进程 CPU 0.4%、`State: S (sleeping)`、
`ss` 看不到连接。这组特征只有一个已知解释能同时对上：**SQLite 的 busy handler 在睡**
（usleep 重试，期间 CPU 为 0、无网络、进程 S 态）。

### 6.1 读路径本身不会触发它（已实测排除）

把 24 条 GET 路径逐条过一遍（`SITE_MODE=public` 与 `selfhost`、游客与登录用户、含 `personal=1`、
`/api/items/:id`、`/api/stats`、`/rss.xml`、`/api/me/*`），每次请求前后取
`SELECT total_changes()` 与 `PRAGMA data_version`：**全部为 0**，且没有任何 `op=run` 语句。
也就是说 `GET /api/items` 是纯读，它自己不会去抢写锁。

### 6.2 它仍然能卡住读请求 —— 前提是数据库不在 WAL

| 场景（另起进程持锁，本进程打 `GET /api/items?limit=1`） | 耗时 | 期间 CPU |
|---|---|---|
| WAL + 别人 `BEGIN IMMEDIATE` | **4ms** | 0ms |
| WAL + 别人 `BEGIN EXCLUSIVE` | **43ms** | 32ms |
| 回滚日志（delete）模式 + 别人 `BEGIN EXCLUSIVE` | **4057ms**（等满持锁时长） | 47ms / 4057ms ≈ 1% |

`journal_mode` 是**持久属性**，正常情况下第一个进程切过去之后永远都是 wal。但 v1.7.0 把
`PRAGMA journal_mode = WAL` 包进了 try/catch：切换失败只打一行 warn 就继续跑（v1.6.0 没有这层 catch，
失败会直接抛错退出）。于是存在一种 v1.6.0 不可能出现的形态：**进程在回滚日志模式下长期运行**，
此时读会被写事务的 EXCLUSIVE 阶段挡住。

现在启动会打一行 `[db] journal_mode=… busy_timeout=…`，不是 wal 时直接报 error 并写明后果。

### 6.3 真正的放大器：同步绑定下「等待 = 全站停摆」

`node:sqlite` 是同步 API，busy handler 的 usleep 发生在**调用线程**上，也就是事件循环里：

```
另起进程持写锁 3000ms → 本进程写一条：耗时 3072ms，期间 50ms 定时器 tick 0 次（本应 61 次），CPU 0ms
另起进程持写锁 6000ms → 本进程写一条：耗时 6103ms，期间 50ms 定时器 tick 0 次（本应 122 次），CPU 0ms
```

所以任何一次锁等待都不是「一个请求慢」，而是**整个进程在这一段时间内不响应任何请求**
（包括 `/health` 这种只做 `SELECT 1` 的）。这解释了为什么 `/health` 会和业务接口一起超时。

### 6.4 因此：迁移期 20 秒，常态 2 秒

- `BOOT_BUSY_TIMEOUT_MS = 20000`：只覆盖启动与迁移。双进程同时首启时，后到者要在切 WAL /
  迁移事务上等一等，超时太短会留下「迁移只跑了一半」的库。
- 常态默认 **2 秒**，环境变量 `DB_BUSY_TIMEOUT_MS` 可覆盖。`migrate()` 结束时切换。

取舍：2 秒意味着「撞上别的进程的长事务时快速失败（`database is locked`）并让调用方重试」，
而不是把整台机器的所有请求一起挂 20 秒。采集/CLI 这类批处理进程如果确实需要更长等待，
给它们单独设 `DB_BUSY_TIMEOUT_MS`。

另外，写语句耗时超过 500ms 会**始终**打一行
`[db] 写语句耗时 …ms（>500ms，几乎肯定是 busy handler 在等锁）`——
这是锁等待留在日志里的唯一直接证据，下次再出现时不用靠猜。

### 6.5 如果线上一再出现，先查这三件事

1. 启动日志里 `[db] journal_mode=` 是不是 `wal`（不是的话见 6.2）。
2. 有没有**第二个进程**在写同一个库（`pnpm collect` 的 cron / 手动 CLI / 另一个容器）——
   只有「别人在写」才会让本进程等锁；同进程内的长写事务只会占 CPU，不会睡。
3. 开 `SLOW_QUERY_MS=1000`，卡死那一次的 stderr 里会出现一条几千毫秒的语句，
   耗时会贴着 `busy_timeout`（2000ms 或 `DB_BUSY_TIMEOUT_MS`）的整数倍。
