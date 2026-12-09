import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * 登录墙的首屏短路判定（issue #30 评审必修 2）。
 *
 * 关键约束：开登录墙且未登录时，普通 tab 一律渲染登录墙；只有 `#admin`（管理入口）
 * 放行，站长在那儿用 ADMIN_TOKEN 进管理区——不是绕过登录墙的成员权限。
 */

const { shouldShowLoginWall } = await import("../src/web/src/lib/loginWall.ts");

test("登录墙 + 未登录 + 普通 tab → 显示登录墙", () => {
  for (const adminEntry of [false]) {
    assert.equal(shouldShowLoginWall({ loginRequired: true, signedIn: false, adminEntry }), true);
  }
});

test("登录墙 + 未登录 + 管理入口 → 不短路（ADMIN_TOKEN 表单要能出现）", () => {
  assert.equal(shouldShowLoginWall({ loginRequired: true, signedIn: false, adminEntry: true }), false);
});

test("已登录（成员或 ADMIN_TOKEN 已通过）→ 任何 tab 都不显示登录墙", () => {
  assert.equal(shouldShowLoginWall({ loginRequired: true, signedIn: true, adminEntry: false }), false);
  assert.equal(shouldShowLoginWall({ loginRequired: true, signedIn: true, adminEntry: true }), false);
});

test("未开登录墙 → 永远不显示登录墙（关闭开关时行为与改动前一致）", () => {
  assert.equal(shouldShowLoginWall({ loginRequired: false, signedIn: false, adminEntry: false }), false);
  assert.equal(shouldShowLoginWall({ loginRequired: false, signedIn: false, adminEntry: true }), false);
  assert.equal(shouldShowLoginWall({ loginRequired: false, signedIn: true, adminEntry: false }), false);
});
