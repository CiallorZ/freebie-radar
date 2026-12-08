import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";

/**
 * 个人投递的认领（R3）：`SELECT status='queued'` → 发送 → `UPDATE status='sent'` 中间没有状态，
 * 两个进程共库会各发一次；发送成功后、markSent 之前进程被杀，行还停在 queued，下一轮整批重发。
 *
 * 现在：条件 UPDATE `WHERE id = ? AND status = 'queued'` 认领成 `sending`（changes === 1 才算拿到），
 * 发送成功写 sent，失败回 queued（可重试）或 failed（永久）；崩溃留下的 sending 由租期复位。
 * 这个文件用真实文件库 + 两条连接来测，模拟两个进程共库。
 */
const dbPath = join(tmpdir(), `radar-user-push-claim-${process.pid}.db`);
process.env.DATABASE_PATH = dbPath;
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "telegram";
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_CHAT_ID = "12345";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const crypto = await import("../src/server/crypto.ts");
const userPush = await import("../src/server/user-push.ts");

const USER_ID = 7;
const stamp = new Date().toISOString();
const originalFetch = globalThis.fetch;
const originalLog = console.log;
const originalError = console.error;
const originalWarn = console.warn;

let other: DatabaseSync | null = null;

/** 造一个启用了个人推送的用户（bot token 走真实加密，sendToUser 要能解出来）。 */
function seedUser(settings: Record<string, unknown> = {}) {
  db.run(
    `INSERT INTO users(id, linuxdo_id, username, name, trust_level, disabled, rss_token, created_at, last_login_at)
     VALUES(?, ?, 'claimer', 'claimer', 3, 0, 'rss-token-claimer', ?, ?)`,
    USER_ID,
    900001,
    stamp,
    stamp,
  );
  db.run(
    `INSERT INTO user_push_configs (user_id, enabled, bot_token_enc, bot_token_mask, chat_id, settings, use_global_blocks, updated_at)
     VALUES(?, 1, ?, '1**:***', '998877', ?, 1, ?)`,
    USER_ID,
    crypto.encryptSecret("123:test-token"),
    JSON.stringify({
      enabled: true,
      batchIntervalMin: 30,
      maxPerBatch: 20,
      maxPerHour: 100,
      quietEnabled: false,
      dedupeByTitle: false,
      ...settings,
    }),
    stamp,
  );
}

function seedItem(id: number) {
  db.run(
    `INSERT INTO items(id, source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, ai_keep, status, summary, codes, published_at, first_seen_at, last_seen_at, expires_at, ai)
     VALUES(?, 'rss-nodeseek', ?, ?, ?, ?, ?, 'software', 'freebie', 90, 1, 'free', 1, 'active', '摘要', '[]', ?, ?, ?, NULL, '{"keep":true,"reason":"免费"}')`,
    id,
    `claim-${id}`,
    `https://example.com/claim/${id}`,
    `example.com/claim/${id}`,
    `个人认领测试 ${id}`,
    `claim-title-${id}`,
    stamp,
    stamp,
    stamp,
  );
}

/** 直接写一条待投递行（模拟入队后的状态）。 */
function seedDelivery(itemId: number, status = "queued"): number {
  db.run(
    `INSERT OR REPLACE INTO user_push_deliveries (user_id, item_id, title_key, status, reason, route_name, queued_at, sent_at)
     VALUES(?, ?, NULL, ?, '攒批汇总', NULL, ?, NULL)`,
    USER_ID,
    itemId,
    status,
    stamp,
  );
  return db.get<{ id: number }>("SELECT id FROM user_push_deliveries WHERE user_id = ? AND item_id = ?", USER_ID, itemId)!.id;
}

const deliveryStatus = (itemId: number) =>
  db.get<{ status: string }>("SELECT status FROM user_push_deliveries WHERE user_id = ? AND item_id = ?", USER_ID, itemId)?.status;
const claimCount = () => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_push_delivery_claims")!.n;

const okResponse = () =>
  new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });

function muteConsole() {
  console.log = () => undefined;
  console.error = () => undefined;
  console.warn = () => undefined;
}
function restoreConsole() {
  console.log = originalLog;
  console.error = originalError;
  console.warn = originalWarn;
}

before(() => {
  db.migrate();
  seedUser();
});

after(() => {
  try {
    db.getDb().close();
  } catch {
    /* 已经关了就算了 */
  }
  other?.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(dbPath + suffix, { force: true });
    } catch {
      /* Windows 上偶尔还会占着，临时目录里留着无妨 */
    }
  }
});

test("两条连接抢同一行：条件 UPDATE 只有一个拿到 changes === 1", () => {
  seedItem(1);
  const deliveryId = seedDelivery(1);
  other = new DatabaseSync(dbPath);
  other.exec("PRAGMA busy_timeout = 5000");

  const mine = db.run(userPush.DELIVERY_CLAIM_SQL, deliveryId);
  assert.equal(Number(mine.changes), 1, "本进程认领成功");
  assert.equal(deliveryStatus(1), "sending", "认领后行进入 sending");

  const theirs = other.prepare(userPush.DELIVERY_CLAIM_SQL).run(deliveryId);
  assert.equal(Number(theirs.changes), 0, "另一条连接抢不到（旧实现两条都会发）");
  assert.equal(deliveryStatus(1), "sending");
  // claimDeliveries 在同一事务里紧接着写认领时间；这里补上，让下一条用例面对「别人正拿着」的真实状态
  db.run(
    "INSERT INTO user_push_delivery_claims (delivery_id, claimed_at, claimed_by) VALUES (?, ?, 'proc-b')",
    deliveryId,
    new Date().toISOString(),
  );
});

test("发送前已认领的行不会被另一轮 flush 再发一次", async () => {
  // 上一条测试留下的行还是 sending：别的进程正拿着，本进程这一轮必须看不见它
  let sends = 0;
  globalThis.fetch = (async () => {
    sends += 1;
    return okResponse();
  }) as typeof fetch;
  muteConsole();
  try {
    const sent = await userPush.flushUserBatches(true, USER_ID);
    assert.equal(sent, 0, "别人拿着的行不发");
    assert.equal(sends, 0, "一次 HTTP 都没有");
  } finally {
    globalThis.fetch = originalFetch;
    restoreConsole();
  }
});

test("拿到认领才发：发送时行已经是 sending，成功后写 sent 并删掉认领", async () => {
  db.run("DELETE FROM user_push_delivery_claims");
  db.run("UPDATE user_push_deliveries SET status = 'queued'");

  let statusAtSend = "";
  let claimsAtSend = -1;
  globalThis.fetch = (async () => {
    // 请求发出的那一刻：行必须是 sending（说明认领在发送之前），且认领记录在
    statusAtSend = deliveryStatus(1) ?? "";
    claimsAtSend = claimCount();
    return okResponse();
  }) as typeof fetch;
  muteConsole();
  try {
    const sent = await userPush.flushUserBatches(true, USER_ID);
    assert.equal(sent, 1, "真的发出去了");
    assert.equal(statusAtSend, "sending", "发送时行已经被认领成 sending（旧实现这里还是 queued）");
    assert.equal(claimsAtSend, 1, "认领记录在发送前就写好了");
    assert.equal(deliveryStatus(1), "sent", "成功后写 sent");
    assert.equal(claimCount(), 0, "认领记录要删掉，否则下一轮会被挡住");
  } finally {
    globalThis.fetch = originalFetch;
    restoreConsole();
  }
});

test("可重试的失败退回 queued（下一轮还能发），永久失败（4xx）直接 failed", async () => {
  db.run("DELETE FROM user_push_delivery_claims");
  db.run("UPDATE user_push_deliveries SET status = 'queued', sent_at = NULL");
  db.run("UPDATE user_push_configs SET consecutive_fails = 0, last_error = NULL");

  globalThis.fetch = (async () => {
    throw new Error("telegram down");
  }) as typeof fetch;
  muteConsole();
  try {
    assert.equal(await userPush.flushUserBatches(true, USER_ID), 0);
    assert.equal(deliveryStatus(1), "queued", "网络错误退回 queued，下一轮继续试");
    assert.equal(claimCount(), 0, "认领必须释放，否则这一行要卡一个租期");
  } finally {
    globalThis.fetch = originalFetch;
    restoreConsole();
  }

  // 403：bot 被踢，退多少轮都一样，直接 failed
  db.run("UPDATE user_push_configs SET enabled = 1, consecutive_fails = 0, last_error = NULL");
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ok: false, description: "Forbidden: bot was kicked" }), {
      status: 403,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  muteConsole();
  try {
    assert.equal(await userPush.flushUserBatches(true, USER_ID), 0);
    assert.equal(deliveryStatus(1), "failed", "4xx 是配置性问题，标 failed 不再重试");
    assert.equal(claimCount(), 0, "认领仍要释放");
  } finally {
    globalThis.fetch = originalFetch;
    restoreConsole();
  }
});

test("卡住的 sending 超过租期会被复位成 queued，新认领不会被误复位", () => {
  db.run("DELETE FROM user_push_delivery_claims");
  db.run("UPDATE user_push_deliveries SET status = 'queued'");
  const deliveryId = db.get<{ id: number }>("SELECT id FROM user_push_deliveries WHERE user_id = ?", USER_ID)!.id;

  // 新鲜认领：不能被复位
  db.run("UPDATE user_push_deliveries SET status = 'sending'");
  db.run("INSERT INTO user_push_delivery_claims (delivery_id, claimed_at, claimed_by) VALUES (?, ?, 'proc-a')", deliveryId, new Date().toISOString());
  assert.equal(userPush.resetStaleDeliveryClaims(), 0, "租期内的认领不能被抢");
  assert.equal(deliveryStatus(1), "sending");

  // 租期外：复位成 queued，认领记录清掉
  db.run(
    "UPDATE user_push_delivery_claims SET claimed_at = ? WHERE delivery_id = ?",
    new Date(Date.now() - 10 * 60_000).toISOString(),
    deliveryId,
  );
  assert.equal(userPush.resetStaleDeliveryClaims(), 1, "超过租期的要复位");
  assert.equal(deliveryStatus(1), "queued", "崩溃留下的 sending 回到 queued，能被重新发出");
  assert.equal(claimCount(), 0, "过期认领记录清掉");

  // 没有认领记录的 sending 行（旧版本 / 异常残留）也要复位
  db.run("UPDATE user_push_deliveries SET status = 'sending'");
  assert.equal(userPush.resetStaleDeliveryClaims(), 1);
  assert.equal(deliveryStatus(1), "queued");
});

test("行被上一轮写成 sent 后，这一轮直接跳过（不重发）", async () => {
  db.run("DELETE FROM user_push_delivery_claims");
  db.run("UPDATE user_push_deliveries SET status = 'sent', sent_at = ?", stamp);
  let sends = 0;
  globalThis.fetch = (async () => {
    sends += 1;
    return okResponse();
  }) as typeof fetch;
  muteConsole();
  try {
    assert.equal(await userPush.flushUserBatches(true, USER_ID), 0, "已 sent 的行不在 queued 里，不会被选中");
    assert.equal(sends, 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreConsole();
  }
});
