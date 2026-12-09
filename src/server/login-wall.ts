import type { Context } from "hono";
import { config, githubConfigured, isPublicSite, linuxdoConfigured } from "./config.ts";
import { randomToken, timingSafeEqualStr } from "./crypto.ts";
import { get, run } from "./db.ts";

/**
 * 登录墙（LOGIN_REQUIRED=1）与站点级 Feed Token。
 *
 * 只做两件事，逻辑放这里是为了让「谁被挡」只有一处定义：
 *   1. 公开站未登录访客 → 数据出口一律 401 login_required；
 *   2. /rss.xml 在登录墙开启时只认站点级 token（管理员可在后台重置）。
 *
 * 刻意不新增第三种 siteMode：`siteMode === "public"` 在代码里有二十多处判断，
 * 改枚举会顺手改掉「游客口径」「个人状态隔离」等一堆既有语义。这里只是一个叠加在
 * public 之上的开关，关掉时所有行为逐条回到改动前。
 */

const SITE_FEED_TOKEN_KEY = "site_feed_token";

/** 本地账号（账号密码登录）也算一种登录方式：没有 OAuth 也有路可走 */
export function hasLocalAccounts(): boolean {
  try {
    // 判定口径与 findLocalUser 一致：能密码登录的才算一种登录方式（OAuth 账号后补密码也算）
    return Boolean(get<{ one: number }>("SELECT 1 AS one FROM users WHERE password_hash IS NOT NULL LIMIT 1"));
  } catch {
    // 迁移前表还不存在：当作没有本地账号
    return false;
  }
}

/** 配了任一登录方式才谈得上登录墙——否则开启后连站长都进不来 */
export function loginMethodsConfigured(): boolean {
  return linuxdoConfigured || githubConfigured || hasLocalAccounts();
}
/**
 * 登录墙是否真正生效：public 站 + LOGIN_REQUIRED=1 + 至少一种登录方式。
 * selfhost 下恒为 false（启动日志会说明原因），测试里也靠这个判断等价性。
 */
export function loginWallActive(): boolean {
  return isPublicSite && config.loginRequired && loginMethodsConfigured();
}

/** 为什么没生效——启动日志用；返回 null 表示生效或根本没开 */
export function loginRequiredIgnoredReason(): string | null {
  if (!config.loginRequired || loginWallActive()) return null;
  if (!isPublicSite) return "SITE_MODE=selfhost 没有访客与成员之分";
  return "没有配置任何登录方式（LINUXDO_CLIENT_ID/SECRET 或 GITHUB_CLIENT_ID/SECRET）";
}

/* ------------------------------------------------------------------ *
 * 站点级 Feed Token
 * ------------------------------------------------------------------ */

/** 环境变量优先；留空时读 settings，首次读取生成并落库（重启不换 token） */
export function getSiteFeedToken(): string {
  if (config.siteFeedToken) return config.siteFeedToken;
  const row = get<{ value: string }>("SELECT value FROM settings WHERE key = ?", SITE_FEED_TOKEN_KEY);
  if (row?.value) return row.value;
  return writeSiteFeedToken(randomToken(24));
}

export function siteFeedTokenSource(): "env" | "settings" {
  return config.siteFeedToken ? "env" : "settings";
}

/** 重置后旧链接立即失效：token 每个请求现读，没有进程内缓存 */
export function resetSiteFeedToken(): string {
  return writeSiteFeedToken(randomToken(24));
}

function writeSiteFeedToken(token: string): string {
  run(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    SITE_FEED_TOKEN_KEY,
    token,
    new Date().toISOString(),
  );
  return token;
}

/* ------------------------------------------------------------------ *
 * 出口守卫
 * ------------------------------------------------------------------ */

/**
 * 登录墙下仍需放行的路径。放行理由都必须是「不放行就没法登录 / 不是数据出口」：
 *   - /api/auth/*：OAuth 发起页、回调、邀请码补填、/api/auth/check、dev-login；
 *   - /api/site/bootstrap：前端第一屏就要知道「是不是登录墙、当前是谁」；
 *   - /api/ingest：自带 INGEST_TOKEN，是采集器回传而不是访客读接口；
 *   - /health 与静态资源：不在 /api 与 /rss 前缀里，本来就不经过这里。
 */
export function loginWallExemptPath(path: string): boolean {
  if (path.startsWith("/api/auth/")) return true;
  if (path === "/api/site/bootstrap") return true;
  if (path.startsWith("/api/ingest")) return true;
  // /api/rss 与 /rss.xml 是同一个 handler，token 校验在 publicFeed 里（见 feedTokenAccepted）
  if (path === "/api/rss") return true;
  return false;
}

/**
 * 统一的 401 出口。管理员用 ADMIN_TOKEN 访问管理接口时不挡：
 * 那是另一套凭据，挡掉会让「没建本地账号的站长」在登录墙开启后打不开设置页。
 */
export function loginWallReject(c: Context, identity: { user: unknown; isAdmin: boolean }): Response | null {
  if (!loginWallActive()) return null;
  if (identity.user || identity.isAdmin) return null;
  if (loginWallExemptPath(c.req.path)) return null;
  return c.json({ error: "login_required", loginRequired: true }, 401);
}

/** 站点级 Feed 是否接受这次请求：登录墙关闭时恒为 true */
export function feedTokenAccepted(c: Context, identity: { user: unknown }): boolean {
  if (!loginWallActive()) return true;
  // 已登录成员不需要 token：站内「RSS 订阅」弹窗发的就是不带 token 的公开链接。
  if (identity.user) return true;
  const given = (c.req.query("token") ?? "").trim();
  if (!given) return false;
  const expected = getSiteFeedToken();
  return timingSafeEqualStr(given, expected);
}
