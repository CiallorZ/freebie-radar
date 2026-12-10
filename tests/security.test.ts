import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";
import { spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
process.env.ADMIN_TOKEN = "test-admin-security";
process.env.INGEST_TOKEN = "test-ingest-security";
process.env.ADMIN_HOSTS = "localhost,admin.example";
process.env.NODE_ENV = "development";
process.env.AUTH_DEV_MOCK = "true";
process.env.RATE_LIMIT_ENABLED = "false";
process.env.TELEGRAM_PROXY = "";
process.env.PUBLIC_BASE_URL = "http://localhost";

const { migrate, run, get, closeDb } = await import("../src/server/db.ts");
const { registerApi } = await import("../src/server/routes.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");
const { WindowLimiter, registerSecurity } = await import("../src/server/security.ts");
const { validateWebhookUrl, isPublicAddress, resolveWebhookTarget } = await import("../src/server/webhook.ts");
const { saveUserPushConfig, getUserPushConfig, flushUserBatches, previewUserPush, userPushStats } = await import("../src/server/user-push.ts");
const { normalizeSettings, DEFAULT_SETTINGS } = await import("../src/server/push.ts");
const { safeRegex, compileRule } = await import("../src/server/enrich/blocklist.ts");

const app = new Hono();
const cookies: string[] = [];
const userIds: number[] = [];
const admin = { authorization: "Bearer test-admin-security" };
const stamp = new Date().toISOString();
const sent: string[] = [];
const originalFetch = globalThis.fetch;

before(async () => {
  migrate(); ensureSources(); registerApi(app);
  run("INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)", "access_control", JSON.stringify({ loginEnabled: true, registrationMode: "open" }), stamp);
  for (const preset of ["alice", "bob"]) {
    const response = await app.request("/api/auth/dev-login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ preset }) });
    assert.equal(response.status, 200);
    cookies.push(response.headers.get("set-cookie")!.split(";")[0]!);
    userIds.push(((await response.json()) as { user: { id: number } }).user.id);
  }
  for (const [id, title] of [[1, "免费领取软件永久许可证"], [2, "免费领取域名"]] as const) {
    run(`INSERT INTO items(id,source_id,external_id,url,url_key,title,title_key,category,kind,score,is_free,obtain,status,content,summary,first_seen_at,last_seen_at,published_at)
         VALUES(?,'test',?,'https://example.com/'||?,'example.com/'||?,?,?,'software','freebie',95,1,'free','active',?,?, ?,?,?)`,
      id, String(id), id, id, title, `title-${id}`, "正文".repeat(10000), "简短摘要", stamp, stamp, stamp);
  }
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(String((JSON.parse(String(init?.body)) as { chat_id: string }).chat_id));
    return new Response('{"ok":true}', { status: 200 });
  }) as typeof fetch;
});
after(() => { globalThis.fetch = originalFetch; closeDb(); });

test("管理鉴权：普通登录不能提权，管理 Host 不能被公开 Host 绕过", async () => {
  assert.equal((await app.request("/api/admin/access")).status, 401);
  assert.equal((await app.request("/api/admin/access", { headers: { cookie: cookies[0]! } })).status, 401);
  assert.equal((await app.request("/api/admin/access", { headers: admin })).status, 200);
  assert.equal((await app.request("http://public.example/api/admin/access", { headers: admin })).status, 403);
  const check = await (await app.request("/api/auth/check")).json() as { isAdmin: boolean };
  assert.equal(check.isAdmin, false);
  assert.equal((await app.request("/api/admin/items/1/classification", {
    method: "PATCH", headers: { cookie: cookies[0]!, "content-type": "application/json" }, body: '{"category":"course","kind":"info"}',
  })).status, 401);
  assert.equal("manualClassification" in ((await (await app.request("/api/items/1", { headers: { cookie: cookies[0]! } })).json()) as Record<string, unknown>), false);
});

test("生产和未声明开发环境下，模拟登录及无密码管理均 fail closed", (t) => {
  for (const mode of ["production", ""]) {
    const result = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e",
      "const c=await import('./src/server/config.ts');console.log(JSON.stringify({mock:c.devMockEnabled,locked:c.adminLocked}))"],
    { cwd: process.cwd(), env: { ...process.env, NODE_ENV: mode, SITE_MODE: "selfhost", ADMIN_TOKEN: "", AUTH_DEV_MOCK: "true" }, encoding: "utf8" });
    // 受限沙箱禁止带管道的子进程（EPERM）：这是环境限制，跳过而不是判失败。
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "EPERM") {
      t.skip("当前沙箱禁止带管道的子进程（EPERM），配置项端到端校验跳过");
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    const value = JSON.parse(result.stdout.trim()) as { mock: boolean; locked: boolean };
    assert.equal(value.mock, false);
    assert.equal(value.locked, mode === "production");
  }
});

test("模拟登录仅接受回环 Host", async () => {
  assert.equal((await app.request("http://public.example/api/auth/dev-login", { method: "POST" })).status, 403);
});

test("auto 模式仅配置 GitHub OAuth 也启用公开站隔离", (t) => {
  const result = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", "console.log((await import('./src/server/config.ts')).siteMode)"], {
    cwd: process.cwd(), env: { ...process.env, SITE_MODE: "auto", LINUXDO_CLIENT_ID: "", LINUXDO_CLIENT_SECRET: "", GITHUB_CLIENT_ID: "github-test-id", GITHUB_CLIENT_SECRET: "github-test-secret" }, encoding: "utf8",
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "EPERM") {
    t.skip("当前沙箱禁止带管道的子进程（EPERM），站点模式端到端校验跳过");
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "public");
});

test("Webhook：拦截特殊协议、凭据、IPv4/IPv6 内网及整数编码 IP", () => {
  for (const url of [
    "file:///etc/passwd", "http://user:pass@example.com", "http://localhost/",
    "http://127.0.0.1/", "http://2130706433/", "http://0x7f000001/", "http://169.254.169.254/",
    "http://10.0.0.1", "http://172.17.0.1", "http://192.168.1.1", "http://100.64.0.1",
    "http://[::1]", "http://[::ffff:127.0.0.1]", "http://[fc00::1]", "http://[fe80::1]", "https://example.com/#fragment",
  ]) assert.throws(() => validateWebhookUrl(url), Error, url);
  assert.equal(isPublicAddress("8.8.8.8"), true);
  assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
  assert.equal(isPublicAddress("2001:db8::1"), false);
  assert.equal(validateWebhookUrl("https://example.com/hook").hostname, "example.com");
});

test("Webhook：DNS 任一记录为内网都拒绝，合法结果用于 socket 固定地址", async () => {
  const privateDns = (async () => [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }]) as unknown as typeof lookup;
  await assert.rejects(resolveWebhookTarget(new URL("https://example.com"), privateDns), /内网/);
  const publicDns = (async () => [{ address: "8.8.8.8", family: 4 }]) as unknown as typeof lookup;
  assert.deepEqual(await resolveWebhookTarget(new URL("https://example.com"), publicDns), { address: "8.8.8.8", family: 4 });
});

test("Webhook 渠道无需 Bot 凭据，单独保存阈值不能把渠道重置成 Telegram", () => {
  const uid = userIds[0]!;
  const cfg = saveUserPushConfig(uid, { deliverVia: "webhook", webhookUrl: "https://example.com/hook", enabled: true });
  assert.equal(cfg.enabled, true); assert.equal(cfg.hasToken, false);
  assert.equal(saveUserPushConfig(uid, { instantScore: 40 }).settings.deliverVia, "webhook");
  assert.throws(() => saveUserPushConfig(uid, { webhookUrl: "http://127.0.0.1/hook" }), /内网/);
  saveUserPushConfig(uid, { enabled: false, deliverVia: "telegram" });
  assert.throws(() => saveUserPushConfig(uid, { enabled: true }), /凭据|Token/);
});

test("个人设置统一规范化：异常数组、数量与阈值不会污染推送链路", () => {
  const cfg = normalizeSettings({ routes: "bad" as never, sourceIds: "bad" as never, instantScore: 30, batchScore: 90 }, DEFAULT_SETTINGS);
  assert.deepEqual(cfg.routes, []); assert.deepEqual(cfg.sourceIds, []);
  assert.equal(cfg.batchScore, 30);
});

test("个人立即攒批仅冲刷当前用户；隐藏条目在出队时再次过滤", async () => {
  sent.length = 0;
  for (const uid of userIds) {
    saveUserPushConfig(uid, { enabled: true, deliverVia: "telegram", botToken: "123456789:AAAAAAAAAAAAAAAAAAAAAAAA", chatId: `chat-${uid}`, aiFallbackMode: "ignore_ai", batchScore: 0 });
    for (const itemId of [1, 2]) run("INSERT INTO user_push_deliveries(user_id,item_id,status,queued_at) VALUES(?,?,'queued',?)", uid, itemId, stamp);
  }
  run("INSERT INTO user_item_states(user_id,item_id,hidden,updated_at) VALUES(?,2,1,?)", userIds[0]!, stamp);
  const result = await app.request("/api/me/push/flush", { method: "POST", headers: { cookie: cookies[0]! } });
  assert.equal(result.status, 200);
  assert.deepEqual(sent, [`chat-${userIds[0]}`]);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM user_push_deliveries WHERE user_id = ? AND status='queued'", userIds[1]!)?.n, 2);
  assert.equal(get<{ status: string }>("SELECT status FROM user_push_deliveries WHERE user_id = ? AND item_id = 2", userIds[0]!)?.status, "failed");
  await app.request("/api/me/push/flush", { method: "POST", headers: { cookie: cookies[0]! } });
  const limited = await app.request("/api/me/push/flush", { method: "POST", headers: { cookie: cookies[0]! } });
  assert.equal(limited.status, 429); assert.ok(limited.headers.get("retry-after"));
});

test("并发 flush 与定时 flush 不会重复投递同一用户", async () => {
  const uid = userIds[1]!;
  sent.length = 0;
  await Promise.all([flushUserBatches(true, uid), flushUserBatches(true, uid)]);
  assert.deepEqual(sent, [`chat-${uid}`]);
});

test("个人正则拒绝，管理员危险正则和遗留危险规则不会执行", async () => {
  assert.equal((await app.request("/api/me/block-rules", { method: "POST", headers: { cookie: cookies[0]!, "content-type": "application/json" }, body: '{"pattern":"(a+)+$","mode":"regex"}' })).status, 400);
  assert.equal(safeRegex("(a+)+$"), false); assert.equal(safeRegex("a+a+$"), false);
  assert.equal(safeRegex("^(请问|求助)"), true);
  const matcher = compileRule({ id: 1, pattern: "(a+)+$", mode: "regex", scope: "all", enabled: 1, created_at: stamp });
  assert.equal(matcher("a".repeat(10000) + "!", "test"), false);
});

test("公开来源脱敏，管理来源保留完整配置；私有响应禁止共享缓存", async () => {
  const publicResponse = await app.request("/api/sources");
  const sources = ((await publicResponse.json()) as { sources: Record<string, unknown>[] }).sources;
  assert.ok(sources.length);
  assert.deepEqual(sources[0]!.config, {});
  assert.equal("cursor" in sources[0]!, false); assert.equal("last_error" in sources[0]!, false);
  const privateResponse = await app.request("/api/sources", { headers: admin });
  assert.match(privateResponse.headers.get("cache-control")!, /private.*no-store/);
  assert.equal("cursor" in ((await privateResponse.json()) as { sources: Record<string, unknown>[] }).sources[0]!, true);
});

test("列表不携带正文，详情按需读取；缓存遇同连接写入立即失效", async () => {
  const path = "/api/items?merge=0&source=test";
  const first = await app.request(path);
  assert.match(first.headers.get("cache-control")!, /public/);
  const list = (await first.json()) as { items: { id: number; content?: string; starred: boolean }[] };
  assert.equal(list.items[0]!.content, undefined);
  assert.equal(list.items[0]!.starred, false);
  // 详情按需读取：正文照旧给游客（公开站的产品功能；隐藏分类的 404 见下一条用例）
  const detail = await app.request("/api/items/1");
  assert.equal(((await detail.json()) as { content: string }).content.length, 20000);
  run("UPDATE items SET title = '缓存应更新' WHERE id = 1");
  const fresh = await (await app.request(path)).json() as { items: { id: number; title: string }[] };
  assert.equal(fresh.items.find((item) => item.id === 1)!.title, "缓存应更新");
});

test("个人订阅影响自己的列表和详情，不读取站长订阅", async () => {
  run("INSERT INTO user_subscriptions(user_id,keyword,created_at) VALUES(?,?,?)", userIds[0]!, "缓存应更新", stamp);
  run("INSERT INTO subscriptions(keyword,created_at) VALUES('站长私有关键词',?)", stamp);
  const response = await app.request("/api/items?merge=0&subscribed=1", { headers: { cookie: cookies[0]! } });
  const items = ((await response.json()) as { items: { id: number; matched: string[] }[] }).items;
  assert.deepEqual(items.map((item) => item.id), [1]);
  assert.deepEqual(items[0]!.matched, ["缓存应更新"]);
});

test("已关闭视图的条目标识为 ignored，恢复操作不会反向隐藏", async () => {
  const response = await app.request("/api/items?status=ignored&merge=0", { headers: { cookie: cookies[0]! } });
  const items = ((await response.json()) as { items: { id: number; status: string }[] }).items;
  assert.equal(items.find((item) => item.id === 2)?.status, "ignored");
});

test("个人 RSS 私有缓存；安全头和跨站写保护生效", async () => {
  const token = get<{ rss_token: string }>("SELECT rss_token FROM users WHERE id = ?", userIds[0]!)!.rss_token;
  const response = await app.request(`/rss/u/${token}.xml`);
  assert.match(response.headers.get("cache-control")!, /private.*no-store/);
  assert.match(response.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await app.request("/api/auth/logout", { method: "POST", headers: { cookie: cookies[0]!, origin: "https://evil.example" } })).status, 403);
});

test("请求体、非法数值和查询长度有上限", async () => {
  assert.equal((await app.request("/api/items?limit=NaN")).status, 400);
  assert.equal((await app.request("/api/items/not-a-number")).status, 400);
  assert.equal((await app.request("/api/hot?hours=Infinity")).status, 400);
  assert.equal((await app.request("/api/items?search=" + "a".repeat(1001))).status, 400);
  const response = await app.request("/api/me/push", { method: "PATCH", headers: { cookie: cookies[0]!, "content-type": "application/json" }, body: JSON.stringify({ text: "x".repeat(2 * 1024 * 1024) }) });
  assert.equal(response.status, 413);
});

test("限流桶：恢复时间正确，容量满不驱逐活跃桶", () => {
  const limiter = new WindowLimiter(1);
  assert.equal(limiter.take("one", 2, 60000, 0), 0);
  assert.equal(limiter.take("one", 2, 60000, 1), 0);
  assert.equal(limiter.take("one", 2, 60000, 2), 60);
  assert.equal(limiter.take("two", 2, 60000, 3), 60);
  assert.equal(limiter.take("one", 2, 60000, 60000), 0);
});

test("并发请求有全局预算", async () => {
  const gate = new Hono(); registerSecurity(gate);
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  gate.get("/api/wait", async (c) => { await waiting; return c.json({ ok: true }); });
  const pending = Array.from({ length: 16 }, () => gate.request("/api/wait"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const rejected = await gate.request("/api/wait");
  assert.equal(rejected.status, 429);
  release(); await Promise.all(pending);
});

test("合并访客偏好包括屏蔽词，不会默默丢掉本地规则", async () => {
  const response = await app.request("/api/me/items/import-guest", { method: "POST", headers: { cookie: cookies[0]!, "content-type": "application/json" }, body: '{"blocked":["合并测试词"]}' });
  assert.equal(response.status, 200);
  assert.ok(get("SELECT id FROM user_block_rules WHERE user_id = ? AND pattern = ?", userIds[0]!, "合并测试词"));
});

test("R3：合并访客偏好时，本机残留的不存在 id 必须 400 而不是 500", async () => {
  // upsertUserState 的 INSERT 带 item_id 外键：客户端 localStorage 里的旧 id 被 retention 清掉后，
  // 以前会在 tx 里抛 FK 违例 → 未捕获的 500（探针实测）。现在整批前置检查并给出可执行的 400。
  const stale = await app.request("/api/me/items/import-guest", {
    method: "POST",
    headers: { cookie: cookies[0]!, "content-type": "application/json" },
    body: JSON.stringify({ starred: [1, 999_999] }),
  });
  assert.equal(stale.status, 400, "含不存在 id 必须 400（不能 500）");
  const body = (await stale.json()) as { stale?: number };
  assert.equal(body.stale, 1, "返回里要说明有几条过期，前端据此提示清理本机偏好");
  // 整批前置检查：被拒时连合法的那条（id=1）也不能写进去（不是部分成功）
  assert.equal(
    get<{ starred: number }>("SELECT starred FROM user_item_states WHERE user_id = ? AND item_id = 1", userIds[0]!)?.starred ?? 0,
    0,
    "含过期 id 的整批请求不能部分落库",
  );
  const ok = await app.request("/api/me/items/import-guest", {
    method: "POST",
    headers: { cookie: cookies[0]!, "content-type": "application/json" },
    body: JSON.stringify({ starred: [1] }),
  });
  assert.equal(ok.status, 200);
  assert.equal(get<{ starred: number }>("SELECT starred FROM user_item_states WHERE user_id = ? AND item_id = 1", userIds[0]!)?.starred, 1);
  run("DELETE FROM user_item_states WHERE user_id = ? AND item_id = 1", userIds[0]!);
});

test("搜索与屏蔽里的 % 和 _ 按字面匹配，不变成 SQL 通配符", async () => {
  run("UPDATE items SET summary = '优惠 10%_测试' WHERE id = 2");
  const response = await app.request("/api/items?merge=0&search=%25_");
  assert.deepEqual(((await response.json()) as { items: { id: number }[] }).items.map((i) => i.id), [2]);
  run("INSERT INTO user_block_rules(user_id,pattern,mode,scope,enabled,created_at) VALUES(?,'%', 'keyword','all',1,?)", userIds[1]!, stamp);
  const personal = await app.request("/api/items?merge=0&source=test", { headers: { cookie: cookies[1]! } });
  assert.deepEqual(((await personal.json()) as { items: { id: number }[] }).items.map((i) => i.id), [1]);
});

test("个人预览受每轮额度限制，已发送内容不再次显示为待推送", () => {
  const uid = userIds[0]!;
  for (const id of [3, 4]) run(
    `INSERT INTO items(id,source_id,external_id,url,url_key,title,title_key,category,kind,score,is_free,obtain,status,first_seen_at,last_seen_at,published_at)
     VALUES(?,'test',?,'https://example.com/'||?,'example.com/'||?,?,'preview'||?,'software','freebie',95,1,'free','active',?,?,?)`,
    id, `preview-${id}`, id, id, `免费领取 Preview ${id}`, id, stamp, stamp, stamp,
  );
  saveUserPushConfig(uid, { dedupeByTitle: false, instantScore: 0, batchScore: 0, maxPerInstant: 1, quietEnabled: false });
  const result = previewUserPush(uid);
  assert.equal(result.instantTotal, 2);
  assert.equal(result.sendableInstant, 1);
  assert.equal(result.batchTotal, 1);
  assert.equal(result.caps.maxPerInstant, 1);
  assert.equal(result.instant.length, 1);
});

test("个人日报也计入小时额度，不能绕过推送护栏", () => {
  const uid = userIds[0]!;
  const before = userPushStats(uid).sentLastHour;
  run("INSERT INTO user_push_logs(user_id,kind,item_ids,text,count,ok,created_at) VALUES(?,'daily','[]','',3,1,?)", uid, stamp);
  assert.equal(userPushStats(uid).sentLastHour, before + 3);
});

/**
 * 游客可见性：公开站对未登录访客隐藏 GUEST_HIDDEN_CATEGORIES（默认 pan/course，版权敏感）。
 * 列表一直有这条过滤，但 RSS / 日报 / 详情以前绕开了它——这里把四条公开通道钉在一起，
 * 任何一条单独放宽都会让测试失败。
 */
test("游客可见性：RSS / 日报 / 详情 / 导出都不会绕过隐藏分类与非 active 状态", async () => {
  const guestStamp = new Date().toISOString();
  const seed = (id: number, category: string, status: string, title: string) => run(
    `INSERT INTO items(id,source_id,external_id,url,url_key,title,title_key,category,kind,score,is_free,obtain,status,content,summary,first_seen_at,last_seen_at,published_at)
     VALUES(?,'test',?,?,?,?,?,?,'info',90,1,'free',?,?,?,?,?,?)`,
    id, `guest-${id}`, `https://example.com/guest/${id}`, `example.com/guest/${id}`,
    title, `guest-title-${id}`, category, status, "完整正文".repeat(2000), "摘要",
    guestStamp, guestStamp, guestStamp,
  );
  seed(201, "pan", "active", "网盘资源：全套公开课视频");
  seed(202, "course", "active", "网课教程：某某进阶课程");
  seed(203, "pan", "review", "待复核的网盘资源");
  seed(204, "software", "active", "免费领取软件授权");
  // 日报正文是生成那一刻固化的，里面含当时所有条目的标题（P5：只过滤 items 数组不够）
  const digestText = [
    "🛰 资源雷达 · 1月1日 精选 4 条",
    "",
    "1. 网盘资源：全套公开课视频",
    "   网盘 · 90 分",
    "   https://example.com/guest/201",
    "",
    "2. 网课教程：某某进阶课程",
    "   网课 · 88 分",
    "   https://example.com/guest/202",
    "",
    "3. 免费领取软件授权",
    "   软件 · 90 分",
    "   https://example.com/guest/204",
  ].join("\n");
  run(
    "INSERT INTO digests(date,item_ids,payload,created_at) VALUES(?,?,?,?)",
    "2026-01-01", JSON.stringify([201, 202, 203, 204]), JSON.stringify({ text: digestText }), guestStamp,
  );

  // 1) 列表：既有口径（一直是对的，作为对照）
  const list = (await (await app.request("/api/items?merge=0&limit=200")).json()) as { items: { id: number }[] };
  const listIds = list.items.map((item) => item.id);
  assert.equal(listIds.includes(201) || listIds.includes(202), false);
  assert.ok(listIds.includes(204));

  // 2) /rss.xml
  const rss = await (await app.request("/rss.xml?limit=100")).text();
  assert.ok(rss.includes("免费领取软件授权"));
  assert.equal(rss.includes("网盘资源：全套公开课视频"), false);
  assert.equal(rss.includes("网课教程：某某进阶课程"), false);
  assert.equal(rss.includes("待复核的网盘资源"), false);

  // 3) /api/digests/:date：不过滤 = 按 id 枚举就能整份拉走
  // 正文（text）在生成时固化，里面含当时的全部标题，所以游客版必须按可见条目重新拼
  const digest = (await (await app.request("/api/digests/2026-01-01")).json()) as { items: { id: number }[]; text: string; count: number };
  const digestIds = digest.items.map((item) => item.id);
  assert.deepEqual(digestIds, [204]);
  assert.ok(digest.text.includes("免费领取软件授权"), "可见条目的标题要在正文里");
  assert.equal(digest.text.includes("网盘资源：全套公开课视频"), false, "游客正文不能出现隐藏分类标题");
  assert.equal(digest.text.includes("网课教程：某某进阶课程"), false, "游客正文不能出现隐藏分类标题");
  assert.equal(digest.text.includes("example.com/guest/201"), false, "游客正文不能出现隐藏条目的链接");

  // 4) /api/items/:id：游客拿隐藏分类的条目按不存在处理
  assert.equal((await app.request("/api/items/201")).status, 404);
  assert.equal((await app.request("/api/items/202")).status, 404);
  assert.equal((await app.request("/api/items/203")).status, 404);
  // 非隐藏分类的详情照旧：游客能拿到正文全文（正文是公开站产品功能，不是安全项）
  const detail = (await (await app.request("/api/items/204")).json()) as { content?: string; title: string };
  assert.equal(detail.title, "免费领取软件授权");
  assert.ok(detail.content && detail.content.length > 0);

  // 5) 导出
  const exported = (await (await app.request("/api/export?format=json&limit=300")).json()) as { items: { id: number }[] };
  const exportIds = exported.items.map((item) => item.id);
  assert.equal(exportIds.includes(201) || exportIds.includes(202), false);
  assert.ok(exportIds.includes(204));

  // 6) 登录用户的个人 token RSS：按账号语义（隐藏分类只挡游客），与 /api/items 登录态一致
  const token = get<{ rss_token: string }>("SELECT rss_token FROM users WHERE id = ?", userIds[0]!)!.rss_token;
  const personal = await (await app.request(`/rss/u/${token}.xml?limit=100`)).text();
  assert.ok(personal.includes("网盘资源：全套公开课视频"));
  const personalList = (await (await app.request("/api/items?merge=0&limit=200", { headers: { cookie: cookies[0]! } })).json()) as { items: { id: number }[] };
  assert.ok(personalList.items.map((item) => item.id).includes(201));
  // 日报正文的另一侧：登录用户看到完整版（含隐藏分类标题），与游客版不同
  const accountDigest = (await (await app.request("/api/digests/2026-01-01", { headers: { cookie: cookies[0]! } })).json()) as {
    text: string;
    items: { id: number }[];
  };
  assert.ok(accountDigest.items.map((item) => item.id).includes(201), "登录用户仍能拿到隐藏分类条目");
  assert.ok(accountDigest.text.includes("网盘资源：全套公开课视频"), "登录用户看到完整正文");

  // 7) /api/hot：站级热点聚合同样按游客口径，且缓存键带隐藏口径（否则登录/游客互相串）
  type HotBody = { top: { id: number; title: string; url: string }[]; topNews: { id: number; title: string; url: string }[]; categories: { key: string }[]; words: { w: string }[] };
  const guestHot = (await (await app.request("/api/hot?hours=24")).json()) as HotBody;
  const guestHotText = JSON.stringify([guestHot.top, guestHot.topNews]);
  assert.equal(guestHotText.includes("网盘资源：全套公开课视频"), false);
  assert.equal(guestHotText.includes("example.com/guest/201"), false);
  assert.equal(guestHotText.includes("网课教程：某某进阶课程"), false);
  assert.equal(guestHot.categories.some((row) => row.key === "pan" || row.key === "course"), false);
  // 对话的另一侧：同一时刻、同一窗口，登录用户仍能看到（缓存不能把游客的过滤结果发给他）
  const accountHot = (await (await app.request("/api/hot?hours=24", { headers: { cookie: cookies[0]! } })).json()) as HotBody;
  assert.ok(JSON.stringify([accountHot.top, accountHot.topNews]).includes("网盘资源：全套公开课视频"));
});

/**
 * 「相关来源」以前是同一族的第 5 条通道：self 与 members 都是 SELECT items.*，没有任何可见性过滤，
 * 所以游客能拿 pan 条目的 id 换到整组其它来源的标题与正文。这里把两条路径都钉住。
 */
test("游客可见性：/api/items/:id/related 不能拿隐藏分类，也不带正文", async () => {
  const relatedStamp = new Date().toISOString();
  const seed = (id: number, title: string, titleKey: string, category: string) => run(
    `INSERT INTO items(id,source_id,external_id,url,url_key,title,title_key,category,kind,score,is_free,obtain,status,content,summary,first_seen_at,last_seen_at,published_at)
     VALUES(?,'test',?,?,?,?,?,?,'info',90,1,'free','active',?,?,?,?,?)`,
    id, `related-${id}`, `https://example.com/related/${id}`, `example.com/related/${id}`,
    title, titleKey, category, "相关正文".repeat(300), "摘要", relatedStamp, relatedStamp, relatedStamp,
  );
  // 同 title_key 才聚成一类（与列表「N 个来源」同一套判定）
  seed(501, "网盘资源：同一门网课（原帖）", "related-pan-key", "pan");
  seed(502, "网盘资源：同一门网课（转载）", "related-pan-key", "pan");
  seed(503, "免费领取软件授权（原帖）", "related-soft-key", "software");
  seed(504, "免费领取软件授权（转载）", "related-soft-key", "software");

  // 游客拿隐藏分类的 id 去展开：self 都查不到，返回空列表（与「不存在」同一个结果，不泄露存在性）
  const hiddenRelated = await app.request("/api/items/501/related");
  assert.equal(hiddenRelated.status, 200);
  assert.deepEqual(((await hiddenRelated.json()) as { items: { id: number }[] }).items, []);

  // 可见分类仍可展开，但只给列表字段：正文不随 related 一起出去
  const visible = (await (await app.request("/api/items/503/related")).json()) as { items: { id: number; content?: string }[] };
  const visibleIds = visible.items.map((item) => item.id);
  assert.ok(visibleIds.includes(504) && !visibleIds.includes(503));
  assert.ok(visible.items.every((item) => item.content === undefined), "相关条目不能带正文");

  // 登录用户按账号口径：同一组能展开，并且带正文
  const account = (await (await app.request("/api/items/501/related", { headers: { cookie: cookies[0]! } })).json()) as { items: { id: number; content?: string }[] };
  const accountIds = account.items.map((item) => item.id);
  assert.ok(accountIds.includes(502) && !accountIds.includes(501));
  const accountPan = account.items.find((item) => item.id === 502)!;
  assert.ok(accountPan.content && accountPan.content.length > 0);
  // P3-3：上面 account.starred/liked/read 的布尔断言其实不承重 —— applyUserStates 在
  // 「登录用户 + 没有 user_item_states 行」时本来就会把它们覆盖成 false，itemStateFlags 一行不改也照样绿。
  // 承重的是 4 个时间戳：applyUserStates 只覆盖布尔、覆盖不回来时间戳，所以这里给同一批条目
  // 挂上站长在 items 全局列上的行为时间，再断言登录用户在 related 里一个都看不到。
  run("UPDATE items SET read_at = ?, starred_at = ?, liked_at = ?, ignored_at = ? WHERE id IN (501, 502)",
    relatedStamp, relatedStamp, relatedStamp, relatedStamp);
  const accountWithGlobalState = (await (await app.request("/api/items/501/related", { headers: { cookie: cookies[0]! } })).json()) as {
    items: ({ id: number } & Record<string, unknown>)[];
  };
  assert.ok(accountWithGlobalState.items.length > 0, "related 必须真的返回条目，否则这条断言什么都没验证");
  assert.ok(accountWithGlobalState.items.some((item) => item.id === 502), "登录用户的 related 要照旧返回同簇成员");
  for (const item of accountWithGlobalState.items) {
    for (const key of ["starred_at", "liked_at", "ignored_at", "read_at"]) {
      assert.equal(item[key] ?? null, null, `登录用户的 related 不能带出站长的 ${key}`);
    }
  }
  run("UPDATE items SET read_at = NULL, starred_at = NULL, liked_at = NULL, ignored_at = NULL WHERE id IN (501, 502)");
});

/**
 * 日报的 text 在生成时固化，所以口径必须落在生成期：只过滤 `/api/digests/:date` 的响应是不够的，
 * 生成时把 pan/course 写进正文，游客照样能读到那一句。
 */
test("日报 / 周报在生成期就剔除隐藏分类（公开站口径）", async () => {
  const { pickDaily, pickWeekly } = await import("../src/server/digest.ts");
  const digestStamp = new Date().toISOString();
  const seed = (id: number, category: string, title: string, score: number) => run(
    `INSERT INTO items(id,source_id,external_id,url,url_key,title,title_key,category,kind,score,is_free,obtain,status,ai_keep,ai,content,summary,first_seen_at,last_seen_at,published_at)
     VALUES(?,'test',?,?,?,?,?,?,'freebie',?,1,'free','active',1,'{"keep":true}',?,?,?,?,?)`,
    id, `digest-${id}`, `https://example.com/digest/${id}`, `example.com/digest/${id}`,
    title, `digest-title-${id}`, category, score, "日报正文".repeat(50), "摘要",
    digestStamp, digestStamp, digestStamp,
  );
  seed(601, "pan", "网盘资源：免费领取绝密网课合集", 99);
  seed(602, "course", "网课教程：免费领取进阶课程", 98);
  seed(603, "software", "免费领取软件授权（日报候选）", 97);

  const daily = pickDaily(new Date(), 50);
  assert.ok(daily.some((item) => item.id === 603), "可见分类应当进日报候选");
  assert.equal(daily.some((item) => item.category === "pan" || item.category === "course"), false);

  const weekly = pickWeekly(new Date(), 50);
  assert.ok(weekly.some((item) => item.id === 603), "可见分类应当进周报候选");
  assert.equal(weekly.some((item) => item.category === "pan" || item.category === "course"), false);
});

test("游客不会从 items 的全局个人列拿到站长的收藏/点赞", async () => {
  // items.starred / items.liked 是自建站的全局个人状态；公开站只有管理员能写，
  // 但它同样存在于这一行里。游客可见的两条放行路径（ids 直取、related）不能把它透出去。
  run("UPDATE items SET starred = 1, liked = 1 WHERE id = 204");

  const byIds = (await (await app.request("/api/items?merge=0&limit=10&ids=204")).json()) as {
    items: { id: number; starred: boolean; liked: boolean; read: boolean }[];
  };
  const row = byIds.items.find((item) => item.id === 204);
  assert.ok(row, "ids 直取路径必须返回被点名的条目");
  assert.equal(row!.starred, false, "游客不能看到站长的收藏");
  assert.equal(row!.liked, false, "游客不能看到站长的点赞");
  assert.equal(row!.read, false);

  const related = (await (await app.request("/api/items/204/related")).json()) as {
    items: { id: number; starred: boolean; liked: boolean }[];
  };
  for (const item of related.items) {
    assert.equal(item.starred, false, "related 路径同样不能透出全局收藏");
    assert.equal(item.liked, false, "related 路径同样不能透出全局点赞");
  }

  // 登录用户看到的是自己的状态（没点过 → false），不会被 items 的全局值顶替
  const mine = (await (await app.request("/api/items/204", { headers: { cookie: cookies[0]! } })).json()) as {
    starred: boolean; liked: boolean;
  };
  assert.equal(mine.starred, false);
  assert.equal(mine.liked, false);

  run("UPDATE items SET starred = 0, liked = 0 WHERE id = 204");
});

test("公开站的管理写入口不能改动 items 上的全局个人状态", async () => {
  run("UPDATE items SET starred = 0, liked = 0 WHERE id = 204");
  const body = JSON.stringify({ starred: true, liked: true });
  const res = await app.request("/api/items/204", {
    method: "PATCH",
    headers: { ...admin, "content-type": "application/json" },
    body,
  });
  assert.equal(res.status, 400, "公开站不允许通过 /api/items/:id 改收藏/点赞");
  const row = get<{ starred: number; liked: number }>("SELECT starred, liked FROM items WHERE id = 204")!;
  assert.equal(row.starred, 0);
  assert.equal(row.liked, 0);

  // 管理动作本身（改状态）不受影响
  const ok = await app.request("/api/items/204", {
    method: "PATCH",
    headers: { ...admin, "content-type": "application/json" },
    body: JSON.stringify({ status: "ignored" }),
  });
  assert.equal(ok.status, 200);
  const after = get<{ status: string; ignored_at: string | null }>("SELECT status, ignored_at FROM items WHERE id = 204")!;
  assert.equal(after.status, "ignored");
  assert.ok(after.ignored_at, "关闭动作要落 ignored_at，供个性化算行为时间");
  run("UPDATE items SET status = 'active', ignored_at = NULL WHERE id = 204");
});

test("公开站登录用户的 related 也不能看到 items 上的全局个人状态", async () => {
  // 同簇成员由 TitleDeduper 决定，不能假定自己造的那条一定进簇：
  // 先拿到真实成员，再给其中一个挂上「站长的全局状态」。
  const headers = { cookie: cookies[0]! };
  const before = (await (await app.request("/api/items/204/related", { headers })).json()) as {
    items: { id: number; starred: boolean; liked: boolean; read: boolean }[];
  };
  assert.ok(before.items.length > 0, "related 必须真的返回条目，否则这条用例什么都没验证");
  const sibling = before.items[0]!.id;

  run("UPDATE items SET starred = 1, liked = 1, read_at = ?, starred_at = ?, liked_at = ?, ignored_at = ? WHERE id IN (204, ?)",
    stamp, stamp, stamp, stamp, sibling);

  const rel = (await (await app.request("/api/items/204/related", { headers })).json()) as {
    items: { id: number; starred: boolean; liked: boolean; read: boolean }[];
  };
  for (const item of rel.items) {
    assert.equal(item.starred, false, "登录用户的 related 不能显示站长的收藏");
    assert.equal(item.liked, false, "登录用户的 related 不能显示站长的点赞");
    assert.equal(item.read, false);
  }
  // 详情/列表作为对照：三处口径必须一致
  const detail = (await (await app.request(`/api/items/${sibling}`, { headers })).json()) as { starred: boolean; liked: boolean };
  assert.equal(detail.starred, false);
  assert.equal(detail.liked, false);

  // 对照组：同一个人自己点过赞时，related 必须如实显示（脱敏不能把真实个人状态一起抹掉）
  run(
    "INSERT INTO user_item_states(user_id,item_id,hidden,starred,liked,read_at,updated_at) VALUES(?,?,0,1,1,NULL,?) ON CONFLICT(user_id,item_id) DO UPDATE SET starred=1, liked=1, updated_at=excluded.updated_at",
    userIds[0]!, sibling, stamp,
  );
  const withState = (await (await app.request("/api/items/204/related", { headers })).json()) as {
    items: { id: number; starred: boolean; liked: boolean }[];
  };
  const mine = withState.items.find((item) => item.id === sibling);
  assert.ok(mine, "自己点过赞的兄弟条目必须出现在 related 里");
  assert.equal(mine!.liked, true, "登录用户自己的点赞必须如实返回");
  assert.equal(mine!.starred, true);

  run("DELETE FROM user_item_states WHERE item_id IN (204, ?)", sibling);
  run("UPDATE items SET starred = 0, liked = 0, read_at = NULL, starred_at = NULL, liked_at = NULL, ignored_at = NULL WHERE id IN (204, ?)", sibling);
});

test("行为时间戳不能从任何公开出口泄漏给非管理员", async () => {
  run("UPDATE items SET starred = 1, liked = 1, read_at = ?, starred_at = ?, liked_at = ?, ignored_at = ? WHERE id = 204",
    stamp, stamp, stamp, stamp);
  const urls = [
    "/api/items/204",                       // 详情
    "/api/items?merge=0&ids=204",           // ids 直取
    "/api/export?format=json",              // 导出
    "/api/digests/2026-01-01",              // 日报
    "/api/items/204/related",               // 关联
  ];
  // 不能用「响应文本里出现 stamp」判断：条目自身的 first_seen_at 就是同一个时间戳。
  // 逐条解析，证明这三个字段要么不存在、要么为 null。
  for (const url of urls) {
    const response = await app.request(url);
    assert.equal(response.status, 200, url);
    const body = (await response.json()) as Record<string, unknown>;
    const rows: Record<string, unknown>[] = Array.isArray(body.items)
      ? (body.items as Record<string, unknown>[])
      : [body];
    for (const row of rows) {
      for (const key of ["starred_at", "liked_at", "ignored_at"]) {
        assert.equal(row[key] ?? null, null, `${url} 泄漏了 ${key}（${String(row[key])}）`);
      }
    }
  }
  // P3-1：原来的注释写反了（声称「管理员写回执仍带时间戳」），实测公开站管理员回执同样全 null。
  // 口径是按「站点形态」而不是「是不是管理员」：公开站这 4 列属于站长，管理员能写不等于能在响应里看到。
  // 这里把两头都钉住——回执 4 个时间戳必须为 null，同时写动作必须真的落库，
  // 否则「回执为 null」可能只是根本没写进去（空断言）。
  const receipt = await app.request("/api/items/204", {
    method: "PATCH",
    headers: { ...admin, "content-type": "application/json" },
    body: JSON.stringify({ status: "ignored", read: true }),
  });
  assert.equal(receipt.status, 200, "公开站管理员的写入口本身必须可用");
  const receiptBody = (await receipt.json()) as Record<string, unknown>;
  for (const key of ["starred_at", "liked_at", "ignored_at", "read_at"]) {
    assert.equal(receiptBody[key], null, `公开站管理员回执不能带 ${key}（管理侧也按公开站口径清零）`);
  }
  const persisted = get<{ ignored_at: string | null; read_at: string | null }>(
    "SELECT ignored_at, read_at FROM items WHERE id = 204",
  )!;
  assert.ok(persisted.ignored_at, "关闭动作要真的落库，否则回执为 null 是空断言");
  assert.ok(persisted.read_at, "read:true 要真的落 read_at，否则回执为 null 是空断言");
  // 恢复本条用例进入时的状态（status 也要还原：下一个用例依赖 204 是 active）
  run("UPDATE items SET status = 'active', starred = 0, liked = 0, read_at = NULL, starred_at = NULL, liked_at = NULL, ignored_at = NULL WHERE id = 204");
});

test("自建站+已登录：写 /api/me 后，列表、详情、收藏/已关闭视图、统计四处口径一致", async () => {
  // 自建站默认不开登录，这里显式打开并登录，覆盖「有登录用户就按该用户」这条统一口径。
  // ADMIN_TOKEN 已设，所以登录用户不是管理员 —— 正是普通用户的真实处境。
  run("INSERT INTO settings(key,value,updated_at) VALUES('access_control',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    JSON.stringify({ loginEnabled: true, registrationMode: "open" }), stamp);
  const login = await app.request("/api/auth/dev-login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ preset: "alice" }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const headers = { cookie, "content-type": "application/json" };

  const target = 206;
  run(
    `INSERT INTO items(id,source_id,external_id,url,url_key,title,title_key,category,kind,score,is_free,obtain,status,content,summary,first_seen_at,last_seen_at,published_at)
     VALUES(?,'test','consistency','https://example.com/consistency','example.com/consistency','一致性校验条目','consistency-title','software','freebie',80,1,'free','active','正文','摘要',?,?,?)`,
    target, stamp, stamp, stamp,
  );

  const patch = await app.request(`/api/me/items/${target}`, { method: "PATCH", headers, body: JSON.stringify({ starred: true, liked: true }) });
  assert.equal(patch.status, 200);

  // 1) 列表
  const list = (await (await app.request(`/api/items?merge=0&limit=50&category=software`, { headers: { cookie } })).json()) as {
    items: { id: number; starred: boolean; liked: boolean }[];
  };
  const listed = list.items.find((item) => item.id === target)!;
  assert.equal(listed.starred, true, "列表必须用 user_item_states 覆盖");
  assert.equal(listed.liked, true);

  // 2) 详情（以前这里读 items 全局列，会与列表打架）
  const detail = (await (await app.request(`/api/items/${target}`, { headers: { cookie } })).json()) as { starred: boolean; liked: boolean };
  assert.equal(detail.starred, true, "详情必须与列表同口径");
  assert.equal(detail.liked, true);

  // 3) 收藏视图（以前按 items.starred=1 过滤，必然 0 条）
  const starredView = (await (await app.request("/api/items?starred=1&merge=0", { headers: { cookie } })).json()) as {
    items: { id: number }[];
  };
  assert.ok(starredView.items.some((item) => item.id === target), "收藏视图必须列出刚收藏的条目");

  // 4) 统计
  const stats = (await (await app.request("/api/stats", { headers: { cookie } })).json()) as { totals: { starred: number } };
  assert.ok(stats.totals.starred >= 1, "统计的收藏数必须来自 user_item_states");

  // 5) 已关闭视图
  await app.request(`/api/me/items/${target}`, { method: "PATCH", headers, body: JSON.stringify({ status: "ignored" }) });
  const hiddenView = (await (await app.request("/api/items?preset=hidden&merge=0", { headers: { cookie } })).json()) as {
    items: { id: number }[];
  };
  assert.ok(hiddenView.items.some((item) => item.id === target), "已关闭视图必须列出被关闭的条目");

  // items 全局列不能被这些登录用户操作污染（写入落点是 user_item_states）
  const globalRow = get<{ starred: number; liked: number }>("SELECT starred, liked FROM items WHERE id = ?", target)!;
  assert.equal(globalRow.starred, 0, "登录用户的收藏不能落进 items 全局列");
  assert.equal(globalRow.liked, 0);

  run("DELETE FROM user_item_states WHERE item_id = ?", target);
  run("DELETE FROM items WHERE id = ?", target);
  run("UPDATE settings SET value = ? WHERE key = 'access_control'", JSON.stringify({ loginEnabled: false, registrationMode: "closed" }));
  run("DELETE FROM sessions WHERE user_id = ?", userIds[0]!);
});

test("游客脱敏覆盖默认合并路径（merge=1）", async () => {
  // 前面几条用的是 ids= 与 merge=0；默认列表是 merge=1，走的是另一段聚类分支，
  // 同样要经过 itemStateFlags。这里单独钉一次。
  run("UPDATE items SET starred = 1, liked = 1, read_at = ?, starred_at = ?, liked_at = ? WHERE id = 204", stamp, stamp, stamp);
  const merged = (await (await app.request("/api/items?limit=200")).json()) as {
    items: { id: number; starred: boolean; liked: boolean; read: boolean; starred_at?: unknown; liked_at?: unknown }[];
  };
  assert.ok(merged.items.length > 0, "默认合并路径必须有结果，否则这条用例什么都没验证");
  for (const item of merged.items) {
    assert.equal(item.starred, false, "合并路径不能透出站长的收藏");
    assert.equal(item.liked, false, "合并路径不能透出站长的点赞");
    assert.equal(item.read, false);
    assert.equal(item.starred_at ?? null, null);
    assert.equal(item.liked_at ?? null, null);
  }
  run("UPDATE items SET starred = 0, liked = 0, read_at = NULL, starred_at = NULL, liked_at = NULL WHERE id = 204");
});

/* ================================================================== *
 * F3（task-13）：R2 审查的 P0/P1 回归 —— 这一组用例每一条都做过变异验证
 * （把对应修复改坏，用例必须变红）
 * ================================================================== */

test("R2-P1-3 M1：?ids= 直取与列表过同一道 guestHiddenClause（回归 M1 变异体全绿的问题）", async () => {
  // 审查 R2-P2-1 的变异 M1：把 ?ids= 分支的 guestHiddenClause 去掉，security.test.ts 当时全绿。
  // 这里直接钉住：隐藏分类的 id 直取必须为空，正常分类必须能取回。
  const hidden = (await (await app.request("/api/items?merge=0&ids=201")).json()) as { total: number; items: unknown[] };
  assert.equal(hidden.total, 0, "?ids=<pan> 必须为空（列表里它是藏的）");
  const course = (await (await app.request("/api/items?merge=0&ids=202")).json()) as { items: unknown[] };
  assert.equal(course.items.length, 0, "?ids=<course> 同理");
  const visible = (await (await app.request("/api/items?merge=0&ids=204")).json()) as { items: { id: number }[] };
  assert.deepEqual(visible.items.map((i) => i.id), [204], "正常分类的 id 直取照旧可读");
  // 混合：一条隐藏一条可见 → 只剩可见那条（不是整批拒绝，也不是整批放行）
  const mixed = (await (await app.request("/api/items?merge=0&ids=201,204")).json()) as { items: { id: number }[] };
  assert.deepEqual(mixed.items.map((i) => i.id), [204]);
});

test("R2-P1-4 R8：/api/stats 的 byCategory / unread 不能再泄漏站长口径", async () => {
  const guestStats = (await (await app.request("/api/stats")).json()) as {
    totals: { active: number; unread: number; starred: number };
    byCategory: { category: string | null; n: number }[];
  };
  const cats = guestStats.byCategory.map((row) => row.category);
  assert.equal(cats.includes("pan"), false, "游客 byCategory 不能出现隐藏分类名（修前实测 pan:6）");
  assert.equal(cats.includes("course"), false);
  assert.equal(
    guestStats.byCategory.reduce((sum, row) => sum + row.n, 0),
    guestStats.totals.active,
    "byCategory 总和必须等于 active（聚合与列表同一口径，否则就是有人绕过了 guestHidden）",
  );
  assert.equal(guestStats.totals.starred, 0, "游客不能看到站长的收藏计数");
  // unread：游客没有服务端已读状态，恒等于可见 active 条数；否则「站长读过几条」可被反推。
  run("UPDATE items SET read_at = ? WHERE id = 204", stamp);
  const afterRead = (await (await app.request("/api/stats")).json()) as { totals: { active: number; unread: number } };
  assert.equal(afterRead.totals.unread, afterRead.totals.active, "站长标已读不得改变游客看到的 unread");
  run("UPDATE items SET read_at = NULL WHERE id = 204");
  // 对话的另一侧：登录成员的统计仍按账号口径（隐藏分类只挡游客）
  const accountStats = (await (await app.request("/api/stats", { headers: { cookie: cookies[0]! } })).json()) as {
    byCategory: { category: string | null }[];
  };
  // 注意：这个进程里 SITE_MODE=public，隐藏分类只挡「未登录游客」——登录成员走 user_block_rules 口径，
  // 与 /api/items 登录态一致。这里断言的是「口令没有一刀切到登录态」，不是具体分类集合。
  assert.ok(Array.isArray(accountStats.byCategory), "登录成员的 byCategory 必须仍然可用");
});

test("R2-P1-1 R6：管理员带成员 cookie 的管理写入口不能被 400 误伤", async () => {
  // 前端 installAuthFetch 对所有 /api/* 自动附 Bearer ADMIN_TOKEN；管理员在浏览器里登录过成员账号
  // 就同时带 cookie + token。旧判据只看「有没有 user 会话」，于是管理面板点关闭直接 400，
  // 而报错让人改走 /api/me —— 那条只写个人视图，站点条目仍是 active，照做也修不好。
  const target = 210;
  run(
    `INSERT INTO items(id,source_id,external_id,url,url_key,title,title_key,category,kind,score,is_free,obtain,status,content,summary,first_seen_at,last_seen_at,published_at)
     VALUES(?,'test','r6-admin','https://example.com/r6','example.com/r6','R6 管理员误伤回归','r6-title','software','freebie',80,1,'free','active','正文','摘要',?,?,?)`,
    target, stamp, stamp, stamp,
  );
  try {
    const res = await app.request(`/api/items/${target}`, {
      method: "PATCH",
      headers: { ...admin, cookie: cookies[0]!, "content-type": "application/json" },
      body: JSON.stringify({ status: "ignored" }),
    });
    assert.equal(res.status, 200, "管理员（cookie + Bearer）必须能走管理写入口");
    const row = get<{ status: string }>("SELECT status FROM items WHERE id = ?", target)!;
    assert.equal(row.status, "ignored", "管理动作必须真的落库（不是 200 空转）");

    // 批量同样不能被误伤
    const batch = await app.request("/api/items/batch", {
      method: "POST",
      headers: { ...admin, cookie: cookies[0]!, "content-type": "application/json" },
      body: JSON.stringify({ ids: [target], action: "restore" }),
    });
    assert.equal(batch.status, 200, "管理员（cookie + Bearer）必须能走批量管理入口");
    assert.equal(get<{ status: string }>("SELECT status FROM items WHERE id = ?", target)!.status, "active");
  } finally {
    run("DELETE FROM items WHERE id = ?", target);
  }
});

/** 收尾用例会删掉成员会话；这里按需重建一条，供 /api/me 用例使用。 */
function ensureMemberSession(index = 0): string {
  const sid = "security-test-member-session";
  run(
    "INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET expires_at = excluded.expires_at",
    sid,
    userIds[index]!,
    new Date(Date.now() + 86_400_000).toISOString(),
    stamp,
  );
  return "radar_session=" + sid;
}

/**
 * R6 的另一侧：非管理员登录用户写 items 全局列必须被挡。
 *
 * 两条到达路径都要钉住——只钉一条会漏掉真正的回归面：
 *   a) 配了 ADMIN_TOKEN：中间件在路由之前就 401（管理密码门禁更高优先级）；
 *   b) 没配 ADMIN_TOKEN + 公开站：中间件「管理区已锁定」403；
 *   c) 自建站没配 ADMIN_TOKEN：中间件放行，路由里的 `user && !isAdmin → 400` 才真正生效
 *      —— 这条在 tests/routes-self.test.ts 的 selfhost-dev-login 场景里用真实 HTTP 钉住。
 * 错误文案必须指向真能完成管理动作的入口（旧文案指向 /api/me，那条改不了站点条目）。
 */
test("R2-P1-1 R6：管理写入口的双写判据必须是「有 user 会话 且 不是管理员」（静态钉住不可达分支）", async () => {
  // 为什么用静态断言：middleware 的鉴权顺序让「user 会话存在 + 不是管理员」这条分支在 HTTP 上不可达
  // （无 ADMIN_TOKEN → resolveIdentity 直接把自建站访问者判成管理员；有 ADMIN_TOKEN → 中间件先 401/403），
  // 但它是纵深防御：中间件口径一变（例如以后允许成员访问管理区）就必须仍然挡住双写。
  // 可达的那一侧（管理员带 cookie 必须 200）由上面那条 HTTP 用例承重；这里补上不可达分支的判据形状。
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/server/routes.ts", import.meta.url), "utf8");
  const single = /app\.patch\("\/api\/items\/:id"[\s\S]{0,4000}?if \(requester\.user && !requester\.isAdmin\)/.test(source);
  assert.ok(single, "PATCH /api/items/:id 的双写判据必须是 user && !isAdmin（旧判据只看 user，会误伤带 cookie 的管理员）");
  const batch = /app\.post\("\/api\/items\/batch"[\s\S]{0,4000}?if \(requester\.user && !requester\.isAdmin\)/.test(source);
  assert.ok(batch, "POST /api/items/batch 必须是同一条判据（单条堵住、批量仍能制造写读错位）");
  // 错误文案不能再指向 /api/me（那条只写个人视图，完不成管理动作）
  const hint = /管理动作请用 \/api\/admin\/items\/:id\/classification/.test(source);
  assert.ok(hint, "错误文案必须指向真能完成管理动作的入口");
});

test("R2-P1-2：/api/items/batch 超过 200 条必须显式 400（不再 slice 静默丢弃）", async () => {
  const ids = Array.from({ length: 201 }, (_, index) => 300 + index);
  const res = await app.request("/api/items/batch", {
    method: "POST",
    headers: { ...admin, "content-type": "application/json" },
    body: JSON.stringify({ ids, action: "read" }),
  });
  assert.equal(res.status, 400, "201 条必须 400，不能静默只处理前 200");
  const body = (await res.json()) as { error?: string };
  assert.match(String(body.error), /200/, "错误文案要说明上限");
  // 对照：/api/me 的批量入口是同一条口径（审查 R2-P1-2 要求两边统一）
  const me = await app.request("/api/me/items/batch", {
    method: "POST",
    headers: { cookie: ensureMemberSession(), "content-type": "application/json" },
    body: JSON.stringify({ ids, action: "read" }),
  });
  assert.equal(me.status, 400, "/api/me/items/batch 同口径");
});

test("R2-P2-2：body=null / ids 非数组不能 500", async () => {
  for (const [path, headers] of [
    ["/api/items/204", admin],
    ["/api/me/items/204", { cookie: ensureMemberSession() }],
  ] as const) {
    const res = await app.request(path, { method: "PATCH", headers: { ...headers, "content-type": "application/json" }, body: "null" });
    assert.notEqual(res.status, 500, path + " body=null 不能 500");
    assert.ok(res.status === 400 || res.status === 404, path + " 应稳定返回 4xx，实际 " + res.status);
  }
  for (const [path, headers] of [
    ["/api/items/batch", admin],
    ["/api/me/items/batch", { cookie: ensureMemberSession() }],
  ] as const) {
    const res = await app.request(path, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ ids: "x", action: "read" }),
    });
    assert.equal(res.status, 400, path + " ids 非数组必须 400（不是 500）");
  }
  run("UPDATE items SET status = 'active', ignored_at = NULL, read_at = NULL WHERE id = 204");
});

test("R2-P1-3 R7：purge-global-state 必须把用户关闭的条目恢复成 active（否则按 14 天被物理删除）", async () => {
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const seedOld = (id: number, status: string, aiKeep: number, ignoredAt: string | null, starred = 0, readAt: string | null = null, ignoredBy: string | null = null) => run(
    `INSERT INTO items(id,source_id,external_id,url,url_key,title,title_key,category,kind,score,is_free,obtain,status,ai_keep,starred,read_at,ignored_at,ignored_by,content,summary,first_seen_at,last_seen_at,published_at)
     VALUES(?,'test',?,?,?,?,?,'software','freebie',90,1,'free',?,?,?,?,?,?,'','',?,?,?)`,
    id, String(id), "https://example.com/r7/" + id, "example.com/r7/" + id, "R7 条目 " + id, "r7-title-" + id, status, aiKeep, starred, readAt, ignoredAt, ignoredBy, old, old, old,
  );
  // 2200：用户亲手关闭（ignored_by='user' 且写 ignored_at）+ AI 判定是福利 → 迁移后本应可见、不该按 ignoredDays 删
  seedOld(2200, "ignored", 1, old, 1, null, "user");
  // 2201：AI 审核把 review 判成 ignored（ignored_by='ai'，不写 ignored_at）→ 不是用户痕迹，恢复上线会放出噪音
  seedOld(2201, "ignored", 0, null, 0, null, "ai");
  // 2203：老库形态（ignored_at / ignored_by 都为空）→ 来源不明，按人工处理：同样恢复上线，绝不硬删（必改第 1 条）
  seedOld(2203, "ignored", 0, null);
  // 2202：正常 active 但挂着站长个人状态，用来验证六列照旧清零
  seedOld(2202, "active", 1, null, 1, stamp);
  try {
    const res = await app.request("/api/admin/items/purge-global-state", {
      method: "POST",
      headers: { ...admin, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok?: boolean; cleared?: number; restoredIgnored?: number; ignoredKept?: number };
    assert.ok(typeof body.cleared === "number" && body.cleared >= 1, "必须报 cleared：" + JSON.stringify(body));
    assert.ok(typeof body.restoredIgnored === "number" && body.restoredIgnored >= 1, "必须显式报 restoredIgnored：" + JSON.stringify(body));
    assert.ok(typeof body.ignoredKept === "number" && body.ignoredKept >= 1, "必须显式报仍在 ignored 的 AI 条目数：" + JSON.stringify(body));

    const userClosed = get<{ status: string; ignored_at: string | null }>("SELECT status, ignored_at FROM items WHERE id = 2200")!;
    assert.equal(userClosed.status, "active", "用户关闭的条目必须恢复上线，否则迁移后永远看不见");
    assert.equal(userClosed.ignored_at, null, "个人痕迹照旧清零");
    const aiClosed = get<{ status: string }>("SELECT status FROM items WHERE id = 2201")!;
    assert.equal(aiClosed.status, "ignored", "AI 判定关闭的条目不得被这条接口放出");
    // 必改第 1 条：来源不明的老库行按人工处理（恢复上线），不是被当成噪音留在 ignored 里等硬删。
    const legacy = get<{ status: string }>("SELECT status FROM items WHERE id = 2203")!;
    assert.equal(legacy.status, "active", "来源不明的历史关闭项必须按人工处理，不能当成 AI 判噪");
    const normal = get<{ starred: number; read_at: string | null }>("SELECT starred, read_at FROM items WHERE id = 2202")!;
    assert.equal(normal.starred, 0);
    assert.equal(normal.read_at, null);

    // 保留策略的反证：恢复后的条目仍在库（30 天前入库，ignoredDays=14 本来会删掉它）
    const { runCleanup, getRetention } = await import("../src/server/retention.ts");
    assert.equal(getRetention().ignoredDays, 14, "前提：默认 ignoredDays=14");
    runCleanup();
    assert.ok(get("SELECT id FROM items WHERE id = 2200"), "恢复后的条目不能被 retention 按 14 天物理删除");
    assert.ok(get("SELECT id FROM items WHERE id = 2203"), "来源不明的历史关闭项不能被物理删除");
    assert.equal(get("SELECT id FROM items WHERE id = 2201"), undefined, "仍 ignored 的 AI 条目按 ignoredDays 被删（方向确认）");
  } finally {
    run("DELETE FROM items WHERE id IN (2200, 2201, 2202, 2203)");
  }
});

