import assert from "node:assert/strict";
import { test } from "node:test";

// Top 10 第 10 项剩余部分：cookie-store（登录态 Cookie 解析与公开状态）一直零覆盖。
// 只测纯函数：parseCookieInput / siteKeyOfSource / toPublicCookieStatus，不碰数据库。

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.ADMIN_TOKEN = "test-admin-token";

const { parseCookieInput, siteKeyOfSource, toPublicCookieStatus } = await import(
  "../src/server/cookie-store.ts"
);

test("请求头字符串解析：键值对、默认域名与路径", () => {
  const cookies = parseCookieInput("z_c0=abc123; d_c0=def456", "zhihu");
  assert.equal(cookies.length, 2);
  const [first, second] = cookies;
  assert.ok(first && second);
  assert.deepEqual(first, { name: "z_c0", value: "abc123", domain: ".zhihu.com", path: "/" });
  assert.deepEqual(second, { name: "d_c0", value: "def456", domain: ".zhihu.com", path: "/" });
});

test("请求头字符串：Cookie: 前缀剥离、双引号值去引号", () => {
  const cookies = parseCookieInput('Cookie: z_c0="abc"; sessionid=xyz', "zhihu");
  assert.equal(cookies.length, 2);
  const [first, second] = cookies;
  assert.ok(first && second);
  assert.equal(first.value, "abc");
  assert.equal(second.value, "xyz");
});

test("请求头字符串：同名以后者为准、跳过无值与无名段", () => {
  const cookies = parseCookieInput("a=1; foo; =x; a=; b=2; a=3", "xhs");
  // Map 按首次插入顺序保留键，同名覆盖只改值不改位
  assert.deepEqual(
    cookies.map((c) => [c.name, c.value]),
    [
      ["a", "3"],
      ["b", "2"],
    ],
  );
});

test("Cookie-Editor JSON 数组解析：缺省域名与路径补默认、同名覆盖", () => {
  const raw = JSON.stringify([
    { name: "web_session", value: "s1", domain: ".xiaohongshu.com", path: "/" },
    { name: "a1", value: "v1" },
    { name: "a1", value: "v2" },
    { name: "bad" },
    null,
    "not-an-object",
  ]);
  const cookies = parseCookieInput(raw, "xhs");
  assert.equal(cookies.length, 2);
  const [first, second] = cookies;
  assert.ok(first && second);
  assert.deepEqual(first, { name: "web_session", value: "s1", domain: ".xiaohongshu.com", path: "/" });
  assert.deepEqual(second, { name: "a1", value: "v2", domain: ".xiaohongshu.com", path: "/" });
});

test("非法 JSON 数组回退按 k=v 解析；空输入返回空数组", () => {
  assert.deepEqual(parseCookieInput('[{"name":', "zhihu"), []);
  assert.deepEqual(parseCookieInput("   ", "zhihu"), []);
  assert.deepEqual(parseCookieInput("", "weibo"), []);
});

test("siteKeyOfSource：五个登录态源映射正确，未知源返回 null", () => {
  assert.equal(siteKeyOfSource("zhihu-search"), "zhihu");
  assert.equal(siteKeyOfSource("xhs-search"), "xhs");
  assert.equal(siteKeyOfSource("xiaoheihe-search"), "xiaoheihe");
  assert.equal(siteKeyOfSource("nga-deals"), "nga");
  assert.equal(siteKeyOfSource("weibo-freebies"), "weibo");
  assert.equal(siteKeyOfSource("rss-engadget"), null);
  assert.equal(siteKeyOfSource(""), null);
});

test("toPublicCookieStatus：已配站点给计数与登录提示，未配站点全空", () => {
  const status = toPublicCookieStatus({
    runnerUrl: "http://127.0.0.1:18790",
    xhsProxy: "",
    sites: {
      zhihu: {
        raw: "z_c0=SECRET",
        cookies: [{ name: "z_c0", value: "SECRET", domain: ".zhihu.com", path: "/" }],
        updatedAt: "2026-12-05T01:00:00.000Z",
      },
    },
  });
  assert.equal(status.sites.zhihu.configured, true);
  assert.equal(status.sites.zhihu.count, 1);
  assert.deepEqual(status.sites.zhihu.keyNames, ["z_c0"]);
  assert.equal(status.sites.zhihu.hasAuthHint, true);
  assert.equal(status.sites.zhihu.updatedAt, "2026-12-05T01:00:00.000Z");
  assert.equal(status.sites.xhs.configured, false);
  assert.equal(status.sites.xhs.count, 0);
  assert.equal(status.sites.xhs.hasAuthHint, false);
  assert.equal(status.sites.xhs.updatedAt, null);
});

test("toPublicCookieStatus：keyNames 最多 12 个，且公开状态绝不泄露 Cookie 原值", () => {
  const cookies = Array.from({ length: 13 }, (_, i) => ({
    name: "k" + i,
    value: "TOPSECRET" + i,
    domain: ".xiaohongshu.com",
    path: "/",
  }));
  const status = toPublicCookieStatus({
    runnerUrl: "http://127.0.0.1:18790",
    xhsProxy: "",
    sites: { xhs: { raw: "k0=TOPSECRET0", cookies, updatedAt: "2026-12-05T01:00:00.000Z" } },
  });
  assert.equal(status.sites.xhs.keyNames.length, 12);
  assert.equal(status.sites.xhs.count, 13);
  assert.equal(JSON.stringify(status).includes("TOPSECRET"), false);
  assert.equal(JSON.stringify(status).includes("raw"), false);
});
