#!/usr/bin/env node
/**
 * 生成 GitHub Release 正文。
 *
 * 用 CHANGELOG 的分节与 git 提交生成统一的中文正文，也可独立校验待发布的文件。
 *
 * 用法：
 *   node scripts/release-notes.mjs --tag v1.4.0
 *   node scripts/release-notes.mjs --tag v1.4.0 --out notes.md
 *   node scripts/release-notes.mjs --tag v1.4.0 --prev v1.3.1   # 手动指定对比基线
 *   node scripts/release-notes.mjs --tag v1.4.0 --check notes.md
 *
 * 归属规则（谁算贡献者、谁算机器人、谁算首次贡献）见 docs/release.md。
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_BOT_NAMES = new Set(["pi", "YG", "T3 Code"]);
const EMAIL_ALIASES = new Map([
  ["github@nohara.eu.org", "noir017"],
  ["fjcqv@qq.com", "fjcqv"],
]);
const SKIP_SUBJECT = /^(chore\(release\)|chore:\s*(release|bump)|Release\s+v?\d)/i;
const IMAGE = "zichuanlan/freebie-radar";
let preferredCache = null; // 懒加载：登录名大小写偏好表，见 canonicalLogin

let owner, repo;

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tag = opts.tag || process.env.GITHUB_REF_NAME || "";
  if (!tag) die("缺少 --tag（或环境变量 GITHUB_REF_NAME）");

  const changelog = changelogSection(readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8"), tag);
  if (opts.check) {
    if (typeof opts.check !== "string") die("--check 需要指定正文文件");
    validateReleaseNotes(readFileSync(path.resolve(ROOT, opts.check), "utf8"), tag, changelog);
    process.stderr.write(`正文格式校验通过：${tag}\n`);
    return;
  }

  ({ owner, repo } = repoSlug());
  const prev = opts.prev ? opts.prev : nearestTag(`${tag}^`);
  const commits = commitsIn(prev ? `${prev}..${tag}` : tag);
  const contributors = collectContributors(commits);
  const newContributors = findNewContributors(commits, prev);
  const body = render({ tag, prev, commits, contributors, newContributors, changelog });
  validateReleaseNotes(body, tag, changelog);

  if (opts.out) {
    writeFileSync(path.resolve(ROOT, opts.out), body + "\n", "utf8");
    process.stderr.write(`已写入 ${opts.out}（${body.split("\n").length} 行）\n`);
  } else {
    process.stdout.write(body + "\n");
  }
}

/* ---------------------------------------------------------------- git 读取 */

function git(argv) {
  try {
    return execFileSync("git", argv, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    const stderr = error && error.stderr ? String(error.stderr).trim() : String(error && error.message);
    die(`git ${argv.join(" ")} 失败：${stderr}`);
  }
}

function nearestTag(ref) {
  try {
    const out = execFileSync("git", ["describe", "--tags", "--abbrev=0", ref], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null; // 首个 tag：没有可比对的基线
  }
}

function repoSlug() {
  const raw = (process.env.GITHUB_REPOSITORY || git(["remote", "get-url", "origin"]) || "").trim();
  // Actions 里的 GITHUB_REPOSITORY 就是 owner/repo，不带主机名；先按这种裸形式认，
  // 认不出再退回从 remote URL 里取 github.com 后面的路径。
  const bare = /^([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(raw);
  if (bare) return { owner: bare[1], repo: bare[2] };
  const match = /github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(raw);
  if (!match) die(`认不出 GitHub 仓库地址：${raw}`);
  return { owner: match[1], repo: match[2] };
}

/* ------------------------------------------------------- CHANGELOG 与提交 */

const VERSION_FIRST = /^##\s+v?(\d+\.\d+\.\d+)\s*[—–－﹣-]\s*(\d{4}-\d{2}-\d{2})$/;
const DATE_FIRST = /^##\s+(\d{4}-\d{2}-\d{2})\s*[·・･‧．.]\s*v?(\d+\.\d+\.\d+)$/;
const CHANGE_HEADINGS = ["新增", "修复", "其他 / 内部改动"];

export function changelogSection(markdown, tag) {
  const version = /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
  if (!version) throw new Error(`无效的版本标签 ${tag}（需为 vX.Y.Z）`);

  const lines = markdown.split(/\r?\n/);
  let date;
  const start = lines.findIndex((line) => {
    const heading = line.trim();
    const modern = VERSION_FIRST.exec(heading);
    const legacy = DATE_FIRST.exec(heading);
    if ((modern?.[1] ?? legacy?.[2]) !== version) return false;
    date = modern?.[2] ?? legacy?.[1];
    return true;
  });
  if (start === -1) throw new Error(`CHANGELOG.md 找不到 ${tag} 对应的版本标题`);

  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^##\s/.test(line.trimStart()));
  return { date, notes: formatChangelog(end === -1 ? rest : rest.slice(0, end), tag) };
}

function formatChangelog(lines, tag) {
  const intro = [];
  const sections = [];
  let body = intro;
  for (const line of lines) {
    const heading = /^ {0,3}###[ \t]+(\S.*?)\s*$/.exec(line)?.[1];
    const label = /^(新增|修复|其他|内部改动)[：:][ \t]*$/.exec(line)?.[1];
    const migration = /^迁移[：:]/.test(line);
    if (heading || label || migration) {
      body = migration ? [line] : [];
      sections.push({ heading, title: heading ?? label ?? "迁移", body });
    } else {
      body.push(line);
    }
  }
  const first = sections.find((section) => section.heading);
  if (!first) throw new Error(`CHANGELOG.md 的 ${tag} 没有 ### 小节`);

  const highlight = CHANGE_HEADINGS.includes(first.title)
    ? first.body.find((line) => line.trim())?.trim().replace(/^[-*+]\s+/, "") || first.title
    : first.title.replace(/^(?:新增|修复|功能|加固|其他)[：:]\s*/, "");
  const summary = takeSummary(intro) ?? takeSummary(first.body) ??
    (/[。！？.!?]$/.test(highlight) ? highlight : `${highlight}。`);
  const groups = [[], [], []];
  const remainingIntro = intro.join("\n").trim();
  if (remainingIntro) groups[2].push(remainingIntro);
  for (const section of sections) {
    const group = /^(修复|加固)/.test(section.title) ? 1
      : /^(其他|内部|性能|运维|维护|文档|测试|实测|迁移|已知)/.test(section.title) ? 2 : 0;
    const title = section.heading && section.heading !== CHANGE_HEADINGS[group] ? `#### ${section.heading}` : "";
    const content = [title, section.body.join("\n").trim()].filter(Boolean).join("\n\n");
    if (content) groups[group].push(content);
  }

  const notes = [summary];
  for (const [index, title] of CHANGE_HEADINGS.entries()) {
    if (index < 2 || groups[index].length) {
      notes.push(`### ${title}`, groups[index].join("\n\n") || "- 无。");
    }
  }
  return notes.join("\n\n");
}

function takeSummary(lines) {
  const index = lines.findIndex((line) => line.trim());
  if (index === -1 || lines[index + 1]?.trim()) return null;
  const line = lines[index].trim();
  if (/^(?:[-*+#]|\d+\.)\s/.test(line) || !/[。！？.!?]$/.test(line)) return null;
  lines.splice(index, 1);
  return line;
}

function commitsIn(range) {
  const format = "%H%x1f%an%x1f%ae%x1f%s";
  const out = git(["log", "--no-merges", "--reverse", `--format=${format}`, range]);
  if (!out) return [];
  return out
    .split("\n")
    .map((line) => {
      const [sha, author, email, subject] = line.split("\x1f");
      return { sha, author, email, subject: subject || "" };
    })
    .filter((commit) => commit.sha && !SKIP_SUBJECT.test(commit.subject))
    .map((commit) => {
      const pr = /\(#(\d+)\)\s*$/.exec(commit.subject) || /\s#(\d+)\s*$/.exec(commit.subject);
      const subject = commit.subject.replace(/\s*\(#\d+\)\s*$/, "").trim();
      return {
        ...commit,
        subject,
        login: canonicalLogin(loginOf(commit.author, commit.email)),
        pr: pr ? Number(pr[1]) : null,
      };
    });
}

function loginOf(author, email) {
  const alias = EMAIL_ALIASES.get(email);
  if (alias) return alias;
  if (FAKE_BOT_NAMES.has(author) || email.endsWith("@local")) return owner;
  const noreply = /^(?:\d+\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/.exec(email);
  if (noreply) return noreply[1];
  if (/^[A-Za-z0-9][A-Za-z0-9-]{1,38}$/.test(author)) return author;
  return owner;
}

/**
 * GitHub 登录名大小写敏感：同一个人的邮箱可能一条是 `139305401+ZiChuanLan@…`，
 * 另一条是 `zichuanlan@…`（无数字前缀）。优先用仓库 owner 与带数字前缀的那份写法。
 */
function canonicalLogin(login) {
  if (login.toLowerCase() === owner.toLowerCase()) return owner;
  preferredCache ||= preferredLogin(git(["log", "--format=%ae"]).split("\n"));
  return preferredCache.get(login.toLowerCase()) || login;
}

function preferredLogin(logins) {
  const map = new Map();
  map.set(owner.toLowerCase(), owner);
  for (const [email, login] of EMAIL_ALIASES) map.set(login.toLowerCase(), login);
  for (const email of logins) {
    const numbered = /^\d+\+([A-Za-z0-9-]+)@users\.noreply\.github\.com$/.exec(email);
    if (numbered) map.set(numbered[1].toLowerCase(), numbered[1]);
  }
  return map;
}


/* -------------------------------------------------------------- 贡献者 */

function collectContributors(commits) {
  const map = new Map();
  for (const commit of commits) {
    const entry = map.get(commit.login) || { login: commit.login, count: 0, first: commit };
    entry.count += 1;
    map.set(commit.login, entry);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.login.localeCompare(b.login));
}

function findNewContributors(commits, base) {
  if (!base) return [];
  // 首次贡献按「登录名」判，不按邮箱：同一个人换邮箱（zichuanlan@ 无数字前缀的那份）
  // 会被误判成新人，所以先把整段历史的每次提交都归到登录名，再取每人最早出现的位置。
  const history = git(["log", "--reverse", "--format=%H%x1f%ae%x1f%an"])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, email, author] = line.split("\x1f");
      return { sha, login: canonicalLogin(loginOf(author, email)) };
    });
  const baseIndex = history.findIndex((entry) => entry.sha === shaOf(base));
  if (baseIndex === -1) return [];

  const firstSeen = new Map();
  history.forEach((entry, index) => {
    if (!firstSeen.has(entry.login)) firstSeen.set(entry.login, index);
  });

  const firstInRange = new Map();
  for (const commit of commits) {
    if (!firstInRange.has(commit.login)) firstInRange.set(commit.login, commit);
  }

  return [...firstInRange.entries()]
    .filter(([login]) => (firstSeen.get(login) ?? Number.MAX_SAFE_INTEGER) > baseIndex)
    .sort((a, b) => firstSeen.get(a[0]) - firstSeen.get(b[0]))
    .map(([login, first]) => ({
      login,
      ref: first.pr ? `#${first.pr}` : first.sha.slice(0, 7),
      url: first.pr
        ? `https://github.com/${owner}/${repo}/pull/${first.pr}`
        : `https://github.com/${owner}/${repo}/commit/${first.sha}`,
    }));
}

function shaOf(ref) {
  return git(["rev-parse", `${ref}^{commit}`]); // 注解 tag 的 sha 是 tag 对象，必须剥到 commit
}

/* ---------------------------------------------------------------- 输出 */

function render({ tag: currentTag, prev: base, commits, contributors, newContributors, changelog }) {
  const lines = [];
  const baseUrl = `https://github.com/${owner}/${repo}`;
  // 仓库 owner 自己不用署名：既没信息量，GitHub 又会把「提到自己」渲染成高亮，
  // 维护者看自己的 release 时满屏黄块
  const others = contributors.filter((contributor) => contributor.login !== owner);

  lines.push(`## ${currentTag} — ${changelog.date}`, "", changelog.notes, "", "### 提交", "");
  for (const commit of commits) {
    const author = commit.login === owner ? "" : ` — @${commit.login}`;
    lines.push(`* ${commit.subject}${author} · [${commit.sha.slice(0, 7)}](${baseUrl}/commit/${commit.sha})`);
  }

  if (others.length) {
    lines.push("", "## 贡献者", "");
    for (const contributor of others) {
      lines.push(`* @${contributor.login} · ${contributor.count} 次提交`);
    }
    const first = newContributors.filter((contributor) => contributor.login !== owner);
    if (first.length) {
      lines.push("", "### 首次贡献", "");
      for (const contributor of first) {
        lines.push(`* @${contributor.login} · 首次贡献 [${contributor.ref}](${contributor.url})`);
      }
    }
  }

  lines.push("", "## 镜像", "", `\`${IMAGE}:${currentTag}\``);
  lines.push(
    "",
    base
      ? `**Full Changelog**: ${baseUrl}/compare/${base}...${currentTag}`
      : `**Full Changelog**: ${baseUrl}/releases/tag/${currentTag}`,
  );

  return lines.join("\n");
}

export function validateReleaseNotes(body, tag, changelog) {
  const lines = body.trimEnd().split(/\r?\n/);
  if (lines[0] !== `## ${tag} — ${changelog.date}`) throw new Error(`正文缺少独立的 ${tag} 版本标题`);
  if (lines.some((line) => /^-{3,}$/.test(line.trim()))) throw new Error("正文不能包含 --- 分割线");

  const commits = lines.indexOf("### 提交");
  const image = lines.indexOf("## 镜像");
  if (commits === -1) throw new Error("正文缺少独立的 ### 提交 标题");
  if (image <= commits) throw new Error("正文缺少独立的 ## 镜像 标题或顺序错误");
  if (!/^\*\*Full Changelog\*\*: https:\/\/\S+$/.test(lines.at(-1))) {
    throw new Error("正文末尾缺少独立的 **Full Changelog** 链接");
  }
  if (lines.slice(image + 1, -1).join("\n").trim() !== `\`${IMAGE}:${tag}\``) {
    throw new Error(`正文缺少 ${tag} 镜像标签`);
  }
  if (lines.slice(1, commits).join("\n").trim() !== changelog.notes) {
    throw new Error("正文未完整保留 CHANGELOG.md 小节");
  }

  const contributors = lines.indexOf("## 贡献者");
  const end = contributors > commits && contributors < image ? contributors : image;
  for (const line of lines.slice(commits + 1, end)) {
    if (line.trim() && (!line.startsWith("* ") || /(?:^|\s)\* +/.test(line.slice(2)))) {
      throw new Error("### 提交 段落必须每行一条，不能把多条提交挤在同一行");
    }
  }
}

/* ---------------------------------------------------------------- 小工具 */

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      parsed[key] = next;
      index += 1;
    } else {
      parsed[key] = true;
    }
  }
  return parsed;
}

function die(message) {
  process.stderr.write(`release-notes: ${message}\n`);
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    die(error.message);
  }
}
