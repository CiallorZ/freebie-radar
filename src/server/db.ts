import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { config } from "./config.ts";
import { noteQuery, slowQueryEnabled } from "./slowlog.ts";

let db: DatabaseSync | null = null;
let dbGeneration = 0;

const SCHEMA_VERSION = 1;

/**
 * 迁移体：SQL 脚本，或带守卫的函数（SQLite 没有 ADD COLUMN IF NOT EXISTS）。
 * 字符串脚本按历史口径逐条执行（见 applySqlMigration），函数迁移会被 migrate() 包进事务，
 * 所以函数迁移体里**不要**写 BEGIN / COMMIT / ROLLBACK，也不要指望在迁移体里改
 * `PRAGMA foreign_keys`（事务里它是空操作）——需要这两样的迁移必须声明成自管迁移。
 */
type Migration = string | ((conn: DatabaseSync) => void);

/**
 * 自管事务的迁移：migrate() 不给它套外层事务，迁移体自己负责 BEGIN / COMMIT / ROLLBACK。
 * 需要它的有两种：`PRAGMA foreign_keys = OFF` 只能在事务外执行（users 重建）；
 * 以及自带事务、但必须把 `PRAGMA user_version` 一起提交的迁移（v44/v45 的结构修复）。
 *
 * `managesVersion: true` 表示迁移体**自己**在同一事务里推进 user_version，migrate() 不再补一句
 * （见 selfManagedAtomic 与审查必改第 3 条：结构修复与版本号必须同生共死）。
 */
type SelfManagedMigration = {
  selfManaged: true;
  managesVersion?: true;
  run: (conn: DatabaseSync, version: number) => void;
};

const selfManaged = (run: (conn: DatabaseSync, version: number) => void): SelfManagedMigration => ({ selfManaged: true, run });

/** 自带事务、并且把 user_version 一起提交的自管迁移（结构修复类必须用它）。 */
const selfManagedAtomic = (run: (conn: DatabaseSync, version: number) => void): SelfManagedMigration => ({
  selfManaged: true,
  managesVersion: true,
  run,
});
/**
 * 「纯守卫型」迁移：迁移体自己用 PRAGMA table_info 判断列是否已存在，追加的 DDL 全是幂等的
 * （CREATE INDEX IF NOT EXISTS / DROP INDEX IF EXISTS），没有数据写入。
 * 只有这类迁移允许把 duplicate column 当成「另一个进程已经做完同一段」继续推进版本号；
 * 含数据写入的迁移一律抛出（见 applyMigration）。
 */
type GuardedMigration = { guarded: true; run: (conn: DatabaseSync) => void };

const guarded = (run: (conn: DatabaseSync) => void): GuardedMigration => ({ guarded: true, run });

/** MIGRATIONS 的元素：普通迁移体、纯守卫型迁移，或自管事务迁移。 */
type MigrationEntry = Migration | GuardedMigration | SelfManagedMigration;

function isSelfManaged(migration: MigrationEntry): migration is SelfManagedMigration {
  return typeof migration === "object" && "selfManaged" in migration;
}

const MIGRATIONS: MigrationEntry[] = [
  /* v1 */ `
  CREATE TABLE IF NOT EXISTS sources (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    kind         TEXT NOT NULL,
    enabled      INTEGER NOT NULL DEFAULT 1,
    config       TEXT NOT NULL DEFAULT '{}',
    cursor       TEXT,
    last_run_at  TEXT,
    last_status  TEXT,
    last_error   TEXT,
    created_at   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS runs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id    TEXT NOT NULL,
    started_at   TEXT NOT NULL,
    finished_at  TEXT,
    status       TEXT NOT NULL DEFAULT 'running',
    fetched      INTEGER NOT NULL DEFAULT 0,
    inserted     INTEGER NOT NULL DEFAULT 0,
    skipped      INTEGER NOT NULL DEFAULT 0,
    duration_ms  INTEGER,
    error        TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_runs_source ON runs(source_id, started_at DESC);

  CREATE TABLE IF NOT EXISTS items (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id     TEXT NOT NULL,
    external_id   TEXT NOT NULL,
    url           TEXT NOT NULL,
    url_key       TEXT NOT NULL,
    title         TEXT NOT NULL,
    summary       TEXT,
    author        TEXT,
    category      TEXT,
    tags          TEXT NOT NULL DEFAULT '[]',
    score         REAL NOT NULL DEFAULT 0,
    expires_at    TEXT,
    published_at  TEXT,
    raw           TEXT NOT NULL DEFAULT '{}',
    status        TEXT NOT NULL DEFAULT 'active',
    starred       INTEGER NOT NULL DEFAULT 0,
    ai            TEXT,
    first_seen_at TEXT NOT NULL,
    last_seen_at  TEXT NOT NULL,
    UNIQUE(source_id, external_id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_items_url_key ON items(url_key);
  CREATE INDEX IF NOT EXISTS idx_items_published ON items(published_at DESC);
  CREATE INDEX IF NOT EXISTS idx_items_score ON items(score DESC);
  CREATE INDEX IF NOT EXISTS idx_items_category ON items(category);
  CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);

  CREATE TABLE IF NOT EXISTS digests (
    date        TEXT PRIMARY KEY,
    item_ids    TEXT NOT NULL DEFAULT '[]',
    payload     TEXT NOT NULL DEFAULT '{}',
    created_at  TEXT NOT NULL,
    pushed_at   TEXT
  );
  `,

  /* v2：关键词订阅与提醒 */
  `
  CREATE TABLE IF NOT EXISTS subscriptions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    keyword     TEXT NOT NULL UNIQUE,
    created_at  TEXT NOT NULL,
    last_hit_at TEXT

  );
  CREATE INDEX IF NOT EXISTS idx_subs_keyword ON subscriptions(keyword);
  `,

  /* v3：时效性 —— 每源采集间隔、正文快照、抽取到的兑换码 */
  `
  ALTER TABLE sources ADD COLUMN interval_sec INTEGER NOT NULL DEFAULT 10800;
  ALTER TABLE items ADD COLUMN content TEXT;
  ALTER TABLE items ADD COLUMN codes TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE items ADD COLUMN pushed_at TEXT;
  CREATE INDEX IF NOT EXISTS idx_items_codes ON items(codes);
  `,

  /* v4：价格 —— 「最高能付多少」筛选 */
  `
  ALTER TABLE items ADD COLUMN price REAL;
  ALTER TABLE items ADD COLUMN is_free INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS idx_items_price ON items(price);
  `,

  /* v5：屏蔽词规则 + 已读标记 */
  `
  CREATE TABLE IF NOT EXISTS block_rules (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    pattern    TEXT NOT NULL,
    mode       TEXT NOT NULL DEFAULT 'keyword',
    scope      TEXT NOT NULL DEFAULT 'all',
    enabled    INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_block_unique ON block_rules(pattern, scope);
  ALTER TABLE items ADD COLUMN read_at TEXT;
  `,

  /* v6：推送设置 + 推送记录 + 标题归一化去重 */
  `
  CREATE TABLE IF NOT EXISTS settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS push_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    kind       TEXT NOT NULL,
    item_ids   TEXT NOT NULL DEFAULT '[]',
    text       TEXT NOT NULL DEFAULT '',
    count      INTEGER NOT NULL DEFAULT 0,
    ok         INTEGER NOT NULL DEFAULT 1,
    error      TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_push_log_time ON push_log(created_at DESC);
  ALTER TABLE items ADD COLUMN title_key TEXT;
  CREATE INDEX IF NOT EXISTS idx_items_title_key ON items(title_key);
  `,

  /* v7：把 AI 判定摊平成独立列 —— 用 json_extract 过滤会让 4000+ 行的查询从 0.7s 掉到 90s 超时 */
  `
  ALTER TABLE items ADD COLUMN ai_keep INTEGER;
  CREATE INDEX IF NOT EXISTS idx_items_ai_keep ON items(ai_keep);
  UPDATE items SET ai_keep = json_extract(ai, '$.keep') WHERE ai IS NOT NULL AND ai_keep IS NULL;
  `,

  /* v8：列表默认按 status + ai_keep 过滤再按 score 排序，5000+ 行没复合索引要 4 秒 */
  `
  CREATE INDEX IF NOT EXISTS idx_items_feed ON items(status, ai_keep, score DESC);
  CREATE INDEX IF NOT EXISTS idx_items_score ON items(score DESC);
  `,

  /* v9：不带 ai_keep 条件时，(status, ai_keep, score) 用不上排序，退化成全表排序 */
  `
  CREATE INDEX IF NOT EXISTS idx_items_status_score ON items(status, score DESC);
  `,

  /* v10：获取方式 —— 区分「直接白嫖」与抽奖/试用/推广/有条件，单独隔离 */
  `
  ALTER TABLE items ADD COLUMN obtain TEXT;
  CREATE INDEX IF NOT EXISTS idx_items_obtain ON items(obtain);
  `,

  /* v11：保鲜期查询要按 COALESCE(published_at, first_seen_at) 过滤，普通索引覆盖不到 */
  `
  CREATE INDEX IF NOT EXISTS idx_items_effective_time ON items(COALESCE(published_at, first_seen_at));
  `,

  /* v12：双语跨源别名字典，让英文与纯中文报道在同一 title_key 下合并 */
  `
  CREATE TABLE IF NOT EXISTS title_aliases (
    alias     TEXT PRIMARY KEY,
    canonical TEXT NOT NULL
  );
  `,

  /* v13：停用实测 0 留存的纯新闻/硬折扣/静态清单源，避免白占 AI 一审配额 */
  `
  UPDATE sources SET enabled = 0
   WHERE id IN (
     'rss-hnrss',
     'rss-9to5toys',
     'rss-52pojie',
     'rss-fuliba',
     'github-public-apis',
     'github-awesome-ai',
     'github-selfhosted'
   );
  `,

  /* v14：清理与 NodeSeek 重复的 tg-cn-deals 及实测 <1% 留存的泛资讯/静态源；Reddit 拉长周期防 429 */
  `
  UPDATE sources SET enabled = 0
   WHERE id IN (
     'tg-cn-deals',
     'rss-smzdm',
     'rss-ithome',
     'linuxdo-resource',
     'v2ex-share',
     'rss-producthunt',
     'rss-sspai',
     'rss-appinn',
     'rss-ruanyifeng',
     'rss-iapps',
     'github-free-for-dev'
   );
  UPDATE sources SET interval_sec = 2700
   WHERE id LIKE 'rss-reddit-%' AND interval_sec < 2700;
  `,

  /* v15：引入内容形态 kind 与 AI 质量分 ai_quality，解耦「低噪有效」与「必须免费白嫖」 */
  `
  ALTER TABLE items ADD COLUMN kind TEXT;
  ALTER TABLE items ADD COLUMN ai_quality INTEGER;
  CREATE INDEX IF NOT EXISTS idx_items_kind ON items(kind);
  UPDATE items
     SET kind = CASE
       WHEN ai_keep = 0 THEN 'noise'
       WHEN category = 'opensource' THEN 'opensource'
       WHEN obtain = 'paid' THEN 'deal'
       ELSE 'freebie'
     END
   WHERE kind IS NULL;
  UPDATE items
     SET ai_quality = json_extract(ai, '$.quality')
   WHERE ai IS NOT NULL AND ai_quality IS NULL;
  `,

  /* v16：保存封面图 URL，支撑 2/3 列图文卡片布局 */
  `
  ALTER TABLE items ADD COLUMN image_url TEXT;
  `,

  /* v17：把旧版 AI 自定义入口噪音词自动迁移到全局屏蔽规则 block_rules，统一成一套规则 */
  `
  INSERT OR IGNORE INTO block_rules (pattern, mode, scope, enabled, created_at)
  SELECT DISTINCT TRIM(je.value), 'keyword', 'all', 1, datetime('now')
    FROM settings s, json_each(s.value, '$.customNoiseKeywords') je
   WHERE s.key = 'ai'
     AND json_valid(s.value)
     AND json_type(s.value, '$.customNoiseKeywords') = 'array'
     AND TRIM(je.value) != '';
  UPDATE settings
     SET value = json_set(value, '$.customNoiseKeywords', json('[]'))
   WHERE key = 'ai'
     AND json_valid(value)
     AND json_type(value, '$.customNoiseKeywords') = 'array';
  `,
  /* v18：推送记录保存「为什么推它」；日报表区分日报与周报 */
  `
  ALTER TABLE push_log ADD COLUMN reason TEXT;
  ALTER TABLE digests ADD COLUMN kind TEXT NOT NULL DEFAULT 'daily';
  `,
  /* v19：记录 AI 实际判定时间，让「最近判定样本」按真实审核时间倒序展示 */
  `
  ALTER TABLE items ADD COLUMN ai_reviewed_at TEXT;
  UPDATE items SET ai_reviewed_at = COALESCE(last_seen_at, first_seen_at) WHERE ai IS NOT NULL AND ai_reviewed_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_items_ai_reviewed ON items(ai_reviewed_at DESC);
  `,
  /* v20：把旧版统一归进 info 的时政/国际要闻拆分到 kind='news'（重要新闻），避免与行业资讯混杂 */
  `
  UPDATE items
     SET kind = 'news'
   WHERE kind = 'info'
    AND category IN ('headline', 'world');
  `,
  /* v21：AI 语义去重聚类 ID（同一活动/福利/事件共享 canonical_id，根条目自身也置为 rootId） */
  `
  ALTER TABLE items ADD COLUMN canonical_id INTEGER;
  CREATE INDEX IF NOT EXISTS idx_items_canonical_id ON items(canonical_id);
  `,
  /* v22：网盘资源与网课教程独立成类，历史条目按标题关键词重新落位 */
  `
  UPDATE items SET category = 'pan'
   WHERE status = 'active'
     AND COALESCE(category, '') IN ('media', 'cloud', 'other', '')
     AND title NOT LIKE '%浏览器%'
     AND (title LIKE '%网盘%' OR title LIKE '%云盘%' OR title LIKE '%阿里云盘%' OR title LIKE '%百度网盘%'
          OR title LIKE '%夸克%' OR title LIKE '%提取码%' OR title LIKE '%转存%' OR title LIKE '%115网盘%');

  UPDATE items SET category = 'course'
   WHERE status = 'active'
     AND COALESCE(category, '') IN ('edu', 'other', '')
     AND (title LIKE '%网课%' OR title LIKE '%课程%' OR title LIKE '%公开课%' OR title LIKE '%训练营%'
          OR title LIKE '%课件%' OR title LIKE '%讲义%' OR title LIKE '%视频教程%');
  `,
  /* v23：修正 v22 里裸 %115% 造成的误判（如「115 美元」），只保留真正带网盘信号的条目 */
  `
  UPDATE items SET category = 'other'
   WHERE status = 'active'
     AND category = 'pan'
     AND title NOT LIKE '%网盘%'
     AND title NOT LIKE '%云盘%'
     AND title NOT LIKE '%提取码%'
     AND title NOT LIKE '%转存%'
     AND title NOT LIKE '%夸克%';
  `,
  /* v24：规则内容分单独落库，AI 审核后从它重算综合分，避免二次校准漂移 */
  `
  ALTER TABLE items ADD COLUMN base_score REAL;
  UPDATE items SET base_score = score WHERE base_score IS NULL;
  `,
  /* v25：把误落进「网盘/网课」的影视剧集与新闻移回正确分类 */
  `
  UPDATE items SET category = 'media'
   WHERE status = 'active' AND category = 'pan'
     AND (title LIKE '%更至%' OR title LIKE '%1080P%' OR title LIKE '%4K%' OR title LIKE '%剧集%'
          OR title LIKE '%动漫%' OR title LIKE '%电影%' OR title LIKE '%全集%' OR title LIKE '%年番%');

  UPDATE items SET category = 'security'
   WHERE status = 'active' AND category = 'pan' AND title LIKE '%SOCKS5%';

  UPDATE items SET category = 'other'
   WHERE status = 'active' AND category IN ('pan', 'course')
     AND (title LIKE '%签署%' OR title LIKE '%备忘录%' OR title LIKE '%论坛%' OR title LIKE '%峰会%'
          OR title LIKE '%发布会%' OR title LIKE '%暗改%' OR title LIKE '%限制加码%');
`,
  /* v26：网盘里的课程/讲义/书籍资料归「网课/教程」，让 pan 只留纯网盘分享 */
  `
  UPDATE items SET category = 'course'
   WHERE status = 'active' AND category = 'pan'
     AND (title LIKE '%课程%' OR title LIKE '%讲义%' OR title LIKE '%训练班%' OR title LIKE '%讲完%'
          OR title LIKE '%节短课%' OR title LIKE '%实战篇%' OR title LIKE '%一套书%' OR title LIKE '%电子书%');
  `,
  /* v27：实地福利独立成类，把线下门店/快闪/商场现场领取的实物从「实物/优惠」里拆出来 */
  `
  UPDATE items SET category = 'offline'
   WHERE status = 'active'
     AND COALESCE(category, '') IN ('goods', 'other', '')
     AND (title LIKE '%现场%' OR title LIKE '%到店%' OR title LIKE '%进店%' OR title LIKE '%门店%'
          OR title LIKE '%实体店%' OR title LIKE '%快闪%' OR title LIKE '%商场%' OR title LIKE '%专柜%'
          OR title LIKE '%自提%' OR title LIKE '%试吃%' OR title LIKE '%试饮%' OR title LIKE '%派样%'
          OR title LIKE '%店庆%' OR title LIKE '%开业%' OR title LIKE '%附近%' OR title LIKE '%线下%')
     AND title NOT LIKE '%记者%' AND title NOT LIKE '%直播%' AND title NOT LIKE '%直击%'
     AND title NOT LIKE '%发布会%' AND title NOT LIKE '%峰会%' AND title NOT LIKE '%论坛%'
     AND title NOT LIKE '%通报%' AND title NOT LIKE '%签署%' AND title NOT LIKE '%白皮书%'
     AND title NOT LIKE '%备忘录%';
  `,
  /* v28：公开站多用户 —— 登录用户、会话、个人状态/规则/推送，以及邀请码与运营配置。
     users.id 的 "CHECK (id > 0)" 不是装饰：personalize.ts 用 0 当「自建站哨兵 userId」，
     真实用户 id 必须**物理上**取不到 0，否则哨兵会和某个真实用户撞键（审查 P2-d）。
     AUTOINCREMENT 本来也不自增 0（从 1 起），但显式 INSERT ... id = 0
     （测试夹具、导入工具）照样写得进去，所以约束要落在 DDL 上而不是靠约定。
     注意：改这段 DDL 只影响**新库**；既有库要等 users 重建（v41/v44）才会带上这条约束。 */
  `
  CREATE TABLE IF NOT EXISTS users (
    id             INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
    linuxdo_id     INTEGER NOT NULL UNIQUE,
    username       TEXT NOT NULL,
    name           TEXT,
    avatar_url     TEXT,
    trust_level    INTEGER NOT NULL DEFAULT 0,
    disabled       INTEGER NOT NULL DEFAULT 0,
    rss_token      TEXT NOT NULL UNIQUE,
    invited_by_id  INTEGER,
    created_at     TEXT NOT NULL,
    last_login_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id         TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

  CREATE TABLE IF NOT EXISTS invite_codes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    code       TEXT NOT NULL UNIQUE,
    max_uses   INTEGER NOT NULL DEFAULT 1,
    used_count INTEGER NOT NULL DEFAULT 0,
    disabled   INTEGER NOT NULL DEFAULT 0,
    note       TEXT,
    expires_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS invite_redemptions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    invite_id   INTEGER NOT NULL REFERENCES invite_codes(id) ON DELETE CASCADE,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    redeemed_at TEXT NOT NULL,
    UNIQUE(invite_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS user_item_states (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    hidden     INTEGER NOT NULL DEFAULT 0,
    starred    INTEGER NOT NULL DEFAULT 0,
    read_at    TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS idx_uis_user_hidden ON user_item_states(user_id, hidden);
  CREATE INDEX IF NOT EXISTS idx_uis_user_starred ON user_item_states(user_id, starred);
  CREATE INDEX IF NOT EXISTS idx_uis_item_starred ON user_item_states(item_id, starred);

  CREATE TABLE IF NOT EXISTS user_block_rules (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    pattern    TEXT NOT NULL,
    mode       TEXT NOT NULL DEFAULT 'keyword',
    scope      TEXT NOT NULL DEFAULT 'all',
    enabled    INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    UNIQUE(user_id, pattern, scope)
  );

  CREATE TABLE IF NOT EXISTS user_subscriptions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    keyword     TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    last_hit_at TEXT,
    UNIQUE(user_id, keyword)
  );

  CREATE TABLE IF NOT EXISTS user_push_configs (
    user_id           INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    enabled           INTEGER NOT NULL DEFAULT 0,
    bot_token_enc     TEXT,
    bot_token_mask    TEXT,
    chat_id           TEXT NOT NULL DEFAULT '',
    settings          TEXT NOT NULL DEFAULT '{}',
    use_global_blocks INTEGER NOT NULL DEFAULT 1,
    daily_enabled     INTEGER NOT NULL DEFAULT 0,
    consecutive_fails INTEGER NOT NULL DEFAULT 0,
    last_error        TEXT,
    last_flush_at     TEXT,
    last_pushed_at    TEXT,
    updated_at        TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_push_deliveries (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    title_key  TEXT,
    status     TEXT NOT NULL,
    reason     TEXT,
    route_name TEXT,
    queued_at  TEXT NOT NULL,
    sent_at    TEXT,
    UNIQUE(user_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS idx_upd_user_status ON user_push_deliveries(user_id, status, queued_at);
  CREATE INDEX IF NOT EXISTS idx_upd_user_sent ON user_push_deliveries(user_id, sent_at DESC);

  CREATE TABLE IF NOT EXISTS user_push_logs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    item_ids   TEXT NOT NULL DEFAULT '[]',
    text       TEXT NOT NULL DEFAULT '',
    count      INTEGER NOT NULL DEFAULT 0,
    ok         INTEGER NOT NULL DEFAULT 1,
    error      TEXT,
    reason     TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_upl_user_time ON user_push_logs(user_id, created_at DESC);
  `,
  /* v29：实地福利收紧 —— 只命中地点词（现场/附近/门店）却没有领取动作的资讯与闲聊被误判进 offline，移出 */
  `
  UPDATE items SET category = 'other'
   WHERE status = 'active' AND category = 'offline'
     AND (COALESCE(kind, '') IN ('news', 'info', 'noise')
          OR title LIKE '%不合格%' OR title LIKE '%抽检%' OR title LIKE '%通报%'
          OR title LIKE '%有吗%' OR title LIKE '%我想%' OR title LIKE '%求租%'
          OR title LIKE '%转租%' OR title LIKE '%租房%' OR title LIKE '%合租%'
          OR title LIKE '%记者%' OR title LIKE '%发布会%' OR title LIKE '%峰会%');
  `,
  /* v30：资源荟萃默认固定归网盘；保留自定义 config、启停和全部个人状态 */
  `
  UPDATE sources SET config = json_set(config, '$.fixedCategory', 'pan')
   WHERE id = 'linuxdo-resource' AND json_valid(config)
     AND json_type(config, '$.fixedCategory') IS NULL;
  UPDATE items SET category = 'pan',
    ai = CASE WHEN json_valid(ai) THEN CASE WHEN json_type(ai) = 'object' THEN json_set(ai, '$.category', 'pan') ELSE ai END ELSE ai END
   WHERE source_id = 'linuxdo-resource' AND
     NOT EXISTS (
       SELECT 1 FROM sources WHERE id = 'linuxdo-resource' AND json_valid(config)
         AND json_type(config, '$.fixedCategory') IS NOT NULL
         AND json_extract(config, '$.fixedCategory') IS NOT 'pan'
     );
  `,
  /* v31：人工分类优先于所有自动写入；SQLite 护栏覆盖 CLI/后台重审等写入 */
  `
  CREATE TABLE IF NOT EXISTS item_classification_overrides (
    item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    category TEXT,
    kind TEXT,
    note TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    CHECK(category IS NOT NULL OR kind IS NOT NULL)
  );
  CREATE TRIGGER IF NOT EXISTS enforce_manual_item_classification
  AFTER UPDATE OF category, kind ON items
  WHEN EXISTS (
    SELECT 1 FROM item_classification_overrides o WHERE o.item_id = NEW.id
      AND ((o.category IS NOT NULL AND NEW.category IS NOT o.category)
        OR (o.kind IS NOT NULL AND NEW.kind IS NOT o.kind))
  )
  BEGIN
    UPDATE items SET
      category = COALESCE((SELECT category FROM item_classification_overrides WHERE item_id = NEW.id), category),
      kind = COALESCE((SELECT kind FROM item_classification_overrides WHERE item_id = NEW.id), kind)
      WHERE id = NEW.id;
  END;
  CREATE TRIGGER IF NOT EXISTS apply_manual_item_classification
  AFTER INSERT ON item_classification_overrides
  BEGIN
    UPDATE items SET category = COALESCE(NEW.category, category), kind = COALESCE(NEW.kind, kind) WHERE id = NEW.item_id;
  END;
  CREATE TRIGGER IF NOT EXISTS update_manual_item_classification
  AFTER UPDATE OF category, kind ON item_classification_overrides
  BEGIN
    UPDATE items SET category = COALESCE(NEW.category, category), kind = COALESCE(NEW.kind, kind) WHERE id = NEW.item_id;
  END;
  `,

  /* v32：按「有效时间」排序的复合索引 —— 列表默认按 COALESCE(published_at, first_seen_at) DESC 排，
     旧索引都带 score，SQLite 只能走 status 前缀再建 TEMP B-TREE 排全表 1.6 万行（单次 4-7 秒）。 */
  `
  CREATE INDEX IF NOT EXISTS idx_items_status_time
    ON items(status, COALESCE(published_at, first_seen_at) DESC);
  `,
  /* v33：外部检索源 —— 只读外部 API，结果永不落 items；配一张短缓存表省掉重复外呼 */
  `
  CREATE TABLE IF NOT EXISTS external_providers (
    id         TEXT PRIMARY KEY,
    label      TEXT NOT NULL,
    builtin    INTEGER NOT NULL DEFAULT 0,
    enabled    INTEGER NOT NULL DEFAULT 1,
    config     TEXT NOT NULL DEFAULT '{}',
    sort       INTEGER NOT NULL DEFAULT 100,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS external_cache (
    provider   TEXT NOT NULL,
    q_key      TEXT NOT NULL,
    hits       TEXT NOT NULL DEFAULT '[]',
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (provider, q_key)
  );
  CREATE INDEX IF NOT EXISTS idx_external_cache_time ON external_cache(fetched_at);
  INSERT OR IGNORE INTO external_providers (id, label, builtin, enabled, config, sort, created_at)
    VALUES ('searchgal', 'SearchGal · Galgame', 1, 1, '{"baseUrl":"https://netlify.api.searchgal.top","perSite":8}', 10, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  /* PanSou 默认停用：必须先自建实例（docker run ghcr.io/fish2018/pansou）再填 baseUrl，否则只会刷错误 */
  INSERT OR IGNORE INTO external_providers (id, label, builtin, enabled, config, sort, created_at)
    VALUES ('pansou', 'PanSou · 网盘资源', 1, 0, '{"baseUrl":"","perType":6}', 20, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  /* SearXNG 同理默认停用：自建实例 + settings.yml 开 json 才有输出 */
  INSERT OR IGNORE INTO external_providers (id, label, builtin, enabled, config, sort, created_at)
    VALUES ('searxng', 'SearXNG · 网页搜索', 1, 0, '{"baseUrl":"","categories":""}', 30, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  `,
  /* v34：记住每个采集源上次套用的是哪一版种子（指纹）。
     种子变了才覆盖 config / interval_sec，没变就不动管理员的调整；name 一律不覆盖。
     用独立表而不是给 sources 加列：`CREATE TABLE IF NOT EXISTS` 天然幂等，
     老库重跑迁移（测试里会用 PRAGMA user_version 回拨来模拟）不会撞 duplicate column。 */
  `
  CREATE TABLE IF NOT EXISTS source_seed_versions (
    source_id  TEXT PRIMARY KEY,
    hash       TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  /* v35：正则屏蔽的命中结果持久化。
     正则没法下推成 SQL，以前每次列表请求拉全表 5000+ 行跑 JS 正则（5-6 秒），
     只要插入一条 active 条目缓存就失效重算。现在把命中落到这张表，查询退化为 NOT IN 子查询。
     item_id 外键 ON DELETE CASCADE：getDb() 每连接都开 PRAGMA foreign_keys=ON，
     条目被 retention 或手动删除时这里的行自动消失，不需要额外的孤儿清理任务。 */
  `
  CREATE TABLE IF NOT EXISTS blocked_items (
    item_id    INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    rule_id    TEXT NOT NULL,
    matched_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_blocked_items_rule ON blocked_items(rule_id);
  `,
  /* v36：攒批推送队列落库。
     以前 queue 是纯内存数组 + slice(-200)：进程重启丢队列，超限静默截断。
     一条元素 = 一个条目（enqueue 按 item_id 去重，全局广播），所以 item_id 唯一即可；
     面向单个用户的投递走 user_push_deliveries，不在这张表。
     SQL 里没有外键：条目被 retention 删掉后待发行仍需保留（推送时二次回查发现条目没了会自行丢弃并删行），
     这里加 CASCADE 反而会让「删了条目但推送记录丢失」变得更难排查。 */
  `
  CREATE TABLE IF NOT EXISTS push_pending (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id    INTEGER NOT NULL UNIQUE,
    source_id  TEXT NOT NULL,
    payload    TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_push_pending_created ON push_pending(created_at);
  CREATE INDEX IF NOT EXISTS idx_push_pending_created ON push_pending(created_at);
  `,
  /* v37：推送待发行的「认领」记录（R2）。
     claimPending 只做 SELECT 时，两个进程能同时读到同一条、各发一次；认领状态放独立表后，
     用一条 INSERT … SELECT … ON CONFLICT DO UPDATE … RETURNING 就能原子地只交给一个连接。
     独立表而不是给 push_pending 加列：`CREATE TABLE IF NOT EXISTS` 幂等，
     老库重跑迁移（测试会回拨 user_version）不会撞 duplicate column。
     租期到期（默认 5 分钟）后可被重新认领，进程崩溃不会永久卡住。 */
  `
  CREATE TABLE IF NOT EXISTS push_pending_claims (
    item_id    INTEGER PRIMARY KEY,
    claimed_at TEXT NOT NULL,
    claimed_by TEXT NOT NULL
  );
  `,
  /* v38：runs 的清理条件是 `started_at < ?`（retention.ts 的 deleteSliced），
     而已有的 idx_runs_source 是 (source_id, started_at DESC)——首列不是 started_at，
     这个条件用不上它，每 500 行一片都会退化成一次全表扫描；驱动是同步的（node:sqlite 的 DatabaseSync），
     整轮清理会一直占着事件循环。
     为什么必须新开一条迁移、不能只补进 v1 的建表脚本：migrate() 只执行
     `current <= v < MIGRATIONS.length` 的那几段，老库的 PRAGMA user_version 已经是 37，
     v1 那段不会再跑——只写在 v1 里，现网的老库永远拿不到这个索引。 */
  `
  CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at);
  `,
  /* v39：推送链路的两个「状态位」，都不给既有表加列。
     原因和 v34/v37 一样：migrate() 只跑 `current <= v < MIGRATIONS.length` 的那几段，而测试会
     把 PRAGMA user_version 回拨后重跑一遍；ALTER TABLE ADD COLUMN 第二次执行就撞 duplicate column，
     所以承载状态一律用 `CREATE TABLE IF NOT EXISTS` 的独立表（天然可重放）。

     push_permanent_failures：4xx 这类配置性错误的落点（400 文本超限、401 token 失效、403 bot 被踢、
     404 chat 不存在）。push_pending 里的行要保留（last_error 供排查），但不能再被 claimPending 认领、
     也不能算进「攒批队列」——否则「配置错了整批发不出去」在面板上看起来一切正常。
     user_push_delivery_claims：个人投递的认领时间。`user_push_deliveries.status='sending'` 表示已被
     某个进程认领、发送中；这张表只回答「这条 sending 卡了多久」，超过租期复位成 queued（进程崩溃兜底）。 */
  `
  CREATE TABLE IF NOT EXISTS push_permanent_failures (
    item_id   INTEGER PRIMARY KEY,
    error     TEXT NOT NULL,
    failed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user_push_delivery_claims (
    delivery_id INTEGER PRIMARY KEY,
    claimed_at  TEXT NOT NULL,
    claimed_by  TEXT NOT NULL
  );
  `,
  /* v40：点赞（个人信号，不参与全局排序）。
     SQLite 没有 ADD COLUMN IF NOT EXISTS，而测试会回拨 user_version 重跑迁移，
     直接 ALTER 第二次会撞 duplicate column；这里用函数守卫先查 PRAGMA table_info。 */
  guarded(repairUserItemStatesLikedColumn),
  /* v41：账号密码登录 —— 重建 users 表（实现见 rebuildUsersTable()，v44 复用同一段逻辑）。
     这段必须在事务外关 foreign_keys、自己管事务，所以是「自管迁移」：
     migrate() 不会给它套外层事务（否则 PRAGMA foreign_keys = OFF 会变成空操作）。 */
  selfManaged(userTableRebuildMigration),
  /* v42：自建模式（selfhost）没有登录用户，个人状态落在 items 全局列。
     v40 只给 user_item_states 加了 liked，自建模式因此点不了赞；
     这里补 items.liked，让两种站点形态的个性化信号一致。
     迁移体是 repairItemsLikedColumn()，与 v44 的补列逻辑共用同一份实现。
     不加索引：没有任何查询按 liked 过滤，items 又是采集期高频写入的表，
     索引只会在每次写入时维护 B-Tree。等「我的点赞」列表真做了再加。 */
  guarded(repairItemsLikedColumn),
  /* v43：items 上的行为时间戳。
     items 只有一行一状态，读/收藏/点赞/关闭各写在同一条记录上，
     没有 per-action 时间就只能拿 first_seen_at 当行为时间——昨天点的赞会被
     「条目 40 天前入库」衰减到 0.4 倍，信号被系统性压低。
     ignored_at 同时给「关闭」提供负反馈的真实时间（此前只能靠 read_at 近似）。
     迁移体是 repairItemsBehaviorColumns()，与 v44 共用同一份实现。 */
  guarded((conn) => repairItemsBehaviorColumns(conn)),
  /* v44：结构修复迁移 —— 「版本号已推进、修复体却没跑」的库都在这里收口。
     历史上它只重建 users，于是留下两个洞（第二轮审查 P0-新-1 / P1-新-1 / P1-新-2）：
       1. 只认 users，items 缺列时什么都不做；而自检在循环之后才跑、版本号已经推到 44，
          下一次启动循环一次都不进 —— 缺列 → 抛错 → 永久 crash loop。
       2. 362d12c 的 v41 已经重建过 users（13 列、**没有** CHECK），REQUIRED_COLUMNS 全满足，
          于是 v44 直接 return，CHECK (id > 0) 永远不会落地（本仓库 dev DB 就是这个形态）。
     现在它按结构逐项补齐，不信任版本号：
       - users 缺列，或 DDL 里没有 CHECK (id > 0) → 重放 rebuildUsersTable()（幂等）；
       - items 缺 liked / liked_at / starred_at / ignored_at / ignored_by / deleted_at → PRAGMA 守卫逐列补。
     补齐后 migrate() 的结构自检必然通过，所以「uv 已是 44 但缺列」的库第一次启动就自愈。
     v44/v45 的结构修复与 user_version 推进在**同一个事务**里（见 atomicStructureRepair）：
     修复体中途失败时 users 重建与已补的列一起回滚，不会留下「结构半成品 + 版本号已前进」。 */
  selfManagedAtomic(atomicStructureRepair),
  /* v45：v44 的救援 —— 上一版 v44 只重建 users，留下两类**已经**停在 uv=44 的存量库：
       1. 循环一次都不进、items 缺 starred_at/ignored_at（审查 P0-新-1 的 half-v43 库升级后就是它）；
       2. 13 列 users（含 password_hash）但没有 CHECK (id > 0)，v44 旧判据看到「不缺列」直接 return
          （审查 P1-新-1；本仓库 data/radar.db 实测就是这个形态）。
     这两类库永远拿不到 v44 的重跑机会，所以在 44→45 这一跳上原样再执行一遍同一份幂等修复体。
     修复体刻意与 v44 共用实现：单点逻辑，改一处两边都生效；重复执行安全（结构完整时只补索引）。 */
  selfManagedAtomic(atomicStructureRepair),
  /* v46：items.deleted_at —— 「用户亲手关闭」的条目由 retention 做**软删**而不是物理删除。
     为什么（审查 R3-P1-1）：ignoredDays（默认 14 天）此前是一条 DELETE，而匿名者在自建站上
     本来就能把条目改成 ignored（/api/self 的个人通道）——等于任何人都能触发一次不可逆的物理删除。
     改成软删后：条目从用户可见面消失（列表 / 详情 / 统计都不再出现），但行还在库里，
     收藏关系、审计线索、标题都保留，管理入口 restore 即可原样恢复。
     AI 判定关闭（items.ignored_by = 'ai'）的条目**仍然硬删**：
     那是机器判噪、不是用户痕迹，留着只会污染库；它们的恢复路径是 admin 重新判定，不是软删。
     判据必须是「能证明是 AI 关的」（ignored_by 溯源列），不能再用 ignored_at 为空去推 ——
     老库里所有「不想看」的 ignored_at 都为空，那样等于把历史人工关闭项整批硬删（审查必改第 1 条）。
     注意：软删的行不会被后续任何保留策略再删（见 retention.ts 的 plan 顺序与 deleted_at 条件），
     要真正清掉只能人工介入——这是「可逆」换来的空间代价，刻意为之。 */
  guarded(repairItemsSoftDeleteColumn),
  /* v47：items.ignored_by（关闭来源：'user' / 'ai'，老库历史行 NULL）。
     为什么必须新开一段、而不是只补进 v43（本仓库唯一一次「已发布形态」的例外，理由如下）：
     迁移链只会跑 `current <= v < MIGRATIONS.length` 的那几段。v43 的修复体补列之后，
     任何**已经**停在 v46 的库（本轮评审期间跑过这个未发布分支的 dev/测试库、以及复审者的本地库）
     循环一次都不进，而 REQUIRED_COLUMNS 新增的这一项只能靠前向迁移补 —— 缺列 → 结构自检抛错 →
     起不来。v47 就是那个前向出口：迁移体与 v43 共用 repairItemsBehaviorColumns（幂等，已存在则只删旧索引）。
     对 v42~v45 及更老的库没有影响：它们本来就会在 v43/v44/v45 里补到这一列，v47 再跑一次是空操作。 */
  guarded((conn) => repairItemsBehaviorColumns(conn)),
  /**
   * v48：列表读路径的部分索引（`deleted_at IS NULL` 的组合）。
   *
   * 为什么需要（v1.7.0 上线事故）：v46 给 items 加了 deleted_at，v46/v47 只建了
   * `idx_items_deleted ON items(deleted_at) WHERE deleted_at IS NOT NULL` —— 那是给「回收站」
   * 和 retention 用的，对**列表**毫无帮助：列表中每一条查询都带 `deleted_at IS NULL`，
   * 而现有索引里没有 deleted_at 这一列，于是
   *
   *   SELECT COUNT(*) FROM items WHERE status='active' AND deleted_at IS NULL
   *
   * 从「扫一遍索引就数完」（COVERING，实测 0.3ms）退化成「逐行回表取 deleted_at」
   * （实测 27.8ms，2 万行；20 万行时是同比例放大，因为回表次数随行数线性增长）。
   * 排序查询 `ORDER BY COALESCE(published_at, first_seen_at) DESC` 也失去了「顺着索引读、
   * 拿到 LIMIT 就停」的能力。
   *
   * 为什么用**部分索引**（`WHERE deleted_at IS NULL`）而不是在普通索引末尾加一列：
   *   1. 软删的行永远是少数（本次故障库里 0 条），它们根本不需要出现在列表索引里；
   *      部分索引把「不可见的行」整体排除在索引之外，索引体积只随可见条目增长，
   *      所以 2 万行与 20 万行两种规模下，「列表要扫的索引条目数」都等于可见条目数。
   *   2. 查询条件与索引的 WHERE 逐字相同，SQLite 一定会把它当作可用索引（不需要统计信息
   *      也能用：谓词蕴含关系是语法层面的，不依赖 sqlite_stat1）。
   *   3. 写入成本可控：`deleted_at IS NULL` 的行本来就在普通索引里；部分索引少维护了软删行。
   *      代价是「软删/恢复」时会同时在两个部分索引里插入/删除条目 —— 那是一次性的管理动作。
   *
   * 索引清单与它覆盖的查询：
   *   idx_items_active_time        (status, COALESCE(published_at, first_seen_at) DESC)
   *        → sort=newest / oldest、集群池、日报选条：WHERE status=? AND deleted_at IS NULL ORDER BY …
   *   idx_items_active_score       (status, score DESC)
   *        → sort=score：每条都要按分数取前 N
   *   idx_items_active_category    (status, category)
   *        → /api/stats 的 GROUP BY category（索引内完成分组与计数，不回表）
   *   idx_items_active_group_time  (status, kind, category, COALESCE(published_at, first_seen_at) DESC)
   *        → 跨源聚类的候选池：WHERE status=? AND kind=? AND category=? ORDER BY 时间 DESC LIMIT 150
   *   idx_items_live_id            (id) WHERE deleted_at IS NULL
   *        → 「活着的行按 id 倒序取前 N」：production 给的 EXPLAIN 就是它
   *          （SELECT * FROM items WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1 → SCAN items）。
   *          这条形态出现在管理端的分批重整（ai-admin 的 ORDER BY id DESC LIMIT ?）里；
   *          只建 id 一列的部分索引就能让 SQLite 顺着索引取活行，软删行完全不进扫描。
   *
   * 迁移体是独立的索引函数（幂等，`CREATE INDEX IF NOT EXISTS`），不 ALTER 表：
   * 测试会把 PRAGMA user_version 回拨后重放整条迁移链，重放时只会空转。
   */
  guarded(repairItemsReadPathIndexes),
  /**
   * v49：聚类时间桶物化成一列（虚拟生成列）+ 索引。
   *
   * 列表的「代表条目」窗口是
   *   ROW_NUMBER() OVER (PARTITION BY title_key, CASE WHEN category='game' THEN 'game'
   *     ELSE CAST(julianday(COALESCE(published_at, first_seen_at)) / 2 AS INTEGER) END
   *     ORDER BY score DESC, id ASC)
   * PARTITION BY 里带表达式 → 索引完全用不上，只能全表扫 + 全量排序。生产实测这一条
   * 1604ms（计数）与 1354ms（取数），占一次裸请求的 79%。
   *
   * 用**虚拟生成列**而不是普通列：写路径不用维护（任何 INSERT/UPDATE 自动算），
   * 老库也不需要回填；索引里存的是算好的值，所以 PARTITION BY / GROUP BY 都能吃索引。
   * `game` 类不分时间桶（喜加一寿命长），映射成 -1 与日期桶（恒为正）区分开。
   */
  guarded(repairItemsDedupBucket),
  /**
   * v50：全局关键词屏蔽规则的命中结果持久化（表 `blocked_keyword_items`）。
   *
   * 为什么：关键词规则以前下推成 SQL `LOWER(title || ' ' || summary) NOT LIKE ?`，看着便宜，
   * 实际是 **每条规则 × 每一行** 一次字面扫描。生产 20555 行 + 30 条全局规则时，
   * 光是这一组谓词就要 1.5 秒，而且是**每个带屏蔽规则的读接口**（列表、归档、统计、RSS、日报、热点）
   * 各付一遍。
   *
   * 正则规则早就走了这条路（`blocked_items`，v34）：命中在写入时算好，读路径退化成一次
   * `id NOT IN (…)`。关键词照做，语义不变（仍然是「标题 + 摘要」匹配），只是把求值从读时搬到写时。
   *
   * **只收 `scope='all'` 的全局规则**：
   *  - `scope=<source_id>` 的规则只屏蔽特定来源，而这张表没有来源维度，进去就会变成全站屏蔽；
   *  - `user_block_rules` 是每个用户自己的规则，进共享表等于把个人偏好广播给所有访客。
   * 这两类继续留在 SQL 里，通常只有几条，不构成瓶颈。
   *
   * 新表而不是给 `blocked_items` 加列：两张表各自整表替换（正则一套、关键词一套），
   * 重建时互不影响；`CREATE TABLE IF NOT EXISTS` 天然幂等，回拨 user_version 重放只会空转。
   */
  guarded((conn) => {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS blocked_keyword_items (
        item_id    INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
        rule_id    TEXT NOT NULL,
        matched_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_blocked_keyword_items_rule ON blocked_keyword_items(rule_id);
    `);
  }),
  /* v51：失败源指数退避（E1）：记连续失败次数，调度按 interval × 2^n 拉长，上限 24 小时。
     原我方 v32；上游链已到 v50，追加到链尾，不做整条 renumber。
     线上库早已有这一列（v32 时已加），applySqlMigration 的 duplicate-column 重放会跳过已存在的列。 */
  `
  ALTER TABLE sources ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
  `,
];
/**
 * 迁移链的段数 = 最新 user_version。
 *
 * 导出给测试用：回拨 user_version 再重放的老库用例需要断言「跑完停在最新一版」，
 * 硬编码数字会在每次追加迁移时失效（而硬编码成「回拨值 + 1」又测不出整链真的跑完）。
 */
export const MIGRATION_VERSION = MIGRATIONS.length;

export function dbPath(): string {
  const p = config.databasePath;
  return p === ":memory:" ? p : resolve(process.cwd(), p);
}

export function getDb(): DatabaseSync {
  if (db) return db;
  const path = dbPath();
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  dbGeneration += 1;
  // busy_timeout 必须**先于**任何会抢写锁的 PRAGMA。journal_mode = WAL 切换本身要短暂拿写锁，
  // 双进程同时首启时后到者以前会直接撞 "database is locked"（审查实测 17 组 stagger 里 4 次失败，
  // 抛出栈指向本函数而不是迁移循环）——超时设晚了等于没设。
  // 调度器与手动 CLI 是两个进程共用一个 SQLite 文件，写锁竞争时多等一会儿，
  // 避免出现 "database is locked"（跑一次全量采集要几秒）。
  // 迁移期用长超时：双进程同时首启时，后到者要么在切 WAL 上、要么在迁移事务上撞锁，
  // 短超时会留下「迁移只跑了一半」的库。**但这个值不能一路带到常态**：
  // node:sqlite 是同步 API，busy 等待期间整个事件循环停摆（实测 3 秒等待里 50ms 定时器 0 次 tick、
  // CPU 0ms）—— 常态下一个 20 秒的等待就是「全网卡死 20 秒，/health 也不响应」。
  // 所以 migrate() 跑完会切到 DB_BUSY_TIMEOUT_MS（默认 2 秒），见 applySteadyBusyTimeout()。
  db.exec(`PRAGMA busy_timeout = ${BOOT_BUSY_TIMEOUT_MS};`);
  // WAL 是**持久属性**：第一个进程切过去之后其他进程读到的就是 WAL。
  // ⚠️ 切换失败时**不能**静默降级：回滚日志（delete）模式下，读事务会被写事务的 EXCLUSIVE 阶段挡住
  // （实测：持锁 4 秒 → 读请求等 4 秒、CPU 近 0），而 WAL 下同样的读请求 4ms 就返回。
  // 线上「随机卡几十秒」正是这个形态。所以这里失败要报 error 级别并带上后果，运维一眼能看到。
  try {
    const mode = db.exec("PRAGMA journal_mode = WAL;");
    void mode;
  } catch (err) {
    console.error(
      `[db] 无法切换到 WAL，将以回滚日志模式运行：${err instanceof Error ? err.message : String(err)}\n` +
        "[db] 后果：读请求会被写事务阻塞，而且 node:sqlite 是同步的，等待期间整个进程不响应任何请求。\n" +
        "[db] 排查：数据库文件所在目录是否可写、是否在网络/共享文件系统上（WAL 需要 -wal/-shm 与共享内存）。",
    );
  }
  db.exec("PRAGMA foreign_keys = ON;");
  reportStorageMode(db);
  /*
   * 限制 SQLite 内存占用，适配 ≤512MB 低配 VPS。
   *
   * 三个值都可以用环境变量覆盖（容器 512MB / NODE_OPTIONS=--max-old-space-size=192 的机器上
   * 如果发现 RSS 顶到上限，不用改代码就能退半步）：
   *
   *   cache_size = -65536  → 64MB 页缓存（负数 = KB）。原来 8MB 对 91MB 库 + 23 个索引明显偏小，
   *                          每个冷请求都要把同一批页重新读一遍。
   *   mmap_size  = 256MB   → 内存映射读，省一次内核态拷贝。不是常驻占用：算在进程 RSS 里但可回收，
   *                          文件大小远小于这个值时只映射实际大小。
   *   temp_store = MEMORY  → 临时表/排序放内存。列表请求会把 1.7 万行代表集写进 TEMP 表，
   *                          FILE 模式下这是实打实的磁盘写（page cache 冷时实测 2781ms vs 232ms）。
   *                          1.7 万行 × 8 字节 ≈ 137KB，放内存没有任何压力。
   *
   * 之所以留 env：temp_store=MEMORY 之后大的 GROUP BY / ORDER BY 也会走内存，
   * 512MB 容器上如果出现 RSS 尖峰，把 DB_TEMP_STORE 设回 FILE 即可，不必等新版本。
   */
  const cacheKb = Number(process.env.DB_CACHE_SIZE_KB ?? 65_536);
  const mmapBytes = Number(process.env.DB_MMAP_BYTES ?? 268_435_456);
  const tempStore = (process.env.DB_TEMP_STORE ?? "MEMORY").toUpperCase() === "FILE" ? "FILE" : "MEMORY";
  db.exec(`PRAGMA cache_size = -${Math.max(1, Math.floor(cacheKb))};`);
  db.exec(`PRAGMA mmap_size = ${Math.max(0, Math.floor(mmapBytes))};`);
  db.exec(`PRAGMA temp_store = ${tempStore};`);
  db.function("is_zh", { deterministic: true }, (v) => {
    const t = typeof v === "string" ? v : "";
    let zh = 0;
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (c >= 0x4e00 && c <= 0x9fff) zh += 1;
    }
    return zh >= 2 && zh / Math.max(t.length, 1) >= 0.12 ? 1 : 0;
  });
  return db;
}

/**
 * 启动/迁移期的 busy_timeout（毫秒）。
 *
 * 只覆盖「进程刚起来、可能两个进程同时在迁移」的那一小段：后到者要么在
 * `PRAGMA journal_mode = WAL` 上、要么在迁移事务上撞锁，短超时会留下「迁移只跑了一半」的库
 * （历史审查实测 17 组 stagger 里 4 次失败）。
 */
export const BOOT_BUSY_TIMEOUT_MS = 20_000;

/**
 * 常态 busy_timeout（毫秒），环境变量 `DB_BUSY_TIMEOUT_MS` 可覆盖。
 *
 * 为什么不能把 20 秒带到常态：node:sqlite 是**同步** API，busy 等待是进程内的 usleep——
 * 等待期间整个事件循环停摆，`/health` 也拿不到 CPU（实测：另起进程持写锁 3 秒/6 秒，
 * 本进程 50ms 的 setInterval 在等待期间 tick 数分别是 0/61 与 0/122，CPU 0ms）。
 * 也就是说「一次锁等待」= 「整个站停摆这么久」。
 * 把常态压到 2 秒，是让冲突以 `database is locked` **快速失败**（调用方可以重试），
 * 而不是把整台机器的所有请求一起挂住。
 *
 * 2 秒的依据：写事务本身是毫秒级的（单源采集一批、一次分类批 500 行）；
 * 需要等 2 秒以上说明确实撞上了别的进程的长事务，此时「失败并重试」比「卡住所有人」正确。
 * 采集 / CLI 这类批处理进程如果确实需要更长的等待，把 DB_BUSY_TIMEOUT_MS 调大即可。
 */
function steadyBusyTimeoutMs(): number {
  const env = (process.env.DB_BUSY_TIMEOUT_MS ?? "").trim();
  const raw = env === "" ? 2000 : Number(env);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 2000;
}

/**
 * 迁移跑完后刷新一次查询规划器的统计信息。
 *
 * 为什么需要：真实库上 `EXPLAIN QUERY PLAN` 对本该走 `idx_items_active_group_time` 的候选池查询
 * 给出的是 `idx_items_kind`（单列索引，`kind='deal'` 有 3284 行 → 单池 30ms 量级）。`sqlite_stat1`
 * 缺失或陈旧时，规划器只能按索引声明猜成本，新加的复合索引很容易输给老的单列索引。
 *
 * 只在**版本号真的前进了**（升级那一次）跑：19.5k 行实测 `ANALYZE` 30ms 左右，
 * 每次启动都跑是浪费，而升级的那一刻正好覆盖「刚加完索引」这个时点。
 *
 * 空库跳过：对空表 `ANALYZE` 会写下 `stat = '0 0'`，之后表里灌进数据、统计却还写着 0 行，
 * 规划器会以为表是空的，反而更爱走全表扫（`tests/index-readpath.test.ts` 的一条计划断言
 * 就是被这个坑打红的）。升级一个空库本来也没什么可统计的。
 *
 * 统计出错不该拦住启动（只读库、权限异常等），所以吞掉异常留一条 warn。
 */
function refreshPlannerStats(conn: DatabaseSync, versionBefore: number): void {
  if (versionBefore >= MIGRATIONS.length) return;
  try {
    const rows = (conn.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number } | undefined)?.n ?? 0;
    if (rows === 0) return;
    conn.exec("ANALYZE");
  } catch (err) {
    console.warn(`[db] 刷新查询规划器统计失败（不影响正确性）：${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 把连接切到常态 busy_timeout（migrate() 结尾调用一次）。
 *
 * 单独导出是给测试用的：它要能被直接调用并断言 `PRAGMA busy_timeout` 真的变了。
 */
export function applySteadyBusyTimeout(conn: DatabaseSync = getDb()): number {
  const value = steadyBusyTimeoutMs();
  conn.exec(`PRAGMA busy_timeout = ${value};`);
  return value;
}

/** 排障用：当前连接的 journal_mode / busy_timeout（测试与启动日志共用）。 */
export function storageMode(conn: DatabaseSync = getDb()): { journalMode: string; busyTimeoutMs: number } {
  const mode = conn.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
  const timeout = conn.prepare("PRAGMA busy_timeout").get() as { timeout?: number } | undefined;
  return { journalMode: String(mode?.journal_mode ?? "?").toLowerCase(), busyTimeoutMs: Number(timeout?.timeout ?? 0) };
}

/**
 * 启动时打一行存储模式，并在**非 WAL** 时报 error。
 *
 * 为什么值得一直打：线上「随机卡几十秒、CPU 0、/health 不响应」的所有已知解释里，
 * 只有「回滚日志模式下读写互相阻塞 + 同步绑定把等待变成整进程停摆」能同时对上，
 * 而这一行是判断它在不在那个模式里的唯一证据（`journal_mode` 是持久属性，看一次就够）。
 */
function reportStorageMode(conn: DatabaseSync): void {
  const { journalMode, busyTimeoutMs } = storageMode(conn);
  if (journalMode === "wal") {
    console.log(`[db] journal_mode=wal busy_timeout=${busyTimeoutMs}ms（迁移期；跑完迁移会切到 ${steadyBusyTimeoutMs()}ms）`);
    return;
  }
  console.error(
    `[db] journal_mode=${journalMode}（不是 wal！）busy_timeout=${busyTimeoutMs}ms\n` +
      "[db] 在这个模式下，读事务会被写事务的 EXCLUSIVE 阶段挡住；node:sqlite 又是同步的，" +
      "所以一次写锁等待会把**整个进程**挂住，/health 也不响应。\n" +
      "[db] 请检查数据库目录是否支持 WAL（需要可写的 -wal/-shm 与共享内存；NFS/CIFS 上通常不行）。",
  );
}


/**
 * 关键列的结构自检清单：migrate() 结束时逐项断言，缺任何一列都说明有迁移没真正跑完。
 *
 * 清单必须覆盖**每一条迁移新增的关键列**，不只是被 v44/v45 修复的那几列（审查 R3-P3-2）：
 * 自检漏掉的列，一旦出现「版本号到了、列没到」的半完成状态，就没有任何机制发现它 ——
 * 这正是 P0-新-1 的形态，只是换了几列而已。
 * 反过来，列在清单里而修复体能补（items/users 的那几项由 structureRepairMigration 处理），
 * 才叫「自愈」；清单之外的历史迁移（v1..v39）的列不在 self-heal 范围内，只做断言用。
 */
const REQUIRED_COLUMNS: { table: string; column: string }[] = [
  { table: "users", column: "password_hash" },
  { table: "users", column: "password_updated_at" },
  // v40：u 侧点赞（user_item_states 由 v28 建表，liked 是 v40 补的）
  { table: "user_item_states", column: "liked" },
  // v42/v43：自建站个人状态与行为时间戳
  { table: "items", column: "liked" },
  { table: "items", column: "liked_at" },
  { table: "items", column: "starred_at" },
  { table: "items", column: "ignored_at" },
  // v43：关闭来源（'user' / 'ai'，老库历史行为 NULL）。保留策略只对能证明是 AI 关的条目硬删，
  // 少了它「历史人工关闭项」就会被当成 AI 判噪整批删掉（审查必改第 1 条）。
  { table: "items", column: "ignored_by" },
  { table: "items", column: "deleted_at" },
];

function tableColumns(conn: DatabaseSync, table: string): string[] {
  return (conn.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((column) => column.name);
}

function tableExists(conn: DatabaseSync, table: string): boolean {
  return Boolean(conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

/** 结构自检：返回缺失的「表.列」清单，空数组表示结构完整。 */
function missingRequiredColumns(conn: DatabaseSync): string[] {
  return REQUIRED_COLUMNS.filter(({ table, column }) => !tableColumns(conn, table).includes(column)).map(
    ({ table, column }) => `${table}.${column}`,
  );
}

/**
 * 重建 users 表（v41 的实现，v44 复用）。
 *
 * `linuxdo_id INTEGER NOT NULL UNIQUE` 挡住了本地账号（没有 OAuth id），SQLite 又不能用
 * ALTER 去掉 NOT NULL / 追加 UNIQUE，所以走「新建表 → 复制 → drop → rename」。
 * 必须处理外键：sessions / user_item_states / invite_redemptions / user_push_* 都
 * REFERENCES users(id)，DROP 父表在 foreign_keys=ON 时会失败或把子表连带删掉。
 * 因此先关 foreign_keys（PRAGMA 在事务里无效，只能在事务外关），复制时**保留 id**
 * （外键只认 id，重新分配等于把所有关联打断），rename 后 foreign_key_check 确认无悬空引用。
 *
 * 幂等：结构已经完整（13 列 + CHECK (id > 0)）时只补两条部分唯一索引、不重建表
 * （测试会回拨 user_version 重跑迁移，v44 也会对正常库执行一次）。判据是
 * needsUsersRebuild()：只缺 CHECK 的老库（362d12c 的 v41 产物）也必须重建一次，
 * 否则约束永远不落地（审查 P1-新-1）。
 */
function rebuildUsersTable(conn: DatabaseSync): void {
  // v41 的形态：自己关外键、自己开/提交事务（调用方在事务外）。
  conn.exec("PRAGMA foreign_keys = OFF");
  try {
    conn.exec("BEGIN IMMEDIATE");
    try {
      rebuildUsersTableInTransaction(conn);
      conn.exec("COMMIT");
    } catch (err) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        /* 事务可能已经提交或不处于事务中 */
      }
      throw err;
    }
  } finally {
    conn.exec("PRAGMA foreign_keys = ON");
  }
}

/**
 * 重建 users 的**表操作**部分：调用方负责「关掉 foreign_keys」与「开/提交事务」。
 *
 * 拆出来是为了 v44/v45（审查必改第 3 条）：结构修复必须与 `PRAGMA user_version` 推进在**同一个事务**里，
 * 否则注入一次建索引失败就会留下「users 已重建、列已补一半、版本号却停在 43/44」的半迁移 ——
 * 下次启动循环一次都不进，半成品被永久固化。而 v41 的形态（自己 BEGIN/COMMIT）没法被外层事务包住。
 */
function rebuildUsersTableInTransaction(conn: DatabaseSync): void {
  if (!needsUsersRebuild(conn)) {
    // 守卫分支也要补齐两条部分唯一索引：迁移可能只跑到一半（老库刚加完列），
    // 索引不在这里补，就只能等下一次重建表。
    conn.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_local_username ON users(LOWER(username)) WHERE linuxdo_id IS NULL");
    conn.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_password_username ON users(LOWER(username)) WHERE password_hash IS NOT NULL");
    return;
  }
  // 复制列清单取决于老表有哪些密码列：只缺 CHECK 的 13 列老库两列都有，v41 之前的 11 列老库两列都没有，
  // 还可能出现「半补」形态（只有 password_hash）。有就原样搬过去（否则重建一次等于静默重置所有人的密码），
  // 没有的列用 NULL 顶上 —— 两列分别判断，不能共用一个布尔（否则 SELECT 会引用不存在的列直接报错）。
  const oldUserColumns = tableColumns(conn, "users");
  const passwordSelect = `${oldUserColumns.includes("password_hash") ? "password_hash" : "NULL"}, ${
    oldUserColumns.includes("password_updated_at") ? "password_updated_at" : "NULL"
  }`;
  conn.exec(`
      CREATE TABLE users_v41 (
        -- CHECK (id > 0) 与 v28 的建表 DDL 必须一致（personalize.ts 的哨兵 0 靠它保证不可达）；
        -- 老库只有经过这次重建才会带上它，见 v28 注释与审查 P2-d。
        id                  INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
        linuxdo_id          INTEGER UNIQUE,
        username            TEXT NOT NULL,
        name                TEXT,
        avatar_url          TEXT,
        trust_level         INTEGER NOT NULL DEFAULT 0,
        disabled            INTEGER NOT NULL DEFAULT 0,
        rss_token           TEXT NOT NULL UNIQUE,
        invited_by_id       INTEGER,
        created_at          TEXT NOT NULL,
        last_login_at       TEXT NOT NULL,
        password_hash       TEXT,
        password_updated_at TEXT
      );
      INSERT INTO users_v41 (id, linuxdo_id, username, name, avatar_url, trust_level, disabled, rss_token, invited_by_id, created_at, last_login_at, password_hash, password_updated_at)
        SELECT id, linuxdo_id, username, name, avatar_url, trust_level, disabled, rss_token, invited_by_id, created_at, last_login_at,
               ${passwordSelect}
          FROM users;
      DROP TABLE users;
      ALTER TABLE users_v41 RENAME TO users;
      -- 本地账号（没有 OAuth id）之间用户名唯一
      CREATE UNIQUE INDEX idx_users_local_username ON users(LOWER(username)) WHERE linuxdo_id IS NULL;
      -- 能密码登录的账号之间用户名唯一：OAuth 账号后补密码后也进这个集合，
      -- 与「先设密码者占用该用户名」的语义一致（同名时后设者 409，见 auth.ts）
      CREATE UNIQUE INDEX idx_users_password_username ON users(LOWER(username)) WHERE password_hash IS NOT NULL;
    `);
  const dangling = conn.prepare("PRAGMA foreign_key_check").all();
  if (dangling.length) throw new Error(`users 重建后出现 ${dangling.length} 条悬空外键引用`);
}

/** v41 的迁移体（重建 users，自管事务）。 */
function userTableRebuildMigration(conn: DatabaseSync): void {
  rebuildUsersTable(conn);
}

/* ------------------------------------------------------------------ *
 * items 的补列逻辑：v42 / v43 / v44 共用
 * ------------------------------------------------------------------ */

/** items.deleted_at —— 软删标记（v46；v44/v45 的结构修复也走这里，保证清单里的列一定能补上）。 */
function repairItemsSoftDeleteColumn(conn: DatabaseSync): void {
  if (!tableColumns(conn, "items").includes("deleted_at")) {
    conn.exec("ALTER TABLE items ADD COLUMN deleted_at TEXT");
  }
  conn.exec("CREATE INDEX IF NOT EXISTS idx_items_deleted ON items(deleted_at) WHERE deleted_at IS NOT NULL");
}

/**
 * items 的列表读路径索引（v48）。
 *
 * 全部是**部分索引**（`WHERE deleted_at IS NULL`）：软删行不进列表索引，
 * 索引条目数 = 可见条目数，所以在 2 万行与 20 万行两种规模下，读到的东西同样多。
 * 列顺序都按「等值列在前、排序列在后」，这样同一条语句既能走索引定位也能顺着索引排序，
 * 不需要 `USE TEMP B-TREE FOR ORDER BY`。
 *
 * 幂等：只做 `CREATE INDEX IF NOT EXISTS`，重放（测试会回拨 user_version）只会空转。
 * 单独建函数而不是写进迁移字符串，是为了让 v48 的迁移体和「结构自检」共用同一份 DDL。
 */
export function repairItemsReadPathIndexes(conn: DatabaseSync): void {
  // 列表主路径：sort=newest / oldest、集群候选池、日报选条
  conn.exec(
    "CREATE INDEX IF NOT EXISTS idx_items_active_time ON items(status, COALESCE(published_at, first_seen_at) DESC) WHERE deleted_at IS NULL",
  );
  // sort=score：所有频道默认都按分数取前 N
  conn.exec("CREATE INDEX IF NOT EXISTS idx_items_active_score ON items(status, score DESC) WHERE deleted_at IS NULL");
  // /api/stats 的 GROUP BY category：索引内分组 + 计数，不回表
  conn.exec("CREATE INDEX IF NOT EXISTS idx_items_active_category ON items(status, category) WHERE deleted_at IS NULL");
  // 跨源聚类候选池：WHERE kind=? AND category=? ORDER BY 时间 DESC LIMIT 150
  conn.exec(
    "CREATE INDEX IF NOT EXISTS idx_items_active_group_time ON items(status, kind, category, COALESCE(published_at, first_seen_at) DESC) WHERE deleted_at IS NULL",
  );
  // 「活着的行按 id 倒序取前 N」：管理端分批重整 / retention 预览，也是生产给的 EXPLAIN 那条形态
  conn.exec("CREATE INDEX IF NOT EXISTS idx_items_live_id ON items(id) WHERE deleted_at IS NULL");
}

/** items.liked —— 自建站点赞信号（v42；v44 补列时也走这里）。 */
function repairItemsLikedColumn(conn: DatabaseSync): void {
  if (!tableColumns(conn, "items").includes("liked")) {
    conn.exec("ALTER TABLE items ADD COLUMN liked INTEGER NOT NULL DEFAULT 0");
  }
}

/** items.dedup_bucket 的表达式（虚拟生成列的定义；SQL 里能直接引用的地方就用这一列）。 */
export const DEDUP_BUCKET_EXPR =
  "CASE WHEN category = 'game' THEN -1 ELSE CAST(julianday(COALESCE(published_at, first_seen_at)) / 2 AS INTEGER) END";

/**
 * v49：把聚类时间桶物化成一列，并给「(status, title_key, 桶, 分数, id)」建索引。
 *
 * 幂等：生成列**不会**出现在 `PRAGMA table_info` 里（它是 hidden 列），所以用 `table_xinfo` 判断；
 * 索引照旧 `CREATE INDEX IF NOT EXISTS`。重放（测试回拨 user_version）只会空转。
 */
function repairItemsDedupBucket(conn: DatabaseSync): void {
  const exists = (conn.prepare("PRAGMA table_xinfo(items)").all() as { name: string }[]).some(
    (r) => r.name === "dedup_bucket",
  );
  if (!exists) {
    conn.exec(
      `ALTER TABLE items ADD COLUMN dedup_bucket INTEGER GENERATED ALWAYS AS (${DEDUP_BUCKET_EXPR}) VIRTUAL`,
    );
  }
  // 分区列 + 组内排序都在索引里：窗口可以顺着索引流式跑完，不需要 USE TEMP B-TREE FOR ORDER BY
  conn.exec(
    "CREATE INDEX IF NOT EXISTS idx_items_title_bucket ON items(status, title_key, dedup_bucket, score DESC, id) WHERE deleted_at IS NULL",
  );
}


/**
 * user_item_states.liked —— 公开站点赞信号（v40；v44 补列时也走这里）。
 *
 * 与 items.liked 同属 REQUIRED_COLUMNS，所以修复体必须也在 v44/v45 里跑一遍：
 * 只把列写进自检清单、不写修复体，等于把「能自愈」变成「必然 crash loop」——
 * uv 已经越过 v40 的库拿不到 v40 的重跑机会（审查 R3-P3-2）。
 */
function repairUserItemStatesLikedColumn(conn: DatabaseSync): void {
  const columns = tableColumns(conn, "user_item_states");
  if (columns.length && !columns.includes("liked")) {
    conn.exec("ALTER TABLE user_item_states ADD COLUMN liked INTEGER NOT NULL DEFAULT 0");
  }
  conn.exec("CREATE INDEX IF NOT EXISTS idx_uis_user_liked ON user_item_states(user_id, liked)");
}

/**
 * items 的行为时间戳 liked_at / starred_at / ignored_at，以及「关闭是谁做的」溯源列
 * ignored_by（v43；v44/v45 补列时也走这里）。
 * 列名字互不相同、判定互不依赖，所以快照取一次就够；后续若要加「依赖前一次 add 结果」
 * 的逻辑，必须重新查表。缺哪列补哪列，已存在的列原样不动（重放安全）。
 *
 * ignored_by 为什么必须有（审查必改第 1 条）：保留策略要区分「用户亲手关闭」（软删，可恢复）
 * 与「AI 判噪」（硬删）。此前用 `ignored_at IS NULL` 推断后者，而 v43 加列时**不回填历史行** ——
 * 老库里所有「不想看」都是 ignored_at 为空，升级后第一次清理会把它们整批物理删除。
 * 现在把来源显式落库：'user' / 'ai'；老库的历史行保持 NULL（来源不明）。
 * 判据一律「只有能证明是 AI 关的才硬删」，NULL 按人工处理 —— 见 retention.ts 的两条 ignored 计划。
 *
 * 列而不是从 ai_keep 推：ai_keep 只说明 AI 对内容的判断，不能说明这条是谁关的
 * （用户可以在 AI 说 keep=1 的条目上点「不想看」，AI 也可以把用户关掉的条目复判成 keep=0）。
 *
 * 顺带删掉旧分支遗留的 idx_items_liked（没有任何查询按 liked 过滤）。
 */
function repairItemsBehaviorColumns(conn: DatabaseSync): void {
  const columns = tableColumns(conn, "items");
  for (const name of ["liked_at", "starred_at", "ignored_at", "ignored_by"]) {
    if (!columns.includes(name)) conn.exec(`ALTER TABLE items ADD COLUMN ${name} TEXT`);
  }
  conn.exec("DROP INDEX IF EXISTS idx_items_liked");
}

/** users 的 DDL 里是否有 CHECK (id > 0)（personalize.ts 的哨兵 0 靠它保证不可达）。 */
function usersHasIdCheck(conn: DatabaseSync): boolean {
  const row = conn
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'")
    .get() as { sql?: string | null } | undefined;
  return /CHECK\s*\(\s*(\w+\.)?\"?id\"?\s*>\s*0\s*\)/i.test(row?.sql ?? "");
}

/**
 * users 是否需要重建：缺任一必需列，或**DDL 里没有 CHECK (id > 0)**。
 *
 * 后半条是审查 P1-新-1 的核心：362d12c 的 v41 已经把 users 重建成 13 列（含 password_hash）
 * 却没有 CHECK，只看「缺不缺列」的话这种库永远判「不用修」，CHECK 就永远不落地，
 * personalize.ts 的哨兵 userId=0 也就没有物理保证。本仓库 data/radar.db 实测就是这个形态。
 * 判据用 sqlite_master.sql 的正则，因为 PRAGMA table_info 看不到表级约束。
 */
function needsUsersRebuild(conn: DatabaseSync): boolean {
  const usersColumns = tableColumns(conn, "users");
  if (!usersColumns.includes("password_hash")) return true;
  if (!usersColumns.includes("password_updated_at")) return true;
  return !usersHasIdCheck(conn);
}

/** v44 的迁移体：结构完好时什么都不做，否则按缺失清单逐项补齐。 */
function structureRepairMigration(conn: DatabaseSync): void {
  // 表都没建全（例如 v28 没跑完的半成品库）时什么都不做，把判断留给 migrate() 末尾的结构自检，
  // 让它报出干净的「缺哪张表/哪一列」，而不是在这里撞 "no such table: users"。
  if (!tableExists(conn, "users") || !tableExists(conn, "items")) return;
  // users：缺列**或**缺 CHECK 都要重建（判据见 needsUsersRebuild）。
  // rebuild 幂等：结构已完整时只补两条部分唯一索引，重复执行安全。
  // 走 InTransaction 版本 —— 外层（atomicStructureRepair）已经开好事务并关掉外键，
  // 这里再 BEGIN 一次会直接抛 "cannot start a transaction within a transaction"。
  if (needsUsersRebuild(conn)) rebuildUsersTableInTransaction(conn);
  // user_item_states：liked 同样是 REQUIRED_COLUMNS 的一项，uv 越过 v40 的库只能从这里补。
  repairUserItemStatesLikedColumn(conn);
  // items：REQUIRED_COLUMNS 里的 5 项，缺哪个补哪个（各迁移体自带 PRAGMA 守卫，重放安全）。
  repairItemsLikedColumn(conn);
  repairItemsBehaviorColumns(conn);
  repairItemsSoftDeleteColumn(conn);
  // v48 的读路径索引也在这里补一次：索引缺失不会让查询报错，只会悄悄退化成全表扫，
  // 「版本号到了、索引没到」这种半成品必须能自愈，否则用户只会觉得「升级后一直很慢」。
  repairItemsReadPathIndexes(conn);
}

/**
 * v44 / v45 的迁移体：**结构修复与 user_version 推进在同一个事务里**（审查必改第 3 条）。
 *
 * 修的是什么：以前 v44/v45 是普通自管迁移 —— 结构修复在 autocommit 下逐条执行，版本号在它返回后才推进。
 * 中途任何一步失败（例如建索引时名字被一张同名的表占住），users 重建与已补的列都已提交，
 * 版本号却停在 43/44，下次启动循环一次都不进，半成品就永久固化了。
 * 现在整段（外键关闭 → BEGIN IMMEDIATE → 结构修复 → 版本号 → COMMIT）要么全成要么全退。
 *
 * 为什么自带事务而不是让 migrate() 包：`PRAGMA foreign_keys = OFF` 在事务里是空操作，
 * users 重建必须在事务外关外键。
 */
function atomicStructureRepair(conn: DatabaseSync, version: number): void {
  conn.exec("PRAGMA foreign_keys = OFF");
  try {
    conn.exec("BEGIN IMMEDIATE");
    try {
      structureRepairMigration(conn);
      conn.exec(`PRAGMA user_version = ${version}`);
      conn.exec("COMMIT");
    } catch (err) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        /* 事务可能已因错误自动回滚 */
      }
      throw err;
    }
  } finally {
    conn.exec("PRAGMA foreign_keys = ON");
  }
}

/**
 * 执行一段迁移体（普通迁移已在事务里；守卫型迁移的吞错粒度见下）。
 *
 * 容错只留给**纯守卫型**迁移（v40/v42/v43）：它们的迁移体是
 * 「ALTER …（先查过 PRAGMA table_info）」+「CREATE INDEX IF NOT EXISTS / DROP INDEX IF EXISTS」，
 * 撞到 duplicate column 时剩下的语句全是幂等 DDL，跳过它们不会留下半成品。
 *
 * 注意这个 catch 现在是**兜底**，不是并发的主要防线：每段迁移都包在 BEGIN IMMEDIATE 里，
 * 写锁 + 事务内重读 PRAGMA 之后，两个进程同时首启读到旧快照、后到者撞 duplicate column
 * 的窗口已经不存在（审查实测 17 组双进程 stagger 都没触发）。保留它是为了兜住
 * 「守卫与实际结构不一致」这类意外，**不要**据此放宽别的迁移的容错——
 * 历史上正是「吞掉 duplicate column 继续推进版本号」把半成品迁移永久固化（审查 P0-1）。
 *
 * 含数据写入的迁移（v1..v39 这类字符串脚本）**绝不吞错**：整段回滚并抛出。
 */
function applyMigration(conn: DatabaseSync, migration: Migration | GuardedMigration): void {
  if (typeof migration === "string") {
    conn.exec(migration);
    return;
  }
  if (typeof migration === "function") {
    migration(conn);
    return;
  }
  try {
    migration.run(conn);
  } catch (err) {
    if (!/duplicate column name/i.test(err instanceof Error ? err.message : String(err))) throw err;
  }
}

/**
 * 执行一段字符串迁移（v1..v39），调用方负责事务与 user_version 推进。
 *
 * 快路径：整段 `conn.exec(sql)`。SQLite 执行多语句脚本时中途任何一条失败都会整段回滚。
 *
 * 修复路径（前提与限制，别当成通用回放器）：
 * - **触发条件**：整段撞 duplicate column。说明这个库是**旧版本留下的半完成状态**
 *   （历史实现 autocommit 逐条执行：第一条 ALTER 已落库、后面全部跳过、版本号却照样推进），
 *   或者测试把 user_version 回拨后重放。
 * - **边界**：这里会先 ROLLBACK 掉**调用方刚开的事务**再自己 BEGIN IMMEDIATE / COMMIT，
 *   即「修复路径自己接管事务」。因此调用方必须整段包事务、且之后不能再往里写东西——
 *   migrate() 就是这么用的（它只看这段是否顺利返回，成功后再推进 user_version）。
 * - **跳过判据只认语句开头的 ALTER ... ADD COLUMN**：
 *   正则 `/^ALTER\s+TABLE\s+...` 要求 ALTER 是语句的第一个 token。当前 39 个迁移里的
 *   ADD COLUMN 全都写在语句开头（块注释后置的 SQL 只有 2 处 INSERT），所以正确；
 *   但若将来写成 `/* 注释 *\/ ALTER TABLE ... ADD COLUMN` 或带 schema 前缀（`main.items`），
 *   这里就跳过不了 → 重放时撞 duplicate column → 整段回滚抛错（不会静默错，但会起不来）。
 * - **只跳过 ADD COLUMN**：数据写入型语句真撞错依旧整段回滚并抛出，绝不把半成品当已完成。
 *
 * 导出说明：生产代码只在本文件内调用它；导出是为了让 tests/migration-safety.test.ts 能直接
 * 构造「ADD COLUMN + 触发器」的半完成状态钉住重放路径（审查 P1-新-4 —— 修复路径此前零覆盖，
 * 变异体关掉触发器切分时整套迁移测试仍全绿）。
 */
export function applySqlMigration(conn: DatabaseSync, sql: string): void {
  try {
    conn.exec(sql);
    return;
  } catch (err) {
    if (!isDuplicateColumnError(err)) throw err;
  }
  // 回滚这次失败的整段（连同调用方刚开的事务），再按语句重放：已应用过的 ADD COLUMN 跳过，
  // 剩下没做的一律补上。SQLite 对少数错误会自行回滚事务，所以 ROLLBACK 失败不是问题。
  try {
    conn.exec("ROLLBACK");
  } catch {
    /* 事务可能已被 SQLite 自动回滚 */
  }
  conn.exec("BEGIN IMMEDIATE");
  for (const statement of splitSqlStatements(sql)) {
    const addColumn = /^ALTER\s+TABLE\s+("?)(\w+)\1\s+ADD\s+COLUMN\s+("?)(\w+)\3/i.exec(statement);
    if (addColumn) {
      const [, , table, , column] = addColumn;
      if (tableColumns(conn, table!).includes(column!)) continue; // 这一条历史上已经执行过
    }
    conn.exec(statement);
  }
}

function isDuplicateColumnError(err: unknown): boolean {
  return /duplicate column name/i.test(err instanceof Error ? err.message : String(err));
}

/**
 * 把多语句脚本切成单条语句（只给修复路径用，见 applySqlMigration）。
 *
 * 只支持 SQLite 迁移脚本的**常见子集**，不是完整的 SQLite 词法器：
 * - 支持：字符串/标识符引号里的分号（'…' / "…" / `…` / [bracket]）、行注释（-- …）、
 *   以及 CREATE TRIGGER … BEGIN … END 触发器体里的分号（靠「语句以 CREATE TRIGGER 开头
 *   且当前缓冲区不以 END 结尾」判断，遇到 END 后的那个分号才切）。
 * - **不支持**（当前 39 个字符串迁移里均未出现，属于已知边界）：
 *   1. 块注释（slash-star … star-slash）内含分号：这类脚本会被切成 3 段而不是 2 段；
 *   2. 触发器体内带 CASE … END：END 会被误判成触发器结束，`BEGIN … CASE WHEN 1 THEN 2 END;` 提前切断；
 *   3. 触发器体内任何以 END 结尾的中间语句都会被同样误判（不只 CASE）。
 *   真要写这类迁移，请改写成不含分号块注释、触发器内不用 CASE 的形式，或先升级这个函数
 *   （例如数 BEGIN/END 深度）。
 *
 * 导出说明：与 applySqlMigration 同因 —— 生产代码只在本文件内调用，导出给 migration 测试
 * 直接断言切分结果（审查 P1-新-4：CREATE TRIGGER 分支此前零覆盖）。
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i]!;
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === "\`" || char === "[") {
      quote = char === "[" ? "]" : char;
      current += char;
      continue;
    }
    if (char === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      current += "\n";
      continue;
    }
    if (char === ";") {
      // CREATE TRIGGER … BEGIN … END; 里的分号不是语句边界
      if (/^\s*CREATE\s+(TEMP\s+)?TRIGGER\b/i.test(current) && !/\bEND\s*$/i.test(current)) {
        current += char;
        continue;
      }
      statements.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) statements.push(current);
  return statements.map((statement) => statement.trim()).filter((statement) => statement.length > 0);
}

/** 迁移体是否是「纯字符串 SQL 脚本」（v1..v39）。 */
function isSqlMigration(migration: MigrationEntry): migration is string {
  return typeof migration === "string";
}

/**
 * 跑一遍迁移链，返回版本号。
 *
 * 前置条件：**不能在事务里调用**（函数里第一句就断言 txDepth === 0）。原因是自管迁移要
 * 自己 BEGIN/COMMIT、字符串迁移的重放路径会 ROLLBACK 调用方的事务（见 applySqlMigration），
 * 那都会让 txDepth 与实际事务层数脱节。以前这个约束是隐性的，嵌进事务的调用方只会收到
 * 一句裸的 "cannot start a transaction within a transaction"（审查 S1）。
 *
 * 事务边界（审查报告 P0-1 的修法）：
 * - 字符串迁移（v1..v39）与函数迁移（v40、v42、v43）：整段 BEGIN IMMEDIATE，
 *   并在**同一条事务里**推进 user_version —— 要么整段成功、版本号一起前进，
 *   要么整段回滚、下次重跑，「半完成」物理上不存在。
 *   字符串迁移撞 duplicate column 时会先回滚、再按语句重放并跳过已应用的 ADD COLUMN：
 *   那是旧实现留下的半成品（已提交的语句回滚不掉），重放负责把它补完。
 * - 自管迁移（v41/v44 users 重建）：它自己 BEGIN / COMMIT（必须在事务外关 foreign_keys），
 *   外层不套事务；version 在它提交成功后推进。
 *
 * 删除的历史行为：以前 catch 到 /duplicate column name/ 就 continue、跳过本迁移剩余语句，
 * 然后照样推进 user_version —— 半完成迁移因此被永久固化成「已完成」（审查报告 P0-1）。
 */
export function migrate(): number {
  // 显式断言而不是让 SQLite 在深处的 BEGIN 里报一句看不懂的错（审查 S1）。
  // 自管迁移（v41/v44）必须自己 BEGIN/COMMIT，字符串迁移的修复路径还会 ROLLBACK 调用方事务，
  // 嵌进事务调用会让 txDepth 与实际层数脱节。
  if (txDepth > 0) {
    throw new Error(
      "migrate() 不能在已有事务中调用：迁移链里含自管事务迁移（users 重建）与失败重放（会 ROLLBACK 调用方事务），" +
        "请在事务之外调用 migrate()。",
    );
  }
  const conn = getDb();
  const row = conn.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  const current = Number(row?.user_version ?? 0);
  for (let v = current; v < MIGRATIONS.length; v += 1) {
    const migration = MIGRATIONS[v]!;
    if (isSelfManaged(migration)) {
      // 自管迁移：自己 BEGIN / COMMIT，外层绝不能套事务（见 SelfManagedMigration 的说明）。
      // managesVersion 的迁移（v44/v45 结构修复）在**自己的事务里**推进版本号：结构没修完就不能留下
      // 「版本号已前进」的半迁移，所以这里不再补那一句（审查必改第 3 条）。
      migration.run(conn, v + 1);
      if (!migration.managesVersion) conn.exec(`PRAGMA user_version = ${v + 1}`);
      continue;
    }
    // 字符串迁移与函数迁移都整段包进一个事务，user_version 在同一事务里推进：
    // 要么整段成功、版本号一起前进，要么整段回滚、下次重跑，「半完成」物理上不存在。
    conn.exec("BEGIN IMMEDIATE");
    try {
      if (isSqlMigration(migration)) applySqlMigration(conn, migration);
      else applyMigration(conn, migration);
      conn.exec(`PRAGMA user_version = ${v + 1}`);
      conn.exec("COMMIT");
    } catch (err) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        /* 事务可能已因错误自动回滚 */
      }
      throw err;
    }
  }

  // 结构自检：版本号推进 ≠ 结构就位。P0-2 的「伪 v42/v43 库」就是这样：user_version 是 42/43，
  // users 却是没有 password_hash 的旧表。缺列必须抛错，绝不静默返回一个看起来正常的版本号。
  //
  // 自愈（审查 P0-新-1）走的是**前向迁移**，不是这个自检分支：
  // - uv < 44 的库：循环里 v44 的修复体按结构补齐 REQUIRED_COLUMNS 全部 6 项；
  // - 已经被上一版修复体卡在 uv = 44 的存量库（循环一次都不进）：v45 接管，同一份修复体再补一次。
  // 两者都幂等，所以「uv 到了、结构没到」的库第一次启动就自愈，不再需要手工回退 user_version。
  // 自检留在最后做兜底：真修不了（例如表都建不全）必须抛错，绝不返回一个看起来正常的版本号。
  const missing = missingRequiredColumns(conn);
  if (missing.length > 0) {
    // 文案必须真能执行（审查第二轮 P0-新-1：旧文案「备份后重试」什么都不会改变）。
    // 注意「重启一次」只在版本号还落后时有效 —— 版本号已经是最新却仍缺列，说明结构被外部改坏，
    // 唯一出口是把版本号回退到修复迁移之前整段重放，所以两条指引都写清楚。
    const replayFrom = 41;
    throw new Error(
      `迁移完成但结构不完整：缺少 ${missing.join("、")}（当前 PRAGMA user_version = ${MIGRATIONS.length}）。` +
        "这通常意味着某段迁移只执行了一半。排查步骤：" +
        "① 先备份数据库文件。" +
        "② 重启一次进程：版本号落后于最新时，启动会自动重放 v44/v45 的结构修复（幂等，能补的列会补上）。" +
        `③ 版本号已经是最新却仍缺列（结构被外部改坏）时，执行 PRAGMA user_version = ${replayFrom} 再重启：` +
        `v42..v45 会整段重放，把 users/items 的必需列补回来。` +
        "④ 仍失败请提 issue，附上 PRAGMA user_version 与 users/items 的 PRAGMA table_info 输出。",
    );
  }
  refreshPlannerStats(conn, current);
  applySteadyBusyTimeout(conn);
  return Math.max(current, MIGRATIONS.length);
}

export function closeDb(): void {
  db?.close();
  db = null;
}

/**
 * O(1) 版本号：覆盖本连接写入、外部 CLI 写入及数据库重新打开。
 *
 * `total_changes()` 是**连接级**计数，连临时表（TEMP）的写入也算进去。列表请求会把「代表条目」
 * 物化进一张临时表（一次请求只开一次窗），那会让 revision 每个请求都变一次，10 秒的响应缓存
 * 就被永久打穿。所以写临时表的前后各取一次 `totalChanges()`，只把**这段差值**从 revision 里扣掉。
 * 主库的真实写入依旧会抬高这个差值 —— 缓存失效的判断不受影响。
 */
export function dbRevision(): string {
  const conn = getDb();
  const local = conn.prepare("SELECT total_changes() AS n").get() as { n: number };
  const external = conn.prepare("PRAGMA data_version").get() as { data_version: number };
  return `${dbGeneration}:${Math.max(0, local.n - excludedWriteCount)}:${external.data_version}`;
}

/** 临时表写入的累计条数：让 `total_changes` 里的这部分不计入 `dbRevision()`。 */
let excludedWriteCount = 0;

/** 当前连接写过的行数（调用点：临时表写入前后各取一次，差值交给 excludeWritesFromRevision）。 */
export function totalChanges(): number {
  return (getDb().prepare("SELECT total_changes() AS n").get() as { n: number }).n;
}

/**
 * 把 `delta` 条写入从 `dbRevision()` 里排除掉。
 *
 * **只能传差值**（写完临时表前后 `totalChanges()` 的差），不能传绝对基线：
 * 传绝对值会把「之前所有主库写入」一起抹掉，revision 从此冻在 0，10 秒响应缓存再也不失效。
 */
export function excludeWritesFromRevision(delta: number): void {
  if (delta > 0) excludedWriteCount += delta;
}

export type SqlValue = string | number | bigint | null | Uint8Array;

/**
 * 三个查询入口都走 `prepareAndRun`：只有配了 `SLOW_QUERY_MS` 才计时，
 * 关着的时候就是 `getDb().prepare(sql).xxx(...params)` 本身，没有额外分支开销（见 slowlog.ts）。
 * 计时分开记 prepare / exec —— node:sqlite 没有语句缓存，`/api/items` 那条拼出来的 SQL 有 9KB，
 * 如果慢在 prepare，「加索引」就是错的解法。
 */
function prepareAndRun<T>(op: "all" | "get" | "run", sql: string, params: SqlValue[], exec: (stmt: ReturnType<DatabaseSync["prepare"]>) => T): T {
  if (!slowQueryEnabled) return exec(getDb().prepare(sql));
  const t0 = performance.now();
  const stmt = getDb().prepare(sql);
  const t1 = performance.now();
  try {
    return exec(stmt);
  } finally {
    noteQuery(op, sql, params.length, t1 - t0, performance.now() - t1);
  }
}

export function all<T>(sql: string, ...params: SqlValue[]): T[] {
  return prepareAndRun("all", sql, params, (stmt) => stmt.all(...params) as T[]);
}

export function get<T>(sql: string, ...params: SqlValue[]): T | undefined {
  return prepareAndRun("get", sql, params, (stmt) => stmt.get(...params) as T | undefined);
}
/**
 * 写语句的「疑似等锁」告警阈值：一条写要么毫秒级完成，要么就是在 busy handler 里睡着。
 * 50 行以内的 INSERT/UPDATE 不可能真的要 500ms，所以超过它就是撞锁了。
 */
const SLOW_WRITE_WARN_MS = 500;
let wroteSlowWriteWarn = false;

export function run(sql: string, ...params: SqlValue[]) {
  if (!slowQueryEnabled) {
    // 常态路径：只多两次取时钟。写语句远少于读，这个成本可以忽略，
    // 而它换来的是「锁等待留下的唯一直接证据」——等 20 秒锁的那一次，日志里一定有这一行。
    const t0 = performance.now();
    try {
      return getDb().prepare(sql).run(...params);
    } finally {
      const ms = performance.now() - t0;
      if (ms >= SLOW_WRITE_WARN_MS) {
        console.warn(
          `[db] 写语句耗时 ${ms.toFixed(0)}ms（>${SLOW_WRITE_WARN_MS}ms，几乎肯定是 busy handler 在等锁）:: ${sql.replace(/\s+/g, " ").slice(0, 160)}`,
        );
        wroteSlowWriteWarn = true;
      }
    }
  }
  return prepareAndRun("run", sql, params, (stmt) => stmt.run(...params));
}

/** 测试：本轮进程里有没有出现过「写语句疑似等锁」。 */
export function slowWriteWarned(): boolean {
  return wroteSlowWriteWarn;
}

/**
 * 事务嵌套深度：SQLite 不支持 `BEGIN` 嵌套（会直接报 "cannot start a transaction within a transaction"），
 * 所以内层用 SAVEPOINT 实现真正的嵌套语义（见 transaction()）。
 */
let txDepth = 0;

/**
 * 真正的事务实现：外层 BEGIN / COMMIT / ROLLBACK，内层 SAVEPOINT / RELEASE / ROLLBACK TO。
 *
 * 之前内层只是 `return fn()`：内层抛错时它的写入留在外层事务里，如果外层 catch 住了这个错继续往下写，
 * 提交后就是「内层的半写被一起提交」——内层写入消失（没回滚也没完成）而外层后续写入可见，这正是最坏的形态。
 * 用 SAVEPOINT 后内层失败只回滚内层，外层要么继续（内层写入确实全部撤销），要么整体回滚，不会出现半写。
 */
function transaction<T>(begin: "BEGIN" | "BEGIN IMMEDIATE", fn: () => T): T {
  const conn = getDb();
  const depth = txDepth;
  const savepoint = `sp_${depth}`;
  if (depth === 0) conn.exec(begin);
  else conn.exec(`SAVEPOINT ${savepoint}`);
  txDepth += 1;
  try {
    const out = fn();
    if (depth === 0) conn.exec("COMMIT");
    else conn.exec(`RELEASE ${savepoint}`);
    return out;
  } catch (err) {
    if (depth === 0) {
      conn.exec("ROLLBACK");
    } else {
      // 只回滚内层的写入，然后释放这个 savepoint（外层还能继续，也能整体回滚）
      conn.exec(`ROLLBACK TO ${savepoint}`);
      conn.exec(`RELEASE ${savepoint}`);
    }
    throw err;
  } finally {
    txDepth -= 1;
  }
}

/**
 * 写事务：BEGIN IMMEDIATE 先拿写锁再读，邀请码核销这类「读-判-写」必须用它，
 * 否则两个并发请求会同时读到 used_count 还没满而超发。
 *
 * 可重入：内层用 SAVEPOINT，失败只回滚内层（见 transaction() 的说明）。
 */
export function txImmediate<T>(fn: () => T): T {
  return transaction("BEGIN IMMEDIATE", fn);
}

export function tx<T>(fn: () => T): T {
  return transaction("BEGIN", fn);
}
