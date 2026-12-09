# 发版与更新日志

版本号写在 `package.json`（`/health` 的 `version` 取自它），对应 `vX.Y.Z` 的 git tag，
Release 正文由脚本生成，不手写。

## 发版流程

```bash
# 1. CHANGELOG.md：把「未发布」那一节改成 `## v1.5.0 — 2026-12-07`
# 2. package.json 的 version 改成 1.5.0
pnpm test && pnpm typecheck && pnpm i18n:check

git add CHANGELOG.md package.json <改动的文件>
git commit -m "chore(release): v1.5.0"
git tag v1.5.0
git push origin main --tags
```

推 tag 之后 `.github/workflows/release.yml` 会生成并校验正文，通过后才创建或更新 Release；
同时 `docker.yml` 构建 `zichuanlan/freebie-radar:v1.5.0`（多架构 amd64/arm64）。
旧 tag 的正文需要回填时，用 main 上的生成器在本地预览和校验，再用 `gh release edit`，不重打 tag。

## 正文结构

正文取自 CHANGELOG 和 git 历史，使用同一份中文模板：

```markdown
## v1.5.0 — 2026-12-07

一句话摘要。

### 新增

- …

### 修复

- …

### 其他 / 内部改动

- …

### 提交

* <commit 标题> — @<作者> · [短 sha](…)

## 贡献者

* @someone · 2 次提交

### 首次贡献

* @someone · 首次贡献 [#10](…)

## 镜像

`zichuanlan/freebie-radar:v1.5.0`

**Full Changelog**: https://github.com/ZiChuanLan/freebie-radar/compare/v1.4.0...v1.5.0
```

- CHANGELOG 版本标题也接受旧格式 `## 2026-12-07 · v1.5.0`。版本缺失或没有 `###` 小节时停止发版。
- 版本正文可先写一行摘要，再写 `### 新增：…`、`### 修复：…` 或 `### 其他：…`。
  生成器按类别归组，保留小节正文与换行；无其他改动时省略对应标题。写出的正文还会独立校验，拒绝压平、漏小节或含 `---` 分割线的文件。
- 提交逐行链接至 commit，跳过 `chore(release):` 等发版提交。仓库 owner 不写 `@` 署名；
  有外部贡献者时才列 `## 贡献者`，首次贡献仍优先链接至对应 PR。
- 对比基线取 `git describe --tags --abbrev=0 <tag>^`，即最近的祖先 tag；
  tag 打在非主干分支上时可以用 `--prev` 手动指定。

## 归属规则

| 情况 | 归到 |
| --- | --- |
| 邮箱是 `123456+login@users.noreply.github.com` | 该 `login`（大小写按数字前缀那份） |
| 邮箱是 `login@users.noreply.github.com`（无前缀） | `login`，大小写回退到仓库 owner |
| 邮箱以 `@local` 结尾，或作者名是 `pi` / `YG` / `T3 Code` | 仓库 owner（跑在这台机器上的 agent，不是外部贡献者） |
| `github@nohara.eu.org`、`fjcqv@qq.com` | `noir017`、`fjcqv`（`EMAIL_ALIASES` 显式表） |
| 作者名本身就是合法 GitHub 登录名 | 用作者名 |

「首次贡献」按**登录名**判：取该人全量历史里最早一次提交，若晚于对比基线的提交位置就算新人。
同一个人换邮箱不会被判成新人。

## 本地预览与回填

```bash
# 打印某个 tag 的正文，不发任何请求
pnpm release:notes --tag v1.4.0

# 写到文件，再手动更新既有 Release
pnpm release:notes --tag v1.4.0 --out /tmp/notes.md
pnpm release:notes --tag v1.4.0 --check /tmp/notes.md
gh release edit v1.4.0 --notes-file /tmp/notes.md
```

脚本只读本地 git 与 `CHANGELOG.md`，不访问网络，也不修改仓库。
