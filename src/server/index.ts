import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { existsSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { Server as HttpServer } from "node:http";
import { logger } from "hono/logger";
import { compress } from "hono/compress";
import { config } from "./config.ts";
import { getDb, migrate, run } from "./db.ts";
import { registerApi, warmClusterCache } from "./routes.ts";
import { startPushScheduler } from "./push.ts";
import { startPromptSync } from "./enrich/prompt-sync.ts";
import { digestExists, runDaily } from "./digest.ts";
import { startIntervalScheduler, startScheduler } from "./cron.ts";
import { getRetention, runCleanup } from "./retention.ts";
import { ensureSources } from "./collectors/index.ts";
import { releaseFlareSession } from "./flaresolverr.ts";
import { pushUserDaily, startUserPushScheduler } from "./user-push.ts";
import { blocklistBackfillNeedsAwait, ensureBlockedItemsBackfill } from "./enrich/blocked-store.ts";
import { purgeExpiredSessions } from "./auth.ts";
import { getBuildInfo } from "./updater.ts";
import { registerSecurity } from "./security.ts";
import { reconcileFixedSourceCategories } from "./source-settings.ts";
import { refreshTitleAliasMap } from "./enrich/alias.ts";
import { getSiteFeedToken, loginRequiredIgnoredReason, loginWallActive, siteFeedTokenSource } from "./login-wall.ts";
import { redactLogLine } from "./log-redact.ts";
import { setCurrentRequest, slowLogConfig, startEventLoopMonitor } from "./slowlog.ts";

migrate();
ensureSources();
// 双语别名表（中文名 -> 英文主键）先灌进纯文本聚类，否则启动初期跨源聚合会漏掉中英对报
refreshTitleAliasMap();
const rerouted = reconcileFixedSourceCategories();
if (rerouted) console.log(`[sources] 固定分类已重整 ${rerouted} 条历史资源（未触发 AI 或推送）`);
// 登录墙：只在 public 站 + 配了登录方式时生效；不生效时说明原因，别让站长配了没反应还找不到原因。
const loginWallIgnored = loginRequiredIgnoredReason();
if (loginWallIgnored) console.warn(`[auth] LOGIN_REQUIRED=1 未生效：${loginWallIgnored}`);
if (loginWallActive()) {
  // 站点级 Feed Token 在启动时就落库，避免「第一次抓 RSS 时才生成」的时机差异
  getSiteFeedToken();
  console.log(`[auth] 登录墙已开启：未登录访客只能看到登录页；/rss.xml 需要站点级 token（来源：${siteFeedTokenSource()}）`);
}
if (rerouted) console.log(`[sources] 固定分类已重整 ${rerouted} 条历史资源（未触发 AI 或推送）`);
// 正则屏蔽命中结果回填：只在「规则指纹变了 / 老库第一次启动」时跑一次（分批，不长时间持锁）。
// 有一条路径必须等：老库刚迁上来（blocked_items 刚建）时表是空的，这几秒里正则规则会把所有条目放行——
// 「期间列表沿用表里旧集合」这个理由只在已有集合时成立。所以空表 + 有正则规则时先 await 再 listen；
// 其余情况（集合还在，只是指纹变了）照旧后台跑完即可，正常启动不额外等。
const blocklistAwaitAtBoot = blocklistBackfillNeedsAwait();
const blocklistBackfill = ensureBlockedItemsBackfill()
  .then((result) => {
    if (result) console.log(`[blocklist] 回填正则命中 ${result.blocked}/${result.scanned} 条，用时 ${result.tookMs}ms`);
  })
  .catch((err) => console.error("[blocklist] 回填失败，沿用旧集合:", err instanceof Error ? err.message : String(err)));
if (blocklistAwaitAtBoot) await blocklistBackfill;
run(
  "UPDATE runs SET status = 'failed', finished_at = ?, error = COALESCE(error, '进程重启中断') WHERE status = 'running'",
  new Date().toISOString(),
);
const app = new Hono();
registerSecurity(app);
// JSON 接口动辄几十 KB，先压缩再发；/api/items?limit=100 从 75KB 降到 ~15KB
app.use("*", compress());
// 访问日志含 query：先过一遍脱敏，别让站点级 token / OAuth code 落盘（见 log-redact.ts）
app.use("*", logger((message, ...rest) => console.log(redactLogLine(message), ...rest)));

app.get("/health", async (c) => {
  const row = getDb().prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
  // 一键更新后前端轮询 /health 等 commit 变化来判断「新版本真的起来了」
  const build = await getBuildInfo().catch(() => null);
  return c.json({
    ok: row?.ok === 1,
    version: build?.version ?? "0.1.0",
    commit: build?.commitShort ?? null,
    runtimeMode: build?.runtimeMode ?? null,
    time: new Date().toISOString(),
    sources: config.enabledSources.length || "all",
  });
});

/**
 * 排障开关（默认全关，见 slowlog.ts）：
 *   SLOW_QUERY_MS=200      打印超过 200ms 的语句（prepare / exec 分开记）
 *   EVENT_LOOP_LAG_MS=1000 定时器迟到 ≥1s 时打印「主线程被占用多少毫秒 + 当时在处理哪个请求」
 * 两个都关时这里只剩两个数字比较，行为与没有这段代码一致。
 */
const slowLog = slowLogConfig();
if (slowLog.lagThresholdMs > 0) {
  app.use("/api/*", async (c, next) => {
    setCurrentRequest(c.req.path);
    try {
      await next();
    } finally {
      setCurrentRequest(null);
    }
  });
  startEventLoopMonitor();
  console.warn(`[slowlog] 已开启：慢 SQL ≥${slowLog.slowQueryMs}ms、事件循环阻塞 ≥${slowLog.lagThresholdMs}ms 会打到 stderr`);
}

registerApi(app);
// Hono 的 serveStatic 的 root/path 都相对 process.cwd()，传绝对路径会拼出错误路径；
// 另外带 hash 的 assets 应该长缓存，index.html 必须 no-store，否则发版后用户会拿到旧 HTML 白屏。
const webDistAbs = fileURLToPath(new URL("../../dist/web", import.meta.url));
if (existsSync(webDistAbs)) {
  const relRoot = relative(process.cwd(), webDistAbs).split(sep).join("/") || ".";
  app.use(
    "/assets/*",
    serveStatic({
      root: relRoot,
      onFound: (_path, c) => {
        c.header("Cache-Control", "public, max-age=31536000, immutable");
      },
    }),
  );
  app.use(
    "/*",
    serveStatic({
      root: relRoot,
      // 命中 index.html 的响应必须不缓存，否则发版后浏览器会拿旧 HTML 去请求已删除的旧 JS
      onFound: (p, c) => {
        if (p.endsWith(".html")) c.header("Cache-Control", "no-store, must-revalidate");
      },
    }),
  );
  app.get(
    "*",
    serveStatic({
      path: relRoot + "/index.html",
      onFound: (_path, c) => {
        c.header("Cache-Control", "no-store, must-revalidate");
      },
    }),
  );
} else {
  app.get("/", (c) => c.text("freebie-radar API 已启动。前端未构建，运行 pnpm build 或 pnpm dev:web。"));
}

if (config.enableScheduler) {
  // 采集：每个源按自己的 interval_sec 轮询（linux.do 90 秒，RSS 15 分钟，GitHub 6 小时）
  startIntervalScheduler();
  // 聚类缓存预热挪到 listen 之前（见文件末尾），这里不再挂后台定时器。
  // 推送：攒批队列按 batchIntervalMin 定时合并发送（静默时段自动跳过）
  startPushScheduler();
  // 云端提示词：配了 PROMPT_URL / PROMPT_EXTRA_URL 才启动
  startPromptSync();
  // 个人 Bot 攒批：各用户按自己的周期出队，与全局攒批互不干扰
  startUserPushScheduler();
  // 日报：仍然按 DAILY_CRON 触发
  startScheduler({
    collect: async () => undefined,
    daily: async () => {
      const now = new Date();
      const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      if (digestExists(day)) return;
      await runDaily({ date: now });
      // 每日精选落库后，给开了「个人日报」的用户各发一份
      await pushUserDaily().catch((err) => {
        console.error("[user-push] 个人日报失败:", err instanceof Error ? err.message : err);
      });
    },
  });

  // 数据清理：每天跑一次，按保留策略删掉过期条目与日志（收藏的永不删）
  const tickCleanup = () => {
    try {
      const cfg = getRetention();
      if (!cfg.auto) return;
      const r = runCleanup(cfg);
      const total = Object.values(r.deleted).reduce((a, b) => a + b, 0);
      if (total > 0 || r.expiredMarked > 0)
        console.log("[cleanup]", JSON.stringify(r.deleted), "过期标记", r.expiredMarked, "剩余", r.remaining);
    } catch (err) {
      console.error("[cleanup] 失败:", err instanceof Error ? err.message : err);
    }
  };
  tickCleanup();
  // 过期的登录 Session 顺手清掉，避免 sessions 表无限增长
  try {
    const n = purgeExpiredSessions();
    if (n > 0) console.log("[auth] 清理过期会话", n, "条");
  } catch {
    /* ignore */
  }
  setInterval(tickCleanup, 12 * 3600_000);
}

// 聚类缓存预热：**必须在 listen 之前跑完**。
// 公开列表要命中 100+ 个 (kind,category) 组合，每个组合要跑一遍 TitleDeduper；
// 留在后台（以前是 setTimeout 2s）的结果是「第一个用户请求自己触发全量构建」——
// 生产实测第一击 1.13s、第二击 7.8ms，而且启动日志里看不出预热跑没跑。
// 启动慢这几百毫秒远好过第一击慢 1.1 秒：容器 healthcheck 有宽限期，等得起。
try {
  await warmClusterCache();
} catch (err) {
  // 预热失败不影响服务：请求路径会按需构建（只是慢一点）
  console.warn(`[warm] 聚类缓存预热失败，首个请求会自行构建：${err instanceof Error ? err.message : String(err)}`);
}

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`[radar] listening on http://${config.host}:${info.port}`);
});
if (server instanceof HttpServer) {
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.close();
    Promise.race([releaseFlareSession(), new Promise((r) => setTimeout(r, 800))]).finally(() => {
      process.exit(0);
    });
  });
}
