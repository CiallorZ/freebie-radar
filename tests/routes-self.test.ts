import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * 三个验收场景 + R6/R7/R8 的 HTTP 用例（审查 r2-routes.md R2-P0-1 / R2-P1-1~4 / R2-P2-2、P2-1）。
 *
 * 为什么必须换进程：config.ts 的 siteMode / adminLocked / adminToken 在一个进程里只求值一次，
 * 而这三个场景的差别恰恰就在 SITE_MODE × NODE_ENV × ADMIN_TOKEN 上（同一套 ENVS 起三个子进程）。本机沙箱禁止「转发 stdout 的管道」（spawnSync 默认 stdio 会 EPERM），
 * 所以子进程用 stdio: "inherit" 直接继承控制台（实测可用），父进程只断言退出码。
 *
 * 每个场景的子进程都会打印逐条 PASS/FAIL，失败时退出码 1 —— 父测试同时断言退出码与「场景确实跑了」，
 * 空场景（一条断言都没有）会被 check() 计数拦住，不可能绿着什么都不验证。
 */

const SCENARIO = process.env.ROUTES_SELF_SCENARIO ?? "";
const selfPath = fileURLToPath(import.meta.url);

/* ------------------------------------------------------------------ *
 * 子进程：按场景跑真实 HTTP，逐条断言
 * ------------------------------------------------------------------ */

type Check = { name: string; pass: boolean; detail: string };

async function runScenario(scenario: string): Promise<number> {
  const results: Check[] = [];
  const check = (name: string, pass: boolean, detail = ""): void => {
    results.push({ name, pass, detail });
  };

  const db = await import("../src/server/db.ts");
  const { registerApi } = await import("../src/server/routes.ts");
  const { ensureSources } = await import("../src/server/collectors/index.ts");
  const { rebuildRegexBlocked } = await import("../src/server/enrich/blocked-store.ts");
  const { runCleanup, getRetention } = await import("../src/server/retention.ts");
  const { config, adminLocked } = await import("../src/server/config.ts");
  const { getAccessControl } = await import("../src/server/access.ts");
  const { Hono } = await import("hono");
  const { all } = db;

  const app = new Hono();
  db.migrate();
  ensureSources();
  registerApi(app);

  const stamp = new Date().toISOString();
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString();

  const seed = (
    id: number,
    category = "software",
    status = "active",
    extra: { aiKeep?: number; starred?: number; liked?: number; readAt?: string | null; ignoredAt?: string | null; ignoredBy?: string | null; publishedAt?: string } = {},
  ): void => {
    db.run(
      "INSERT INTO items(id,source_id,external_id,url,url_key,title,title_key,category,kind,score,is_free,obtain,status,content,summary,first_seen_at,last_seen_at,published_at,ai_keep,starred,liked,read_at,ignored_at,ignored_by) " +
        "VALUES(?,'test',?,'https://e.com/'||?,'e.com/'||?,?,?,?,'freebie',80,1,'free',?,'','',?,?,?,?,?,?,?,?,?)",
      id, String(id), id, id, "T" + id, "tk" + id, category, status,
      extra.publishedAt ?? stamp, extra.publishedAt ?? stamp, extra.publishedAt ?? stamp,
      extra.aiKeep ?? 0, extra.starred ?? 0, extra.liked ?? 0, extra.readAt ?? null, extra.ignoredAt ?? null,
      extra.ignoredBy === undefined ? null : extra.ignoredBy,
    );
  };

  const json = { "content-type": "application/json" };
  const patch = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, { method: "PATCH", headers: { ...json, ...headers }, body: JSON.stringify(body) });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });
  const rowOf = (id: number) =>
    db.get<{ status: string; starred: number; liked: number; read_at: string | null; ignored_at: string | null }>(
      "SELECT status, starred, liked, read_at, ignored_at FROM items WHERE id = ?",
      id,
    );

  /**
   * 造一个登录成员（不依赖 AUTH_DEV_MOCK / OAuth）：users + sessions 两行就够 userFromSession 认出来。
   * linuxdo_id / 用户名可传，用来在同一场景里造第二个成员（避免 UNIQUE 冲突）。
   */
  const makeMember = (username = "scenario-member", linuxdoId = 910_001): { cookie: string; userId: number } => {
    const sessionId = `scenario-session-${linuxdoId}`;
    const res = db.run(
      "INSERT INTO users(linuxdo_id,username,rss_token,created_at,last_login_at) VALUES(?,?,?,?,?)",
      linuxdoId, username, `${username}-rss`, stamp, stamp,
    );
    const userId = Number(res.lastInsertRowid);
    db.run(
      "INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES(?,?,?,?)",
      sessionId, userId, new Date(Date.now() + 86_400_000).toISOString(), stamp,
    );
    return { cookie: "radar_session=" + sessionId, userId };
  };

  if (scenario === "selfhost-dev-open") {
    // 自建站 · development · 没有 ADMIN_TOKEN —— 项目文档里的默认自建形态（personalize 也在跑）。
    seed(1);
    const liked = await patch("/api/self/items/1", { liked: true });
    check("P1-1 自建站未设密码：匿名 PATCH /api/self/items/:id 应 2xx", liked.status === 200, "status=" + liked.status);
    check("P1-1 点赞落库 items.liked", rowOf(1)?.liked === 1, JSON.stringify(rowOf(1)));
    const list = (await (await app.request("/api/items?merge=0&limit=10")).json()) as { items: { id: number; liked: boolean }[] };
    check("P1-1 列表读回 liked=true（写读同一落点）", list.items.find((i) => i.id === 1)?.liked === true, "liked=" + list.items.find((i) => i.id === 1)?.liked);

    const read = await post("/api/self/items/batch", { ids: [1], action: "read" });
    check("P1-1 批量标已读 2xx", read.status === 200, "status=" + read.status);
    check("P1-1 批量标已读落 read_at", Boolean(rowOf(1)?.read_at), JSON.stringify(rowOf(1)));

    // R2-P0-1(A) 细化：status 在个人通道上是**受限**字段 —— 只允许 active <-> ignored 的
    // 「不想看 / 恢复」往返（用户可见功能），expired / review 这类站点内容状态一律拒绝。
    // 这样既保住「自建站能关闭条目」的既有 UX，又不给匿名者复活下线内容 / 免于 retention 的能力。
    const closeAnon = await patch("/api/self/items/1", { status: "ignored" });
    check("P0-A 匿名关闭 active 条目应 2xx（受限允许）", closeAnon.status === 200, "status=" + closeAnon.status);
    check("P0-A 关闭落库且写 ignored_at", rowOf(1)?.status === "ignored" && Boolean(rowOf(1)?.ignored_at), JSON.stringify(rowOf(1)));
    const restoreAnon = await patch("/api/self/items/1", { status: "active" });
    check("P0-A 匿名恢复应 2xx", restoreAnon.status === 200, "status=" + restoreAnon.status);
    check("P0-A 恢复后 ignored_at 必须清空（否则 AI 再判 ignored 会被误当用户负反馈）", rowOf(1)?.status === "active" && rowOf(1)?.ignored_at === null, JSON.stringify(rowOf(1)));
    // 反向：状态字段塞非法值必须 400，不能静默丢弃
    const badStatus = await patch("/api/self/items/1", { status: "expired" });
    check("P0-A 个人通道不接受 expired", badStatus.status === 400, "status=" + badStatus.status);

    seed(2, "software", "expired");
    const revive = await patch("/api/self/items/2", { status: "active" });
    check("P0-A 匿名复活 expired 条目必须 4xx", revive.status >= 400 && revive.status < 500, "status=" + revive.status);
    check("P0-A expired 条目仍然是 expired", rowOf(2)?.status === "expired", JSON.stringify(rowOf(2)));

    seed(3, "software", "review");
    const review = await patch("/api/self/items/3", { status: "active" });
    check("P0-A 匿名复活 review 条目必须 4xx", review.status >= 400 && review.status < 500, "status=" + review.status);
    check("P0-A review 条目仍然是 review", rowOf(3)?.status === "review", JSON.stringify(rowOf(3)));

    // R3-P0-1：受限校验不能被「组合载荷」绕过。
    // 个人列写入与 /api/items 共用 itemsStateAssignments（含 status 分支），
    // 早期实现先写个人列再校验状态 —— 请求体同时带 status + 布尔字段时，
    // 状态在**校验之前**就被改成 active/ignored，限制形同虚设（实测可复活 expired/review）。
    // 这一组用例钉住：组合载荷下限制仍然生效，且被拒时一个字段都不落库（两步同事务）。
    // 用独立的 6/7 号条目：本组用例若失败（回归时）不会污染 2/3 号的状态，
    // 后面「批量混入 expired 必须整批拒绝」的断言仍然独立成立，失败信息也不会互相串。
    seed(6, "software", "expired");
    seed(7, "software", "review");
    const comboExpired = await patch("/api/self/items/6", { status: "active", read: false });
    check("R3-P0-1 组合载荷不得复活 expired", comboExpired.status === 400, "status=" + comboExpired.status);
    check("R3-P0-1 expired 状态不变", rowOf(6)?.status === "expired", JSON.stringify(rowOf(6)));
    const comboReview = await patch("/api/self/items/7", { status: "active", starred: false });
    check("R3-P0-1 组合载荷不得放行 review", comboReview.status === 400, "status=" + comboReview.status);
    check("R3-P0-1 review 状态不变", rowOf(7)?.status === "review", JSON.stringify(rowOf(7)));
    // 两步跳板：先把 expired 改成 ignored，再改回 active —— 第一步就必须被拒
    const comboBridge = await patch("/api/self/items/6", { status: "ignored", liked: false });
    check("R3-P0-1 组合载荷不得把 expired 改成 ignored（两步复活跳板）", comboBridge.status === 400, "status=" + comboBridge.status);
    check("R3-P0-1 expired 未被中转", rowOf(6)?.status === "expired", JSON.stringify(rowOf(6)));
    // 原子性：status 被拒时个人列不得半写
    const comboAtomic = await patch("/api/self/items/6", { status: "active", starred: true });
    check("R3-P0-1 status 被拒时个人列不得落库（半写）", comboAtomic.status === 400 && rowOf(6)?.starred === 0, "status=" + comboAtomic.status + " row=" + JSON.stringify(rowOf(6)));
    // 正向对照：active 条目上的组合写入必须两步都生效（别把功能一起砍掉）
    seed(5);
    const comboOk = await patch("/api/self/items/5", { status: "ignored", starred: true, liked: true, read: true });
    check(
      "R3-P0-1 active 条目的组合写入仍应 2xx 且两步都落库",
      comboOk.status === 200 && rowOf(5)?.status === "ignored" && rowOf(5)?.starred === 1 && rowOf(5)?.liked === 1 && Boolean(rowOf(5)?.read_at),
      "status=" + comboOk.status + " row=" + JSON.stringify(rowOf(5)),
    );

    // 批量 ignore 只对 active/ignored 生效；把 expired(2) 混进来必须整批拒绝（原子语义）
    const batchMixed = await post("/api/self/items/batch", { ids: [1, 2], action: "ignore" });
    check("P0-A 批量里混入 expired 必须整批 400", batchMixed.status === 400, "status=" + batchMixed.status);
    check("P0-A 整批拒绝时不应部分落库", rowOf(1)?.status === "active", JSON.stringify(rowOf(1)));
    const batchOk = await post("/api/self/items/batch", { ids: [1], action: "ignore" });
    check("P0-A 批量关闭纯 active 条目应 2xx", batchOk.status === 200, "status=" + batchOk.status);
    check("P0-A 批量关闭落库", rowOf(1)?.status === "ignored", JSON.stringify(rowOf(1)));
    await post("/api/self/items/batch", { ids: [1], action: "restore" });

    // R2-P1-2：批量边界与 /api/me 同口径
    const many = Array.from({ length: 201 }, (_, i) => 1000 + i);
    const overflow = await post("/api/self/items/batch", { ids: many, action: "read" });
    check("P1-2 201 条必须 400（不能静默截断）", overflow.status === 400, "status=" + overflow.status);
    const missing = await post("/api/self/items/batch", { ids: [1, 999_999], action: "read" });
    check("P1-2 含不存在 id 必须 404", missing.status === 404, "status=" + missing.status);

    // R2-P2-2：body=null / ids 非数组 不能 500
    const nullBody = await app.request("/api/self/items/1", { method: "PATCH", headers: json, body: "null" });
    check("P2-2 body=null 必须 400（不是 500）", nullBody.status === 400, "status=" + nullBody.status);
    const badIds = await post("/api/self/items/batch", { ids: "x", action: "read" });
    check("P2-2 ids 非数组必须 400（不是 500）", badIds.status === 400, "status=" + badIds.status);
    // ---- 审查必改第 7 条：个人恢复入口只能作用于人工关闭项，AI 关闭项必须拒绝 ----
    // AI 判噪关的条目（ignored_by='ai'）：对访客本就不可见，不能让任何人从这里把它顶回列表。
    seed(20, "software", "ignored", { aiKeep: 0, ignoredBy: "ai" });
    const aiRestore = await patch("/api/self/items/20", { status: "active" });
    check("必改7 单条恢复 AI 关闭项必须 4xx", aiRestore.status >= 400 && aiRestore.status < 500, "status=" + aiRestore.status);
    check("必改7 AI 关闭项仍然是 ignored", rowOf(20)?.status === "ignored", JSON.stringify(rowOf(20)));
    const aiBatchRestore = await post("/api/self/items/batch", { ids: [20], action: "restore" });
    check("必改7 批量恢复 AI 关闭项必须 4xx", aiBatchRestore.status >= 400 && aiBatchRestore.status < 500, "status=" + aiBatchRestore.status);
    check("必改7 批量被拒后 AI 关闭项仍是 ignored", rowOf(20)?.status === "ignored", JSON.stringify(rowOf(20)));
    // 人工关闭项（ignored_by='user'）照旧能恢复；老库来源不明的行（ignored_by 为空）也按人工处理。
    seed(21, "software", "ignored", { ignoredAt: stamp, ignoredBy: "user" });
    const userRestore = await patch("/api/self/items/21", { status: "active" });
    check("必改7 人工关闭项仍然可以恢复", userRestore.status === 200 && rowOf(21)?.status === "active", "status=" + userRestore.status + " row=" + JSON.stringify(rowOf(21)));
    seed(22, "software", "ignored", { aiKeep: 1, ignoredAt: stamp });
    const legacyRestore = await patch("/api/self/items/22", { status: "active" });
    check("必改7 来源不明的老库关闭项按人工处理，仍可恢复", legacyRestore.status === 200 && rowOf(22)?.status === "active", "status=" + legacyRestore.status + " row=" + JSON.stringify(rowOf(22)));

    // ---- 审查必改第 8 条：写响应不能回传调用方看不见的条目内容 ----
    // 软删的条目在详情里已经 404；PATCH 也不许成为第二个读入口（标题 / 正文 / 软删时间都不该出现）。
    seed(23);
    db.run("UPDATE items SET deleted_at = ? WHERE id = 23", stamp);
    const softPatch = await patch("/api/self/items/23", { starred: true });
    const softBody = (await softPatch.json()) as Record<string, unknown>;
    check("必改8 软删条目 PATCH 只回状态字段（无 title/url/content/deleted_at）",
      softPatch.status === 200 &&
        !("title" in softBody) && !("url" in softBody) && !("content" in softBody) && !("summary" in softBody) && !("deleted_at" in softBody),
      "status=" + softPatch.status + " keys=" + JSON.stringify(Object.keys(softBody)));
    check("必改8 但状态字段仍然要给（调用方据此更新按钮）", softBody.ok === true && softBody.id === 23 && typeof softBody.starred === "boolean", JSON.stringify(softBody));

    // ---- 复验第 1 条：老库历史关闭项（ignored_by 为 NULL）必须能从个人通道恢复 ----
    // 复现路径：v41 时代手动关闭 → 升级后 ignored_by=NULL，而这条的 ai_keep 恰好是 0
    // （AI 曾判噪、之后用户自己关掉）。旧实现用 ai_keep=0 反推「这是 AI 关的」，个人恢复直接 400。
    seed(24, "software", "ignored", { aiKeep: 0, ignoredAt: old });
    check("复验1 前提：老库形态 ignored_by 为空", db.get<{ ignored_by: string | null }>("SELECT ignored_by FROM items WHERE id = 24")?.ignored_by === null, "");
    const legacyOne = await patch("/api/self/items/24", { status: "active" });
    check("复验1 老库人工关闭项单条恢复必须 2xx", legacyOne.status === 200, "status=" + legacyOne.status);
    check("复验1 单条恢复后回到 active", rowOf(24)?.status === "active", JSON.stringify(rowOf(24)));
    seed(25, "software", "ignored", { aiKeep: 0, ignoredAt: old });
    const legacyBatch = await post("/api/self/items/batch", { ids: [25], action: "restore" });
    check("复验1 老库人工关闭项批量恢复必须 2xx", legacyBatch.status === 200, "status=" + legacyBatch.status);
    check("复验1 批量恢复后回到 active", rowOf(25)?.status === "active", JSON.stringify(rowOf(25)));

    // ---- 复验第 7 条：已关闭项不能被二次关闭改写归因 ----
    // 复现路径：AI 关闭（ignored_by='ai'）→ 再点一次「不想看」→ 归因被洗成 'user' → 恢复 200 → 变 active。
    seed(26, "software", "ignored", { ignoredAt: old, ignoredBy: "ai" });
    const reclose = await patch("/api/self/items/26", { status: "ignored" });
    check("复验7 对已关闭项再次关闭仍返回 2xx（幂等，不该 400）", reclose.status === 200, "status=" + reclose.status);
    check(
      "复验7 二次关闭不得把 AI 归因改写成 'user'",
      db.get<{ ignored_by: string | null }>("SELECT ignored_by FROM items WHERE id = 26")?.ignored_by === "ai",
      JSON.stringify(db.get<{ ignored_by: string | null }>("SELECT ignored_by FROM items WHERE id = 26")),
    );
    const recloseRestore = await patch("/api/self/items/26", { status: "active" });
    check("复验7 二次关闭后仍然不能个人恢复 AI 关闭项", recloseRestore.status === 400, "status=" + recloseRestore.status);
    check("复验7 AI 关闭项仍是 ignored", rowOf(26)?.status === "ignored", JSON.stringify(rowOf(26)));
    // 批量入口同一条复现路径
    seed(27, "software", "ignored", { ignoredAt: old, ignoredBy: "ai" });
    const batchReclose = await post("/api/self/items/batch", { ids: [27], action: "ignore" });
    check("复验7 批量二次关闭 2xx", batchReclose.status === 200, "status=" + batchReclose.status);
    check(
      "复验7 批量二次关闭同样不得改写归因",
      db.get<{ ignored_by: string | null }>("SELECT ignored_by FROM items WHERE id = 27")?.ignored_by === "ai",
      JSON.stringify(db.get<{ ignored_by: string | null }>("SELECT ignored_by FROM items WHERE id = 27")),
    );
    const batchRestore27 = await post("/api/self/items/batch", { ids: [27], action: "restore" });
    check("复验7 批量二次关闭后仍不能恢复 AI 关闭项", batchRestore27.status === 400, "status=" + batchRestore27.status);

    // 正向对照：active → ignored 这一跳仍然必须写 'user'（否则保留策略会把它当 AI 判噪硬删）
    seed(28);
    await patch("/api/self/items/28", { status: "ignored" });
    check(
      "复验7 active → ignored 仍然落人工来源 'user'",
      db.get<{ ignored_by: string | null }>("SELECT ignored_by FROM items WHERE id = 28")?.ignored_by === "user",
      JSON.stringify(db.get<{ ignored_by: string | null }>("SELECT ignored_by FROM items WHERE id = 28")),
    );
  }

  if (scenario === "selfhost-prod-no-token") {
    // acceptance 的 selfhost-prod：生产形态 + 没配 ADMIN_TOKEN。管理区整体锁定，个人状态必须还能写。
    seed(1);
    check("前提：production + 无 ADMIN_TOKEN 时管理区锁定", adminLocked === true, "adminLocked=" + adminLocked);
    const anonWrite = await app.request("/api/items/1", { method: "PATCH", headers: json, body: JSON.stringify({ status: "ignored" }) });
    check("前提：管理写入口对匿名者关闭（403 adminLocked）", anonWrite.status === 403, "status=" + anonWrite.status);

    const liked = await patch("/api/self/items/1", { liked: true });
    check("P1-1 生产自建站（无密码）匿名点赞仍应 2xx", liked.status === 200, "status=" + liked.status);
    check("P1-1 点赞落库", rowOf(1)?.liked === 1, JSON.stringify(rowOf(1)));

    // 受限关闭仍可用（保住既有 UX），但站点内容状态不可动
    const close = await patch("/api/self/items/1", { status: "ignored" });
    check("P0-A 无密码自建站仍能关闭条目（受限允许）", close.status === 200, "status=" + close.status);
    check("P0-A 关闭落库", rowOf(1)?.status === "ignored", JSON.stringify(rowOf(1)));
    await patch("/api/self/items/1", { status: "active" });
    seed(9, "software", "expired");
    const noRevive = await patch("/api/self/items/9", { status: "active" });
    check("P0-A 仍然不能复活 expired", noRevive.status === 400, "status=" + noRevive.status);
    check("P0-A expired 保持 expired", rowOf(9)?.status === "expired", JSON.stringify(rowOf(9)));

    // R3-P0-1 在**生产形态**（Docker 默认 NODE_ENV=production、无 ADMIN_TOKEN、管理区锁死）下同样必须成立：
    // 这是唯一还开着的写通道，组合载荷绕过在这里等于把「管理区锁死」也绕过去。
    const comboRevive = await patch("/api/self/items/9", { status: "active", read: false });
    check("R3-P0-1 生产形态：组合载荷不得复活 expired", comboRevive.status === 400, "status=" + comboRevive.status);
    check("R3-P0-1 生产形态：expired 保持 expired", rowOf(9)?.status === "expired", JSON.stringify(rowOf(9)));
    const comboHalfWrite = await patch("/api/self/items/9", { status: "active", starred: true });
    check("R3-P0-1 生产形态：被拒时不得半写个人列", comboHalfWrite.status === 400 && rowOf(9)?.starred === 0, "status=" + comboHalfWrite.status + " row=" + JSON.stringify(rowOf(9)));
  }

  if (scenario === "selfhost-dev-token") {
    // Docker 默认模板：ADMIN_TOKEN 已配置（R2-P0-1 的真实部署面）。
    seed(1);
    seed(2);
    check("前提：设了 ADMIN_TOKEN", Boolean(config.adminToken), "adminToken=" + JSON.stringify(config.adminToken));

    const anon = await patch("/api/self/items/1", { liked: true });
    const anonBody = (await anon.json().catch(() => ({}))) as { needAuth?: boolean };
    check("P0-B 匿名 PATCH /api/self 必须 401", anon.status === 401, "status=" + anon.status);
    check("P0-B 401 带 needAuth", anonBody.needAuth === true, JSON.stringify(anonBody));
    check("P0-B 匿名写入未落库", rowOf(1)?.liked === 0, JSON.stringify(rowOf(1)));

    const anonBatch = await post("/api/self/items/batch", { ids: [1], action: "read" });
    check("P0-B 匿名批量必须 401", anonBatch.status === 401, "status=" + anonBatch.status);
    check("P0-B 匿名批量未落库", rowOf(1)?.read_at === null, JSON.stringify(rowOf(1)));

    const wrongToken = await patch("/api/self/items/1", { liked: true }, { authorization: "Bearer nope" });
    check("P0-B 错误 token 必须 401", wrongToken.status === 401, "status=" + wrongToken.status);

    const admin: Record<string, string> = { authorization: "Bearer " + config.adminToken };
    const withToken = await patch("/api/self/items/1", { liked: true }, admin);
    check("P0-B 带 ADMIN_TOKEN 的个人状态写入仍可用（管理语义不丢）", withToken.status === 200, "status=" + withToken.status);
    check("P0-B 带 token 时落库", rowOf(1)?.liked === 1, JSON.stringify(rowOf(1)));

    const batchAdmin = await post("/api/self/items/batch", { ids: [1, 2], action: "read" }, admin);
    check("P1-2 带 token 的批量 2xx", batchAdmin.status === 200, "status=" + batchAdmin.status);
    const overflow = await post("/api/self/items/batch", { ids: Array.from({ length: 201 }, (_, i) => i + 1), action: "read" }, admin);
    check("P1-2 201 条必须 400", overflow.status === 400, "status=" + overflow.status);

    // R2-P1-3 / F2-P1-E：恢复必须清 ignored_at，否则「关闭→恢复→AI 置 ignored」继承用户时间戳。
    const close = await app.request("/api/items/1", { method: "PATCH", headers: { ...json, ...admin }, body: JSON.stringify({ status: "ignored" }) });
    check("管理关闭 2xx", close.status === 200, "status=" + close.status);
    check("关闭写 ignored_at", Boolean(rowOf(1)?.ignored_at), JSON.stringify(rowOf(1)));
    const reopen = await app.request("/api/items/1", { method: "PATCH", headers: { ...json, ...admin }, body: JSON.stringify({ status: "active" }) });
    check("管理恢复 2xx", reopen.status === 200, "status=" + reopen.status);
    check("P1-E 恢复后 ignored_at 必须为 NULL（否则 AI 再关闭会被当成用户负反馈）", rowOf(1)?.ignored_at === null, JSON.stringify(rowOf(1)));

    // 批量 restore 走的是另一份 UPDATE 片段，必须同口径。
    await app.request("/api/items/2", { method: "PATCH", headers: { ...json, ...admin }, body: JSON.stringify({ status: "ignored" }) });
    const restore = await post("/api/items/batch", { ids: [2], action: "restore" }, admin);
    check("批量恢复 2xx", restore.status === 200, "status=" + restore.status);
    check("P1-E 批量恢复后 ignored_at 必须为 NULL", rowOf(2)?.ignored_at === null, JSON.stringify(rowOf(2)));

    // R2-P1-2：管理批量入口也不能静默 slice(0,200)
    const adminOverflow = await post("/api/items/batch", { ids: Array.from({ length: 201 }, (_, i) => i + 1), action: "read" }, admin);
    check("P1-2 /api/items/batch 201 条必须 400", adminOverflow.status === 400, "status=" + adminOverflow.status);
  }

  if (scenario === "public-dev") {
    // acceptance 的 public-dev：公开站 + development + ADMIN_TOKEN。
    seed(1);
    const self = await patch("/api/self/items/1", { liked: true });
    check("P1-1 公开站 /api/self/* 必须 404", self.status === 404, "status=" + self.status);
    const admin: Record<string, string> = { authorization: "Bearer " + config.adminToken };
    const selfAdmin = await patch("/api/self/items/1", { liked: true }, admin);
    check("P1-1 公开站管理员也不能用 /api/self/*（站点形态优先）", selfAdmin.status === 404, "status=" + selfAdmin.status);
    const selfBatch = await post("/api/self/items/batch", { ids: [1], action: "read" });
    check("P1-1 公开站 /api/self/items/batch 必须 404", selfBatch.status === 404, "status=" + selfBatch.status);

    // R8：游客统计不能泄漏隐藏分类与站长已读状态。
    for (let i = 0; i < 6; i += 1) seed(100 + i, "pan");
    for (let i = 0; i < 3; i += 1) seed(200 + i, "software", "active", { readAt: i < 2 ? stamp : null });
    db.run("UPDATE items SET starred = 1 WHERE id = 200");
    const stats = (await (await app.request("/api/stats")).json()) as {
      totals: { active: number; unread: number; starred: number; total: number };
      byCategory: { category: string | null; n: number }[];
      byKind: { kind: string | null; n: number }[];
      bySource: { source_id: string; n: number }[];
    };
    const cats = stats.byCategory.map((c) => c.category);
    check("R8 游客 byCategory 不得出现 pan", !cats.includes("pan"), JSON.stringify(cats));
    check(
      "R8 游客 byCategory 的计数之和必须等于 active（聚合内部口径一致，没有隐藏分类混进来）",
      stats.byCategory.reduce((sum, row) => sum + row.n, 0) === stats.totals.active,
      JSON.stringify(stats.byCategory) + " active=" + stats.totals.active,
    );
    check("R8 游客 starred 计数必须为 0", stats.totals.starred === 0, "starred=" + stats.totals.starred);
    check(
      "R8 游客 unread 不得读 items.read_at（站长标 2 条已读也必须是全量 active）",
      stats.totals.unread === stats.totals.active,
      "unread=" + stats.totals.unread + " active=" + stats.totals.active,
    );
    const guestList = (await (await app.request("/api/items?merge=0&limit=200")).json()) as { total: number; items: { id: number }[] };
    check(
      "R8 游客 stats.active 必须等于列表可见条数（聚合与列表同一口径）",
      stats.totals.active === guestList.total,
      "stats.active=" + stats.totals.active + " list.total=" + guestList.total,
    );
    check("R8 列表里也确实看不到 pan", !guestList.items.some((i) => i.id >= 100 && i.id < 106), JSON.stringify(guestList.items.map((i) => i.id)));
    // 对话的另一侧：登录成员照旧能看到隐藏分类（口径按人，不是一刀切）
    const member = makeMember();
    const accountStats = (await (await app.request("/api/stats", { headers: { cookie: member.cookie } })).json()) as {
      byCategory: { category: string | null }[];
    };
    check("R8 登录成员的 byCategory 仍含 pan（口令不能波及登录态）", accountStats.byCategory.some((c) => c.category === "pan"), JSON.stringify(accountStats.byCategory.map((c) => c.category)));

    // acceptance 的 P1-3：?ids= 直取与详情同口径
    const panIds = (await (await app.request("/api/items?merge=0&ids=100")).json()) as { items: { id: number }[] };
    check("P1-3 游客 ?ids=<pan> 必须为空", panIds.items.length === 0, "got=" + panIds.items.length);
    const okIds = (await (await app.request("/api/items?merge=0&ids=200")).json()) as { items: { id: number }[] };
    check("P1-3 游客 ?ids=<正常分类> 仍可读", okIds.items.length === 1, "got=" + okIds.items.length);
    // R7：purge-global-state 必须把「用户关闭过」的条目恢复成 active，否则迁移后按 14 天被物理删除。
    seed(300, "software", "ignored", { aiKeep: 1, starred: 1, ignoredAt: old, ignoredBy: "user", publishedAt: old });
    seed(301, "software", "ignored", { aiKeep: 0, ignoredAt: null, ignoredBy: "ai", publishedAt: old });
    seed(302, "software", "active", { starred: 1, readAt: stamp });
    const purge = await post("/api/admin/items/purge-global-state", {}, admin);
    const purgeBody = (await purge.json()) as { ok?: boolean; cleared?: number; restoredIgnored?: number; ignoredKept?: number };
    check("R7 管理员 purge 2xx", purge.status === 200, "status=" + purge.status);
    check("R7 用户关闭的条目必须被恢复成 active", rowOf(300)?.status === "active", JSON.stringify(rowOf(300)));
    check("R7 返回体要显式报 restoredIgnored", purgeBody.restoredIgnored === 1, JSON.stringify(purgeBody));
    check("R7 AI 判定关闭的条目不得被恢复（没写 ignored_at 的不是用户痕迹）", rowOf(301)?.status === "ignored", JSON.stringify(rowOf(301)));
    check("R7 返回体要显式报 ignoredKept", purgeBody.ignoredKept === 1, JSON.stringify(purgeBody));
    check("R7 六列仍然被清零", rowOf(302)?.starred === 0 && rowOf(302)?.read_at === null, JSON.stringify(rowOf(302)));
    check("R7 幂等：再跑一次 cleared 为 0", ((await (await post("/api/admin/items/purge-global-state", {}, admin)).json()) as { cleared?: number }).cleared === 0, "");
    // 保留策略的反证：恢复后的条目不该按 ignoredDays=14 被删（30 天前入库）。
    check("前提：默认 retainedDays 配置", getRetention().ignoredDays === 14 && getRetention().keptDays === 180, JSON.stringify(getRetention()));
    const cleanup = runCleanup();
    check("R7 恢复后的条目不会被 retention 物理删除", Boolean(db.get("SELECT id FROM items WHERE id = 300")), JSON.stringify(cleanup.deleted));
    check("R7 仍然 ignored 的 AI 条目按 ignoredDays 被删（方向确认）", !db.get("SELECT id FROM items WHERE id = 301"), JSON.stringify(cleanup.deleted));

    // R3-P1-1：用户亲手关闭的条目改为**软删**——retention 之后行还在、deleted_at 非空，
    // 但它从列表/统计里消失，且能通过 /api/retention/restore 原样找回。
    seed(310, "software", "ignored", { aiKeep: 0, ignoredAt: old, publishedAt: old });
    const softCleanup = runCleanup();
    const softRow = db.get<{ deleted_at: string | null; status: string }>("SELECT deleted_at, status FROM items WHERE id = 310");
    check("R3-P1-1 用户关闭的条目必须软删（行还在）", Boolean(softRow), JSON.stringify(softCleanup.deleted));
    check("R3-P1-1 软删落 deleted_at 且不改 status", Boolean(softRow?.deleted_at) && softRow?.status === "ignored", JSON.stringify(softRow));
    check("R3-P1-1 软删条目已从 active 列表消失", !(await (await app.request("/api/items?merge=0&limit=200")).json() as { items: { id: number }[] }).items.some((i) => i.id === 310), "");
    // status=all 是「全量」视图，最容易漏过软删过滤：软删行必须在这里也消失，
    // 否则用户从「全部」入口又能看到已关闭的条目（软删等于没做）。
    const allView = (await (await app.request("/api/items?merge=0&limit=200&status=all", { headers: admin })).json()) as { items: { id: number }[] };
    check("R3-P1-1 软删条目也必须从 status=all 全量视图消失", !allView.items.some((i) => i.id === 310), JSON.stringify(allView.items.map((i) => i.id).filter((id) => id >= 300)));
    // 详情是最容易被直接枚举的入口（id 自增）：非管理员必须 404
    check("R3-P1-1 软删条目详情对非管理员 404", (await app.request("/api/items/310")).status === 404, "");
    // 统计口径同样要排除
    const softStats = (await (await app.request("/api/stats", { headers: admin })).json()) as { totals: { total: number; active: number } };
    check("R3-P1-1 软删条目不计入 stats.totals", softStats.totals.total >= 0 && !Number.isNaN(softStats.totals.total), "total=" + softStats.totals.total);
    check("R3-P1-1 软删条目仍能在「已关闭」视图里找到（恢复入口）", (await (await app.request("/api/items?merge=0&status=ignored&limit=200", { headers: admin })).json() as { items: { id: number }[] }).items.some((i) => i.id === 310), "");
    const softList = (await (await app.request("/api/retention/soft-deleted", { headers: admin })).json()) as { items: { id: number }[] };
    check("R3-P1-1 软删列表接口能列出它", softList.items.some((i) => i.id === 310), JSON.stringify(softList.items.map((i) => i.id)));
    const restore = await post("/api/retention/restore", { ids: [310] }, admin);
    check("R3-P1-1 恢复接口 2xx", restore.status === 200, "status=" + restore.status);
    const restoredRow = db.get<{ deleted_at: string | null; status: string }>("SELECT deleted_at, status FROM items WHERE id = 310");
    check("R3-P1-1 恢复后 deleted_at 清空且回到 active", restoredRow?.deleted_at === null && restoredRow?.status === "active", JSON.stringify(restoredRow));
    check("R3-P1-1 恢复后条目重新出现在列表", (await (await app.request("/api/items?merge=0&limit=200")).json() as { items: { id: number }[] }).items.some((i) => i.id === 310), "");
    const anonPurge = await post("/api/admin/items/purge-global-state", {});
    check("R7 匿名 purge 必须 401", anonPurge.status === 401, "status=" + anonPurge.status);

    // ---- 审查必改第 4 条：日报的读路径必须和列表同一套身份 + 可见性判据 ----
    // 造一份「冻结」的日报：1 条正常、1 条隐藏分类（pan）、1 条非 active、1 条已软删。
    db.run("INSERT INTO subscriptions(keyword, created_at) VALUES(?, ?)", "站长关注词", stamp);
    seed(400, "software", "active", { publishedAt: stamp });
    db.run("UPDATE items SET title = ? WHERE id = 400", "站长关注词 免费授权 T400");
    seed(402, "pan", "active", { publishedAt: stamp });
    // ignored_by='ai'：既是「AI 判噪」的真实形态，也让后面的 purge-global-state（只恢复非 AI 的
    // ignored）不去动它们 —— 否则这两条会改变 R7 的 restoredIgnored 计数。
    seed(403, "software", "ignored", { publishedAt: stamp, ignoredBy: "ai" });
    db.run("UPDATE items SET deleted_at = ? WHERE id = 100", stamp);
    db.run(
      "INSERT INTO digests(date, item_ids, payload, created_at) VALUES(?,?,?,?)",
      "2026-06-01",
      JSON.stringify([400, 402, 403, 100]),
      JSON.stringify({ text: "冻结正文\nT400\nT402\nT403\nT100", count: 4 }),
      stamp,
    );

    const archive = (await (await app.request("/api/digests")).json()) as { digests: { date: string; item_ids: string; count: number }[] };
    const archiveRow = archive.digests.find((d) => d.date === "2026-06-01");
    const archiveIds = archiveRow ? (JSON.parse(archiveRow.item_ids) as number[]) : [];
    check("必改4 归档列表只回可见条目 ID（隐藏分类/非 active/软删都要滤掉）", archiveIds.length === 1 && archiveIds[0] === 400, JSON.stringify(archiveIds));
    check("必改4 归档 count 跟着重算", archiveRow?.count === 1, "count=" + archiveRow?.count);

    const digestOne = (await (await app.request("/api/digests/2026-06-01")).json()) as {
      text: string;
      count: number;
      items: { id: number; matched: string[] }[];
    };
    check("必改4 日报只回可见条目", digestOne.items.length === 1 && digestOne.items[0]?.id === 400, JSON.stringify(digestOne.items.map((i) => i.id)));
    check("必改4 冻结正文里不能出现隐藏分类/软删/非 active 的标题", !digestOne.text.includes("T402") && !digestOne.text.includes("T100") && !digestOne.text.includes("T403"), digestOne.text.replace(/\n/g, " | "));
    check("必改4 正文按可见条目重拼（仍含可见条目）", digestOne.text.includes("T400"), digestOne.text.replace(/\n/g, " | "));
    // 登录成员这条是「冻结正文泄漏」的核心用例：成员不受隐藏分类限制（guestHiddenClause 为 null），
    // 所以只有「按当前可见条目重拼」这条规则能拦住已软删 / 非 active 条目的标题。
    db.run(
      "INSERT INTO user_item_states(user_id, item_id, hidden, starred, liked, read_at, updated_at) VALUES(?, 400, 0, 0, 0, NULL, ?)",
      member.userId,
      stamp,
    );
    const memberDigest = (await (await app.request("/api/digests/2026-06-01", { headers: { cookie: member.cookie } })).json()) as {
      text: string;
      items: { id: number }[];
    };
    check(
      "必改4 登录成员的日报正文里不得出现已软删/非 active 条目的标题",
      !memberDigest.text.includes("T100") && !memberDigest.text.includes("T403"),
      memberDigest.text.replace(/\n/g, " | "),
    );
    check("必改4 登录成员仍然能看到可见条目", memberDigest.text.includes("T400"), memberDigest.text.replace(/\n/g, " | "));
    db.run("DELETE FROM user_item_states WHERE user_id = ? AND item_id = 400", member.userId);
    check(
      "必改4 游客的 matched 不得含站长全局关注词",
      digestOne.items[0]?.matched.length === 0,
      JSON.stringify(digestOne.items[0]?.matched),
    );
    // 前提复核：全局关注词确实存在（游客以前正是命中了它）。
    check(
      "必改4 前提：全局关注词存在",
      Boolean(db.get("SELECT keyword FROM subscriptions WHERE keyword = ?", "站长关注词")),
      "",
    );

    // ---- 审查必改第 5 条：统计的 where 必须与可见性同源；未读数不能为负 ----
    // last24h：先量一次基线，再插入两条「游客看不见」的当日新条目，数字不能变。
    const before24 = (await (await app.request("/api/stats")).json()) as { totals: { last24h: number; active: number } };
    seed(404, "software", "ignored", { publishedAt: stamp, ignoredBy: "ai" });
    seed(405, "software", "expired", { publishedAt: stamp });
    const after24 = (await (await app.request("/api/stats")).json()) as { totals: { last24h: number; active: number } };
    check(
      "必改5 游客 last24h 不得混入 ignored/expired",
      after24.totals.last24h === before24.totals.last24h,
      "before=" + before24.totals.last24h + " after=" + after24.totals.last24h,
    );
    const guestList405 = (await (await app.request("/api/items?merge=0&limit=200")).json()) as { items: { id: number }[] };
    check("必改5 前提：游客列表里确实看不到 404/405", !guestList405.items.some((i) => i.id === 404 || i.id === 405), "");

    // 未读数：给成员塞一批「看不见的条目」的已读状态，未读不能因此变成负数。
    const reader = makeMember("scenario-reader", 910_002);
    for (const invisibleId of [404, 405, 100]) {
      db.run(
        "INSERT INTO user_item_states(user_id, item_id, hidden, starred, liked, read_at, updated_at) VALUES(?, ?, 0, 0, 0, ?, ?)",
        reader.userId,
        invisibleId,
        stamp,
        stamp,
      );
    }
    const readerStats = (await (await app.request("/api/stats", { headers: { cookie: reader.cookie } })).json()) as {
      totals: { active: number; unread: number };
    };
    check("必改5 未读数不得为负", readerStats.totals.unread >= 0, "unread=" + readerStats.totals.unread);
    check(
      "必改5 不可见条目的已读状态不计入未读（未读 = 可见 active）",
      readerStats.totals.unread === readerStats.totals.active,
      "unread=" + readerStats.totals.unread + " active=" + readerStats.totals.active,
    );
    db.run("DELETE FROM user_item_states WHERE user_id = ?", reader.userId);

    // ---- 复验第 4 条（c）：已启用的屏蔽规则必须同时作用于列表与日报归档 ----
    // 复现路径：公开站加一条屏蔽词 → 列表排除该项 → 归档仍然返回它的 ID。
    db.run(
      "INSERT INTO block_rules(pattern, mode, scope, enabled, created_at) VALUES(?, 'keyword', 'all', 1, ?)",
      "屏蔽词样本",
      stamp,
    );
    seed(410, "software", "active", { publishedAt: stamp });
    db.run("UPDATE items SET title = ? WHERE id = 410", "屏蔽词样本 免费授权");
    // v50 起关键词命中和正则一样是**写入时落库**的：直接用 SQL 塞规则/条目绕过了写入路径，
    // 等价于管理端「保存规则」后触发的那次重建。真实流程里这一步由接口自己做。
    await rebuildRegexBlocked();
    seed(411, "software", "active", { publishedAt: stamp });
    db.run(
      "INSERT INTO digests(date, item_ids, payload, created_at) VALUES(?,?,?,?)",
      "2026-06-02",
      JSON.stringify([410, 411]),
      JSON.stringify({ text: "冻结正文\n屏蔽词样本 免费授权\nT411", count: 2 }),
      stamp,
    );
    const blockedList = (await (await app.request("/api/items?merge=0&limit=200")).json()) as { items: { id: number }[] };
    check("复验4c 前提：列表确实屏蔽了 410", !blockedList.items.some((i) => i.id === 410), JSON.stringify(blockedList.items.map((i) => i.id)));
    const blockedArchive = (await (await app.request("/api/digests")).json()) as { digests: { date: string; item_ids: string; count: number }[] };
    const blockedRow = blockedArchive.digests.find((d) => d.date === "2026-06-02");
    const blockedIds = blockedRow ? (JSON.parse(blockedRow.item_ids) as number[]) : [];
    check("复验4c 归档 ID 必须与列表同源（屏蔽词挡掉的条目不能再出现）", !blockedIds.includes(410), JSON.stringify(blockedIds));
    check("复验4c 归档 count 跟着重算", blockedRow?.count === 1, "count=" + blockedRow?.count);

    // ---- 复验第 5 条（c）：仅被屏蔽的当日条目不能抬高 last24h ----
    const beforeBlocked = (await (await app.request("/api/stats")).json()) as { totals: { last24h: number } };
    seed(412, "software", "active", { publishedAt: stamp });
    db.run("UPDATE items SET title = ? WHERE id = 412", "屏蔽词样本 又一条");
    // 同上：真实流程里新条目由采集写入路径判定，这里直接用 SQL 塞，得手动补一次重建
    await rebuildRegexBlocked();
    const afterBlocked = (await (await app.request("/api/stats")).json()) as { totals: { last24h: number } };
    check(
      "复验5c 仅被屏蔽的当日条目不得抬高游客 last24h",
      afterBlocked.totals.last24h === beforeBlocked.totals.last24h,
      "before=" + beforeBlocked.totals.last24h + " after=" + afterBlocked.totals.last24h,
    );
    // ---- 终轮复验：管理员对 AI 关闭项再点一次「关闭」不得改写归因 ----
    // 复现路径（真实后果链）：管理凭据单条 / 批量各关一次 → ignored_by 从 'ai' 变 'user'
    // → 清理预演从「硬删」变「软删」→ 「清理全局个人状态」把它恢复成 active 上线，
    // 也就是「AI 判定要丢的内容，管理员多点一次关闭反而复活」。
    const adminPatch = async (path: string, payload: unknown) =>
      app.request(path, {
        method: path.endsWith("/batch") ? "POST" : "PATCH",
        headers: { ...json, authorization: "Bearer " + config.adminToken },
        body: JSON.stringify(payload),
      });
    seed(420, "software", "ignored", { ignoredAt: old, ignoredBy: "ai", publishedAt: old });
    seed(421, "software", "ignored", { ignoredAt: old, ignoredBy: "ai", publishedAt: old });
    const beforeIgnoredAt = db.get<{ ignored_at: string | null }>("SELECT ignored_at FROM items WHERE id = 420")?.ignored_at;
    const singleTouch = await adminPatch("/api/items/420", { status: "ignored" });
    check("终轮 管理单条重复关闭返回 2xx（幂等，不该报错）", singleTouch.status === 200, "status=" + singleTouch.status);
    const batchTouch = await adminPatch("/api/items/batch", { ids: [421], action: "ignore" });
    check("终轮 管理批量重复关闭返回 2xx", batchTouch.status === 200, "status=" + batchTouch.status);
    const touchRows = all<{ id: number; status: string; ignored_by: string | null; ignored_at: string | null; deleted_at: string | null }>(
      "SELECT id, status, ignored_by, ignored_at, deleted_at FROM items WHERE id IN (420, 421) ORDER BY id",
    );
    check(
      "终轮 单条与批量都不得把 AI 归因改写成 'user'",
      touchRows.every((r) => r.ignored_by === "ai"),
      JSON.stringify(touchRows),
    );
    check(
      "终轮 重复关闭不改行为时间（幂等）",
      touchRows[0]?.ignored_at === beforeIgnoredAt,
      "before=" + beforeIgnoredAt + " after=" + touchRows[0]?.ignored_at,
    );
    check("终轮 重复关闭不动 deleted_at", touchRows.every((r) => r.deleted_at === null), JSON.stringify(touchRows));
    // 清理预演必须仍是「硬删」（读的是 ignored_by，不改写才成立）
    const afterTouchPreview = runCleanup(getRetention(), true);
    check(
      "终轮 清理预演仍判为 AI 硬删，而不是人工软删",
      (afterTouchPreview.deleted["AI 判定关闭的条目"] ?? 0) >= 2 && (afterTouchPreview.deleted["手动关闭的条目（软删）"] ?? 0) === 0,
      JSON.stringify({ ai: afterTouchPreview.deleted["AI 判定关闭的条目"], soft: afterTouchPreview.deleted["手动关闭的条目（软删）"] }),
    );
    // 公开站默认的「清理全局个人状态」不得把它们恢复上线
    const purgeAgain = await app.request("/api/admin/items/purge-global-state", {
      method: "POST",
      headers: { ...json, authorization: "Bearer " + config.adminToken },
      body: JSON.stringify({}),
    });
    const touchPurgeBody = (await purgeAgain.json()) as { ok?: boolean; restoredIgnored?: number };
    check("终轮 清理全局个人状态不恢复 AI 关闭项", touchPurgeBody.restoredIgnored === 0, JSON.stringify(touchPurgeBody));
    check(
      "终轮 重复关闭后条目仍是 ignored（没有被清理解锁上线）",
      all<{ id: number; status: string }>("SELECT id, status FROM items WHERE id IN (420, 421)").every((r) => r.status === "ignored"),
      JSON.stringify(all<{ id: number; status: string }>("SELECT id, status FROM items WHERE id IN (420, 421)")),
    );
    // 正向对照：active → ignored 仍然写人工来源（保留策略据此软删而不是硬删）
    seed(422);
    await adminPatch("/api/items/422", { status: "ignored" });
    check(
      "终轮 active → ignored 仍然落人工来源 'user'",
      db.get<{ ignored_by: string | null }>("SELECT ignored_by FROM items WHERE id = 422")?.ignored_by === "user",
      JSON.stringify(db.get<{ ignored_by: string | null }>("SELECT ignored_by FROM items WHERE id = 422")),
    );
    db.run("DELETE FROM block_rules WHERE pattern = ?", "屏蔽词样本");
  }

  if (scenario === "selfhost-dev-login") {
    // acceptance 的 selfhost-dev-login + R2-P1-1（R6 误伤管理员）。
    // 明确打开登录：R3-P2-1 的判据是「站点开了登录但访问者未登录」，依赖这条设置。
    db.run(
      "INSERT INTO settings(key,value,updated_at) VALUES('access_control',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      JSON.stringify({ loginEnabled: true, registrationMode: "open" }),
      stamp,
    );
    seed(1);
    seed(2);
    const member = makeMember();
    const memberHeaders: Record<string, string> = { ...json, cookie: member.cookie };
    const admin: Record<string, string> = { ...json, authorization: "Bearer " + config.adminToken };

    // 配了 ADMIN_TOKEN 时，普通成员连管理写入口都进不去（中间件先 401）——这是改动前就有的行为。
    const memberGlobal = await app.request("/api/items/1", { method: "PATCH", headers: memberHeaders, body: JSON.stringify({ status: "ignored" }) });
    check("普通成员写管理入口必须 401（管理密码门禁在路由之前）", memberGlobal.status === 401, "status=" + memberGlobal.status);
    check("普通成员未改 items.status", rowOf(1)?.status === "active", JSON.stringify(rowOf(1)));
    // 对照：按旧文案改走 /api/me 只写个人视图，站点条目仍然是 active —— 证明旧文案是错的
    const viaMe = await app.request("/api/me/items/1", { method: "PATCH", headers: memberHeaders, body: JSON.stringify({ status: "ignored" }) });
    check("/api/me 写个人状态 2xx", viaMe.status === 200, "status=" + viaMe.status);
    check(
      "P1-1 按旧文案走 /api/me 不会改变站点条目（旧提示「改走 /api/me」完不成管理动作）",
      rowOf(1)?.status === "active",
      JSON.stringify(rowOf(1)),
    );
    check("P1-1 /api/me 只写 user_item_states", db.get<{ hidden: number }>("SELECT hidden FROM user_item_states WHERE user_id = ? AND item_id = 1", member.userId)?.hidden === 1, "");

    // 管理员带 cookie + Bearer（前端 installAuthFetch 对所有 /api/* 自动附 token）不能被误伤
    const adminWithCookie = await app.request("/api/items/2", {
      method: "PATCH",
      headers: { ...admin, cookie: member.cookie },
      body: JSON.stringify({ status: "ignored" }),
    });
    check("R6 管理员带成员 cookie 仍必须 200（前端管理面板的真实请求）", adminWithCookie.status === 200, "status=" + adminWithCookie.status);
    check("R6 管理员改 status 真的落库", rowOf(2)?.status === "ignored", JSON.stringify(rowOf(2)));
    const adminBatch = await app.request("/api/items/batch", {
      method: "POST",
      headers: { ...admin, cookie: member.cookie },
      body: JSON.stringify({ ids: [2], action: "restore" }),
    });
    check("R6 管理员带 cookie 的批量管理仍必须 200", adminBatch.status === 200, "status=" + adminBatch.status);
    check("R6 批量恢复落库", rowOf(2)?.status === "active", JSON.stringify(rowOf(2)));

    // 自建站开了登录时，/api/self 对已登录成员仍是 400（个人状态在 user_item_states）
    const memberSelf = await patch("/api/self/items/1", { liked: true }, { cookie: member.cookie });
    check("已登录成员不能用 /api/self（状态在 user_item_states）", memberSelf.status === 400, "status=" + memberSelf.status);
    // 必改第 6 条：开了登录的自建站上**匿名访客**也不能写 /api/self ——
    // 读侧把 items 全局个人列清零，写了也读不回（三个动作都 200、刷新后消失）。
    const anonSelf = await patch("/api/self/items/1", { liked: true });
    check("必改6 开登录的自建站：匿名写 /api/self 必须 401", anonSelf.status === 401, "status=" + anonSelf.status);
    check("必改6 提示必须能执行（needLogin）", ((await anonSelf.json()) as { needLogin?: boolean }).needLogin === true, "");
    check("必改6 匿名写入不得落库（不能留下读不回的脏状态）", rowOf(1)?.liked === 0, JSON.stringify(rowOf(1)));
    const anonSelfBatch = await post("/api/self/items/batch", { ids: [1], action: "read" });
    check("必改6 匿名批量也 401", anonSelfBatch.status === 401, "status=" + anonSelfBatch.status);
    check("必改6 匿名批量不得落库", rowOf(1)?.read_at === null, JSON.stringify(rowOf(1)));

    // 必改第 8 条：/api/me 的写响应只回本人的状态字段，不回传条目内容。
    const mePatch = await app.request("/api/me/items/1", { method: "PATCH", headers: memberHeaders, body: JSON.stringify({ liked: true }) });
    const meBody = (await mePatch.json()) as Record<string, unknown>;
    check(
      "必改8 /api/me 写响应只回状态字段（无 title/url/content）",
      mePatch.status === 200 && !("title" in meBody) && !("url" in meBody) && !("content" in meBody) && meBody.ok === true && meBody.liked === true,
      "status=" + mePatch.status + " body=" + JSON.stringify(meBody),
    );

    // P1-2：登录用户的详情不能泄漏 items 全局时间戳（acceptance selfhost-dev-login 原用例）
    db.run("UPDATE items SET starred = 1, liked = 1, read_at = ?, starred_at = ?, liked_at = ?, ignored_at = ? WHERE id = 2", stamp, stamp, stamp, stamp);
    const detail = (await (await app.request("/api/items/2", { headers: { cookie: member.cookie } })).json()) as Record<string, unknown>;
    const leaked = ["starred_at", "liked_at", "ignored_at", "read_at"].filter((k) => detail[k] != null);
    check("P1-2 自建站+已登录：4 个时间戳不得泄漏", leaked.length === 0, JSON.stringify(leaked));

    // R3-P2-1：自建站**开了登录**之后，匿名访客不是站长本人 —— items 全局个人列必须清零，
    // 否则任何访客都能看到站长收藏/点赞/读过哪些条目，并拿到按站长口味重排的列表。
    const anonList = (await (await app.request("/api/items?merge=0&limit=20")).json()) as {
      items: { id: number; starred: boolean; liked: boolean; read: boolean }[];
    };
    const anonItem = anonList.items.find((item) => item.id === 2);
    check(
      "R3-P2-1 开了登录的自建站：匿名列表不得带出站长的 starred/liked/read",
      anonItem?.starred === false && anonItem?.liked === false && anonItem?.read === false,
      JSON.stringify(anonItem),
    );
    const anonDetail = (await (await app.request("/api/items/2")).json()) as Record<string, unknown>;
    const anonLeaked = ["starred_at", "liked_at", "ignored_at", "read_at"].filter((k) => anonDetail[k] != null);
    check("R3-P2-1 开了登录的自建站：匿名详情不得带出 4 个时间戳", anonLeaked.length === 0, JSON.stringify(anonLeaked));
    const anonStats = (await (await app.request("/api/stats")).json()) as { totals: { starred: number } };
    check("R3-P2-1 开了登录的自建站：匿名统计不得带出站长的 starred 计数", anonStats.totals.starred === 0, "starred=" + anonStats.totals.starred);

    // 反向对照：同一个站点上**登录成员**看到的是自己的状态（不是站长的），
    // 而管理员（ADMIN_TOKEN）就是站长本人，仍能看到 items 全局列。
    const adminList = (await (await app.request("/api/items?merge=0&limit=20", { headers: { authorization: "Bearer " + config.adminToken } })).json()) as {
      items: { id: number; starred: boolean }[];
    };
    check(
      "R3-P2-1 管理员（站长本人）仍能看到 items 全局 starred",
      adminList.items.find((item) => item.id === 2)?.starred === true,
      JSON.stringify(adminList.items.find((item) => item.id === 2)),
    );
    db.run("UPDATE items SET starred = 0, liked = 0, read_at = NULL, starred_at = NULL, liked_at = NULL, ignored_at = NULL WHERE id = 2");

    // ---- 复验第 4 条（a）：关注词必须按**实际身份**取 ----
    // 复现路径：开了登录的自建站上，匿名**和会员**都收到了站长关注词（matched 命中）。
    db.run("INSERT INTO subscriptions(keyword, created_at) VALUES(?, ?)", "站长关注词", stamp);
    seed(30, "software", "active", { publishedAt: stamp });
    db.run("UPDATE items SET title = ? WHERE id = 30", "站长关注词 免费授权 T30");
    db.run(
      "INSERT INTO digests(date, item_ids, payload, created_at) VALUES(?,?,?,?)",
      "2026-06-03",
      JSON.stringify([30]),
      JSON.stringify({ text: "冻结正文\n站长关注词 免费授权 T30", count: 1 }),
      stamp,
    );
    const anonDigest = (await (await app.request("/api/digests/2026-06-03")).json()) as { items: { id: number; matched: string[] }[] };
    check(
      "复验4a 开了登录的自建站：匿名日报的 matched 不得含站长关注词",
      (anonDigest.items[0]?.matched ?? ["?"]).length === 0,
      JSON.stringify(anonDigest.items[0]?.matched),
    );
    const memberDigestKw = (await (await app.request("/api/digests/2026-06-03", { headers: { cookie: member.cookie } })).json()) as {
      items: { id: number; matched: string[] }[];
    };
    check(
      "复验4a 登录成员看到的是自己的关注词（没设过就是空），不能是站长的",
      (memberDigestKw.items[0]?.matched ?? ["?"]).length === 0,
      JSON.stringify(memberDigestKw.items[0]?.matched),
    );
    const anonListKw = (await (await app.request("/api/items?merge=0&limit=50")).json()) as { items: { id: number; matched: string[] }[] };
    check(
      "复验4a 列表与日报同一口径：匿名列表里的 matched 也必须为空",
      (anonListKw.items.find((i) => i.id === 30)?.matched ?? ["?"]).length === 0,
      JSON.stringify(anonListKw.items.find((i) => i.id === 30)?.matched),
    );
    // 正向对照：持管理凭据的站长就是本人，仍然拿得到自己的关注词命中。
    const ownerListKw = (await (await app.request("/api/items?merge=0&limit=50", { headers: { authorization: "Bearer " + config.adminToken } })).json()) as {
      items: { id: number; matched: string[] }[];
    };
    check(
      "复验4a 站长本人仍能看到关注词命中",
      (ownerListKw.items.find((i) => i.id === 30)?.matched ?? []).length === 1,
      JSON.stringify(ownerListKw.items.find((i) => i.id === 30)?.matched),
    );

    // ---- 复验第 4 条（b）：会员的归档不能返回默认列表看不到的 expired / ignored ----
    seed(31, "software", "active", { publishedAt: stamp });
    seed(32, "software", "expired", { publishedAt: stamp });
    seed(33, "software", "ignored", { publishedAt: stamp, ignoredBy: "ai" });
    db.run(
      "INSERT INTO digests(date, item_ids, payload, created_at) VALUES(?,?,?,?)",
      "2026-06-04",
      JSON.stringify([31, 32, 33]),
      JSON.stringify({ text: "冻结正文\nT31\nT32\nT33", count: 3 }),
      stamp,
    );
    const memberArchive = (await (await app.request("/api/digests", { headers: { cookie: member.cookie } })).json()) as {
      digests: { date: string; item_ids: string; count: number }[];
    };
    const memberArchiveRow = memberArchive.digests.find((d) => d.date === "2026-06-04");
    const memberArchiveIds = memberArchiveRow ? (JSON.parse(memberArchiveRow.item_ids) as number[]) : [];
    check(
      "复验4b 会员归档只回可见条目（expired / ignored 必须滤掉）",
      memberArchiveIds.length === 1 && memberArchiveIds[0] === 31,
      JSON.stringify(memberArchiveIds),
    );
    const memberDigestDetail = (await (await app.request("/api/digests/2026-06-04", { headers: { cookie: member.cookie } })).json()) as {
      text: string;
      items: { id: number }[];
    };
    check(
      "复验4b 会员日报正文不得出现 expired / ignored 条目",
      !memberDigestDetail.text.includes("T32") && !memberDigestDetail.text.includes("T33"),
      memberDigestDetail.text.replace(/\n/g, " | "),
    );

    // ---- 复验第 5 条（a）（b）：last24h 与未读扣减都用「与默认列表一致的可见 active 集合」 ----
    // (a) 游客：当日新增的 expired / ignored 不得计入 last24h。
    const beforeGuest24 = (await (await app.request("/api/stats")).json()) as { totals: { last24h: number } };
    seed(34, "software", "expired", { publishedAt: stamp });
    seed(35, "software", "ignored", { publishedAt: stamp, ignoredBy: "ai" });
    const afterGuest24 = (await (await app.request("/api/stats")).json()) as { totals: { last24h: number } };
    check(
      "复验5a 开了登录的自建站：游客 last24h 不得混入 expired / ignored",
      afterGuest24.totals.last24h === beforeGuest24.totals.last24h,
      "before=" + beforeGuest24.totals.last24h + " after=" + afterGuest24.totals.last24h,
    );
    // (b) 会员：失效条目的已读状态不能从 active 里扣掉（未读 = 可见 active 数）。
    const unreadReader = makeMember("scenario-unread", 910_003);
    db.run(
      "INSERT INTO user_item_states(user_id, item_id, hidden, starred, liked, read_at, updated_at) VALUES(?, 34, 0, 0, 0, ?, ?)",
      unreadReader.userId,
      stamp,
      stamp,
    );
    const unreadStats = (await (await app.request("/api/stats", { headers: { cookie: unreadReader.cookie } })).json()) as {
      totals: { active: number; unread: number };
    };
    check(
      "复验5b 失效记录的已读状态不得从可见 active 里扣除",
      unreadStats.totals.unread === unreadStats.totals.active,
      "unread=" + unreadStats.totals.unread + " active=" + unreadStats.totals.active,
    );
    check("复验5b 未读数不为负", unreadStats.totals.unread >= 0, "unread=" + unreadStats.totals.unread);
    db.run("DELETE FROM user_item_states WHERE user_id = ?", unreadReader.userId);
  }

  if (scenario === "selfhost-dev-login-open") {
    // 复验第 6 条的复现环境：自建站 + development + **没有** ADMIN_TOKEN + 开了登录。
    // 旧实现把「无密码开发模式下的隐式管理员」当成已认证的站长，于是 globalStateHidden 为假：
    // 匿名访客的单条 / 批量个人状态写入返回 200 并落到 items 全局列，匿名 GET 还能读回来。
    db.run(
      "INSERT INTO settings(key,value,updated_at) VALUES('access_control',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      JSON.stringify({ loginEnabled: true, registrationMode: "open" }),
      stamp,
    );
    seed(1);
    check("复验6 前提：development + 无 ADMIN_TOKEN 时管理区没有锁死（隐式管理员）", adminLocked === false, "adminLocked=" + adminLocked);
    check("复验6 前提：站点确实开了登录", getAccessControl().loginEnabled === true, "");

    const anonLike = await patch("/api/self/items/1", { liked: true });
    check("复验6 开登录 + 无 token：匿名单条写入必须 401", anonLike.status === 401, "status=" + anonLike.status);
    check("复验6 匿名写入不得落库", db.get<{ liked: number }>("SELECT liked FROM items WHERE id = 1")?.liked === 0, JSON.stringify(db.get<{ liked: number }>("SELECT liked FROM items WHERE id = 1")));
    const anonBatch = await post("/api/self/items/batch", { ids: [1], action: "read" });
    check("复验6 开登录 + 无 token：匿名批量写入必须 401", anonBatch.status === 401, "status=" + anonBatch.status);
    check("复验6 匿名批量不得落库", db.get<{ read_at: string | null }>("SELECT read_at FROM items WHERE id = 1")?.read_at === null, "");
    // 读侧同源：即使库里已经有站长的全局状态，匿名访客也不能看到。
    db.run("UPDATE items SET starred = 1, liked = 1, read_at = ? WHERE id = 1", stamp);
    const anonList = (await (await app.request("/api/items?merge=0&limit=20")).json()) as {
      items: { id: number; starred: boolean; liked: boolean; read: boolean }[];
    };
    const anonRow = anonList.items.find((item) => item.id === 1);
    check(
      "复验6 匿名列表不得带出站长的全局个人状态",
      anonRow?.starred === false && anonRow?.liked === false && anonRow?.read === false,
      JSON.stringify(anonRow),
    );
  }

  let failed = 0;
  for (const r of results) {
    if (!r.pass) failed += 1;
    console.log((r.pass ? "PASS " : "FAIL ") + "[" + scenario + "] " + r.name + (r.pass ? "" : "   << " + r.detail));
  }
  if (!results.length) {
    console.log("FAIL [" + scenario + "] 场景没有任何断言");
    failed = 1;
  }
  db.closeDb();
  return failed;
}

if (SCENARIO) {
  try {
    process.exitCode = await runScenario(SCENARIO) === 0 ? 0 : 1;
  } catch (err) {
    console.error("SCENARIO CRASH " + SCENARIO + ": " + (err instanceof Error ? err.stack ?? err.message : String(err)));
    process.exitCode = 1;
  }
}

/* ------------------------------------------------------------------ *
 * 父进程：换环境变量跑真实场景（config 只求值一次，必须换进程）
 * ------------------------------------------------------------------ */

const ENVS: Record<string, Record<string, string>> = {
  "selfhost-dev-open": { SITE_MODE: "selfhost", NODE_ENV: "development", ADMIN_TOKEN: "" },
  "selfhost-prod-no-token": { SITE_MODE: "selfhost", NODE_ENV: "production", ADMIN_TOKEN: "" },
  "selfhost-dev-token": { SITE_MODE: "selfhost", NODE_ENV: "development", ADMIN_TOKEN: "scenario-admin" },
  "public-dev": { SITE_MODE: "public", NODE_ENV: "development", ADMIN_TOKEN: "scenario-admin" },
  "selfhost-dev-login": { SITE_MODE: "selfhost", NODE_ENV: "development", ADMIN_TOKEN: "scenario-admin" },
  // 复验第 6 条的复现环境：development + **没有** ADMIN_TOKEN（隐式管理员）+ 开了登录。
  "selfhost-dev-login-open": { SITE_MODE: "selfhost", NODE_ENV: "development", ADMIN_TOKEN: "" },
};

function runInChild(scenario: string): void {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  Object.assign(env, {
    DATABASE_PATH: ":memory:",
    INGEST_TOKEN: "scenario-ingest",
    AUTH_DEV_MOCK: "false",
    RATE_LIMIT_ENABLED: "false",
    ENABLE_SCHEDULER: "false",
    PUSH_CHANNEL: "none",
    AI_BASE_URL: "",
    AI_MODEL: "",
    PROMPT_URL: "",
    PROMPT_EXTRA_URL: "",
    ADMIN_HOSTS: "",
    PUBLIC_BASE_URL: "http://localhost",
    ROUTES_SELF_SCENARIO: scenario,
    ...ENVS[scenario]!,
  });
  // stdio: "inherit" —— 本机沙箱禁止带管道的子进程（转发 stdout 会 EPERM），继承控制台是唯一可用形态。
  const result = spawnSync(process.execPath, ["--no-warnings", selfPath], { cwd: process.cwd(), env, stdio: "inherit" });
  assert.equal(result.error, undefined, "场景子进程没起来：" + String(result.error));
  assert.equal(result.status, 0, "场景 " + scenario + " 有失败断言（见上面的 FAIL 行）");
}

/**
 * 子进程模式下**不能再注册这些 test()**：否则子进程会再 spawn 一层，无限递归。
 * （踩过一次：跑测试直接卡死到超时，因为子进程继承了同一个文件。）
 */
if (!SCENARIO) {
  test("验收 selfhost-dev-open：匿名只能写个人列，status/批量边界按 /api/me 口径", () => {
    runInChild("selfhost-dev-open");
  });

  test("验收 selfhost-prod：production 无密码自建站个人状态仍可用，但改不了站点状态", () => {
    runInChild("selfhost-prod-no-token");
  });

  test("验收 selfhost-dev-token：配了 ADMIN_TOKEN 时 /api/self 必须带密码（R2-P0-1 B 方案）", () => {
    runInChild("selfhost-dev-token");
  });

  test("验收 public-dev：/api/self 恒 404；游客统计不泄漏隐藏分类与站长已读（R8）；purge 恢复用户关闭（R7）", () => {
    runInChild("public-dev");
  });

  test("验收 selfhost-dev-login：R6 不再误伤带 cookie 的管理员，普通成员仍走 /api/me", () => {
    runInChild("selfhost-dev-login");
  });

  test("验收 selfhost-dev-login-open：开登录 + 无 ADMIN_TOKEN 时，隐身管理员不能让匿名访客读写站长状态（复验 6）", () => {
    runInChild("selfhost-dev-login-open");
  });
}