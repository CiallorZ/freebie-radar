import assert from "node:assert/strict";
import { test } from "node:test";

// 生成器直接在 Node 运行，不属于 TypeScript 编译入口。
const scriptUrl = new URL("../scripts/release-notes.mjs", import.meta.url);
const { changelogSection, validateReleaseNotes }: {
  changelogSection: (markdown: string, tag: string) => { date: string; notes: string };
  validateReleaseNotes: (body: string, tag: string, changelog: { date: string; notes: string }) => void;
} = await import(scriptUrl.href);

const tag = "v1.6.0";
const summary = "站点可选择是否要求登录。";
const changes = [
  summary, "", "### 新增：登录选项", "", "- 配置登录墙", "  保留原有订阅", "",
  "修复：", "", "- 修复回调", "", "迁移：备份数据。", "",
].join("\n");
const header = "## v1.6.0 — 2026-12-08";
const repo = "https://github.com/ZiChuanLan/freebie-radar";
const addCommit = `* feat(auth): 登录选项 · [1234567](${repo}/commit/1234567)`;
const fixCommit = `* fix(auth): 修复回调 · [abcdef0](${repo}/commit/abcdef0)`;
const changelog = changelogSection(`${header}\n\n${changes}`, tag);
const body = [
  header, "", summary, "", "### 新增", "", "#### 新增：登录选项", "", "- 配置登录墙", "  保留原有订阅", "",
  "### 修复", "", "- 修复回调", "", "### 其他 / 内部改动", "", "迁移：备份数据。", "",
  "### 提交", "", addCommit, fixCommit, "", "## 镜像", "", "`zichuanlan/freebie-radar:v1.6.0`", "",
  `**Full Changelog**: ${repo}/compare/v1.5.0...v1.6.0`, "",
].join("\n");

for (const versionHeading of [
  header,
  "## 2026-12-08 · v1.6.0",
  "  ##　v1.6.0－2026-12-08\t",
  "## v1.6.0 - 2026-12-08",
  "\t## 2026-12-08 ･ v1.6.0　",
  "## 2026-12-08．v1.6.0",
]) {
  test(`CHANGELOG 解析版本标题：${versionHeading.trim()}`, () => {
    const md = `${versionHeading}\r\n\r\n### 登录选项\r\n\r\n- 配置登录墙\r\n  保留原有订阅\r\n\r\n  ## v1.5.0 — 2026-12-07\r\n\r\n### 不属于该版本`;
    const result = changelogSection(md, tag);
    assert.equal(result.date, "2026-12-08");
    assert.match(result.notes, /^登录选项。\n\n### 新增\n\n#### 登录选项\n\n- 配置登录墙\n  保留原有订阅$/m);
    assert.doesNotMatch(result.notes, /不属于该版本|### 其他/);
  });
}

test("CHANGELOG 版本必须整号匹配；未找到时报错", () => {
  const similar = ["v1.6", "v1.60", "v1.6.00", "v1.60.0", "v1.6.0-rc.1"].map((version) =>
    `## ${version} — 2026-12-01\n\n### 不能选错版本\n\n- 另一版功能\n\n`,
  ).join("");
  assert.throws(() => changelogSection(similar, tag), /找不到 v1\.6\.0/);
  const result = changelogSection(`${similar}${header}\n\n${changes}`, tag);
  assert.equal(result.date, "2026-12-08");
  assert.doesNotMatch(result.notes, /另一版功能/);
  assert.match(result.notes, /配置登录墙/);
});

test("CHANGELOG 的版本存在但没有三级小节时不得发版", () => {
  assert.throws(() => changelogSection(`${header}\n\n修复：\n\n- 只有列表`, tag), /没有 ### 小节/);
});

test("校验接受包含完整 CHANGELOG、镜像、对比链接和逐行提交的正文", () => {
  assert.doesNotThrow(() => validateReleaseNotes(body, tag, changelog));
  assert.doesNotThrow(() => validateReleaseNotes(body.replace("登录选项 ·", "**登录选项** ·"), tag, changelog));
});

for (const [name, broken, error] of [
  ["整份压平", body.replaceAll("\n", " "), /版本标题/],
  ["提交标题与条目挤在一行", body.replace("### 提交\n\n* ", "### 提交 * "), /独立的 ### 提交/],
  ["同一行有多条提交", body.replace(`${addCommit}\n${fixCommit}`, `${addCommit} ${fixCommit}`), /每行一条/],
  ["丢失 CHANGELOG 小节", body.replace("### 修复\n\n- 修复回调\n\n", ""), /未完整保留 CHANGELOG/],
  ["丢失同一小节中的正文", body.replace("  保留原有订阅\n", ""), /未完整保留 CHANGELOG/],
  ["有拼接分割线", body.replace("### 提交", "---\n\n### 提交"), /分割线/],
  ["没有镜像", body.replace("## 镜像\n", ""), /独立的 ## 镜像/],
  ["没有对比链接", body.replace(/^\*\*Full Changelog\*\*: .*$/m, ""), /缺少.*Full Changelog/],
] as const) {
  test(`校验拒绝坏正文：${name}`, () => {
    assert.notEqual(broken, body);
    assert.throws(() => validateReleaseNotes(broken, tag, changelog), error);
  });
}
