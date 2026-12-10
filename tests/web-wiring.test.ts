import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * App.tsx 的**接线**回归测试（审查报告 web.md P2-3 / TEAM-REVIEW P2-2）。
 *
 * 为什么需要它：tests/feed-query.test.ts 测的是 helper 本身（personalStateWritePath /
 * personalizeQueryFlag / personalStateAvailable），能抓到 helper 被改坏，但抓不到
 * 「helper 是对的、App.tsx 忘了接」——把 personalizeQueryFlag 的第三参改回 Boolean(me)、
 * 或把 DigestPanel 的 canLike 删掉，那些测试仍然全绿。
 *
 * 这里用 TypeScript 编译器 API 静态解析 App.tsx（不渲染组件、不引入 jsdom/esbuild），钉住：
 *   1. 每个渲染 Item 的组件都收到 `canLike={canLike}`（自建站/登录用户要能看到点赞入口）；
 *   2. `personalizeQueryFlag` 第三参是 `canPersonalize`（否则自建站永远不发 personal=1）；
 *   3. `FeedToolbar` 的 `canPersonalize` 来自 `canPersonalize`；
 *   4. `patch()` 成功后刷新 `digestDetail`（P1-7：日报页点赞图标永不更新的根因），
 *      且 `digestDetail` 在 useCallback 依赖数组里（否则闭包永远用旧值）；
 *   5. `patch()` / `markVisibleRead()` 的写入落点走 `personalStateWritePath`
 *      （P1-1 前端落点：自建站未登录必须写 /api/self/*，不能写管理写入口 /api/items/*）。
 *
 * 本机沙箱禁止带管道的子进程（spawn EPERM），tsx/esbuild 起不来，这才改用纯静态断言；
 * WIRING_FILE 可指向一份故意改坏的副本做反证。
 */

const appFile = process.env.WIRING_FILE
  ? resolve(process.cwd(), process.env.WIRING_FILE)
  : fileURLToPath(new URL("../src/web/src/App.tsx", import.meta.url));
const src = readFileSync(appFile, "utf8");
const sf = ts.createSourceFile(appFile, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const where = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
const text = (node: ts.Node): string => node.getText(sf);

type RenderPoint = { label: string; tag: string; attrs: Map<string, string> };

const RENDER_TAGS = new Set(["CompactRow", "ItemCard", "ItemDetailDrawer", "DigestPanel", "FeedToolbar"]);
const renderPoints: RenderPoint[] = [];
const personalizeFlags: { label: string; third: string }[] = [];
const callbacks = new Map<string, ts.CallExpression>();
/**
 * 变量声明（name → 初始化表达式文本）：用来钉住 canLike / canPersonalize 的**定义**。
 * 注意这些定义在 App() 函数体内（不是模块顶层），所以按「所有 Identifier 变量声明」收集；
 * 同名的局部变量在真实代码里不会重复出现，若将来出现会被后写入者覆盖——测试会以断言失败暴露。
 */
const topLevelConsts = new Map<string, { label: string; init: string }>();

const walk = (node: ts.Node): void => {
  if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
    const tag = text(node.tagName);
    if (RENDER_TAGS.has(tag)) {
      const attrs = new Map<string, string>();
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr)) continue;
        attrs.set(text(attr.name), attr.initializer ? text(attr.initializer) : "");
      }
      renderPoints.push({ label: tag + "@" + where(node), tag, attrs });
    }
  }
  // const xxx = <表达式>：只收初始化器是「调用 / 标识符」的（跳过对象/数组等无关声明）
  if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && ts.isIdentifier(node.name) && node.initializer) {
    topLevelConsts.set(node.name.text, { label: node.name.text + "@" + where(node), init: text(node.initializer).trim() });
  }
  if (ts.isCallExpression(node)) {
    if (text(node.expression) === "personalizeQueryFlag") {
      personalizeFlags.push({ label: "personalizeQueryFlag@" + where(node), third: node.arguments[2] ? text(node.arguments[2]) : "" });
    }
    if (text(node.expression) === "useCallback") {
      const parent = node.parent;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) callbacks.set(parent.name.text, node);
    }
  }
  ts.forEachChild(node, walk);
};
walk(sf);

function findCallback(name: string): ts.CallExpression {
  const call = callbacks.get(name);
  assert.ok(call, `App.tsx 里找不到 \`const ${name} = useCallback(...)\`——接线测试已失效，请同步更新本测试`);
  return call;
}

function callbackBody(name: string, call: ts.CallExpression): ts.Node {
  const fn = call.arguments[0];
  assert.ok(
    fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)),
    `${name} 的第一个参数不是函数字面量，接线测试无法断言`,
  );
  return fn;
}

function collect<T extends ts.Node>(root: ts.Node, guard: (node: ts.Node) => node is T): T[] {
  const out: T[] = [];
  const scan = (node: ts.Node): void => {
    if (guard(node)) out.push(node);
    ts.forEachChild(node, scan);
  };
  scan(root);
  return out;
}

const isCall = (node: ts.Node): node is ts.CallExpression => ts.isCallExpression(node);
const isIf = (node: ts.Node): node is ts.IfStatement => ts.isIfStatement(node);

test("App 的每个 Item 渲染点都接 canLike={canLike}", () => {
  const tags = new Set(renderPoints.map((p) => p.tag));
  for (const tag of ["CompactRow", "ItemCard", "ItemDetailDrawer", "DigestPanel"]) {
    assert.ok(tags.has(tag), `App.tsx 里找不到 <${tag}> 渲染点——接线测试已失效，请同步更新本测试`);
  }
  for (const point of renderPoints) {
    if (point.tag === "FeedToolbar") continue;
    assert.equal(
      point.attrs.get("canLike"),
      "{canLike}",
      `${point.label} 的 canLike 不是 {canLike} → 点赞按钮在自建站/登录用户下不出现（或漏透传）`,
    );
  }
});

test("personalizeQueryFlag 第三个参数是 canPersonalize", () => {
  assert.ok(personalizeFlags.length > 0, "App.tsx 里找不到 personalizeQueryFlag 调用——接线测试已失效，请同步更新本测试");
  for (const call of personalizeFlags) {
    assert.equal(
      call.third,
      "canPersonalize",
      call.label + " 第三参不是 canPersonalize → 自建站未登录时永远不发 personal=1，个性化排序不生效",
    );
  }
});

test("FeedToolbar 的 canPersonalize 来自 canPersonalize", () => {
  const toolbars = renderPoints.filter((p) => p.tag === "FeedToolbar");
  assert.ok(toolbars.length > 0, "App.tsx 里找不到 <FeedToolbar> 渲染点——接线测试已失效，请同步更新本测试");
  for (const toolbar of toolbars) {
    assert.equal(toolbar.attrs.get("canPersonalize"), "{canPersonalize}", toolbar.label + " 的 canPersonalize 不是 {canPersonalize}");
  }
});

test("patch() 成功后刷新每日精选 digestDetail（P1-7）", () => {
  const call = findCallback("patch");
  const fn = callbackBody("patch", call);

  // 失败分支之后的语句才是「成功分支」：卡片上「点完赞图标不变」的正因就是这里漏了 digestDetail。
  const guards = collect(fn, isIf).filter((stmt) => text(stmt.expression).trim() === "!res.ok");
  assert.equal(guards.length, 1, `patch() 里应当恰有一个 if (!res.ok) 失败分支，实际 ${guards.length} 个，接线测试已失效`);
  const successStart = guards[0]!.getEnd();

  const reloads = collect(fn, isCall)
    .filter((inner) => ts.isPropertyAccessExpression(inner.expression) && inner.expression.name.text === "reload")
    .filter((inner) => inner.getStart(sf) >= successStart)
    .map((inner) => text(inner.expression));
  assert.ok(
    reloads.includes("digestDetail.reload"),
    "patch() 成功分支刷新了 [" + reloads.join(", ") + "]，缺 digestDetail.reload() → 每日精选页点赞后图标永远不变（P1-7）",
  );

  const deps = call.arguments[1];
  assert.ok(deps && ts.isArrayLiteralExpression(deps), "patch 的 useCallback 缺依赖数组");
  const depNames = deps.elements.map((el) => text(el));
  assert.ok(
    depNames.includes("digestDetail"),
    "patch 的依赖数组缺 digestDetail（当前 [" + depNames.join(", ") + "]）→ 闭包会一直用旧的 digestDetail，reload 可能打不到当前日期",
  );
  // 「成功分支里有 tab」只是一半：方向错了（=== 写成 !==）照样满足它，
  // 而 P1-7 的语义正是「当前在日报页才 reload」。所以这里断言**比较方向**：
  // 找到 if (tab ...) 的实现，其 operatorToken 必须是 === 且右侧是字符串字面量 "digest"。
  const tabIfs = collect(fn, isIf).filter((stmt) => /^tab\b/.test(text(stmt.expression).trim()) || /^tab\s*[!=]==?\s*"/.test(text(stmt.expression).trim()));
  assert.equal(tabIfs.length, 1, "patch() 成功分支里应当恰有一个 if (tab ...) 判断，实际 " + tabIfs.length + " 个（接线测试已失效）");
  const cond = tabIfs[0]!.expression;
  assert.ok(ts.isBinaryExpression(cond), "patch() 里 if (tab ...) 的条件不是二元比较，接线测试无法断言方向");
  assert.equal(cond.operatorToken.kind, ts.SyntaxKind.EqualsEqualsEqualsToken, "if (tab ...) 的比较方向必须是 ===（写成 !== 会让「不在日报页时 reload、在日报页时不 reload」，P1-7 回归）");
  assert.equal(text(cond.right).trim(), '"digest"', "if (tab ...) 必须判断 tab === \"digest\"，实际右侧是 " + text(cond.right).trim());
  if (/\btab\b/.test(src.slice(successStart, fn.getEnd()))) {
    assert.ok(depNames.includes("tab"), "成功分支里按 tab 做了判断却没把 tab 放进依赖数组（[" + depNames.join(", ") + "]）");
  }
});

test("patch() / markVisibleRead() 的个人状态写入落点走 personalStateWritePath（P1-1 前端）", () => {
  // 自建站未登录时不能写 /api/items/*（那是管理写入口，production 下被门禁拦死），
  // 也不能硬编码路径：落点规则收在 lib/feedQuery.ts 里，App 只负责调用它。
  const patchCall = findCallback("patch");
  const patchFn = callbackBody("patch", patchCall);
  const patchFetches = collect(patchFn, isCall)
    .filter((inner) => text(inner.expression) === "fetch")
    .map((inner) => (inner.arguments[0] ? text(inner.arguments[0]).trim() : ""));
  assert.ok(patchFetches.includes("url"), `patch() 里找不到 fetch(url, ...)（实际 [${patchFetches.join(", ")}]）`);
  const initializers = new Map<string, string>();
  for (const decl of collect(patchFn, (n): n is ts.VariableDeclaration => ts.isVariableDeclaration(n))) {
    const init = decl.initializer;
    if (init && ts.isIdentifier(decl.name)) initializers.set(decl.name.text, text(init).trim());
  }
  const patchWritePath = initializers.get("url") ?? "";
  // 参数来源也要钉住：正则里的 .* 会放过 personalStateWritePath(false) —— 那等于永远写 /api/self，
  // 已登录用户的状态会落到 items 全局列（写一处读另一处，点完收藏当场消失）。
  assert.match(
    patchWritePath,
    /^personalStateWritePath\(Boolean\(me\)\)\.item\(id\)$/,
    `patch() 写入落点不是 personalStateWritePath(Boolean(me)).item(id)（实际 "${patchWritePath}"）→ 登录态判据丢失或落点被写死`,
  );

  const readCall = findCallback("markVisibleRead");
  const readFn = callbackBody("markVisibleRead", readCall);
  const batchFetches = collect(readFn, isCall)
    .filter((inner) => text(inner.expression) === "fetch")
    .map((inner) => (inner.arguments[0] ? text(inner.arguments[0]).trim() : ""));
  assert.ok(
    batchFetches.some((arg) => /^personalStateWritePath\(Boolean\(me\)\)\.batch$/.test(arg)),
    "markVisibleRead() 的批量写入落点不是 personalStateWritePath(Boolean(me)).batch（实际 [" + batchFetches.join(", ") + "]）→ 登录态判据丢失或落点被写死",
  );
});
/* ------------------------------------------------------------------ *
 * R3 补强（审查 r3-web W-1 + W-2）
 *
 * 上面几条只能证明「接线到了变量」和「落点调用长得像」，抓不到两类回归：
 *   1. canLike / canPersonalize 的**定义**被改回旧口径（= 本分支要修的自建站 bug），
 *   2. if (tab === "digest") 的比较方向被写反（P1-7 的修复反向）。
 * 这两处此前都做过变异验证：改坏之后 5/5 全绿。下面三条把它们钉死。
 * ------------------------------------------------------------------ */

test("canLike / canPersonalize 的定义来自 personalStateAvailable（不是登录态或站点形态）", () => {
  const ready = topLevelConsts.get("personalStateReady");
  assert.ok(ready, "App.tsx 里找不到 const personalStateReady —— 接线测试已失效，请同步更新本测试");
  // 第一参必须是 isPublicSite、第二参必须是 Boolean(me)；第三参是自建站的管理门禁
  // （配了 ADMIN_TOKEN 且未解锁时为真，见 R3-P2-4），第四参是「站点是否开启登录」——
  // 开了登录的自建站上匿名访客不是站长本人，个人状态写了也读不回（必改第 6 条），所以必须置灰。
  assert.match(
    ready.init,
    /^personalStateAvailable\(isPublicSite, Boolean\(me\), adminGateActive, Boolean\(bootData\?\.loginEnabled\)\)$/,
    `personalStateReady 必须等于 personalStateAvailable(isPublicSite, Boolean(me), adminGateActive, Boolean(bootData?.loginEnabled))（实际 "${ready.init}"）→ 要么自建站被登录态关掉点赞，要么开了登录的匿名访客点了必失败`,
  );
  for (const name of ["canLike", "canPersonalize"]) {
    const decl = topLevelConsts.get(name);
    assert.ok(decl, `App.tsx 里找不到顶层 const ${name} —— 接线测试已失效，请同步更新本测试`);
    assert.equal(
      decl.init,
      "personalStateReady",
      `${name} 必须直接派生自 personalStateReady（实际 "${decl.init}"）→ 改回 isPublicSite && Boolean(me) 会让自建站点不了赞`,
    );
  }
});

test("patch() / markVisibleRead() 的写入落点必须显式带上登录态判据（参数来源）", () => {
  // 与上面「落点走 personalStateWritePath」互补：那条只证明调用了 helper，
  // 这条证明参数是 Boolean(me) —— 写成 false 时已登录用户会被写进 /api/self，
  // 与列表/详情的 /api/me 读取口径相反（点完收藏当场消失）。变异 M9/M10 钉的就是这里。
  for (const [name, pattern] of [
    ["patch", /personalStateWritePath\(Boolean\(me\)\)\.item\(id\)/],
    ["markVisibleRead", /personalStateWritePath\(Boolean\(me\)\)\.batch/],
  ] as const) {
    const call = findCallback(name);
    const body = callbackBody(name, call);
    const sources = collect(body, isCall)
      .filter((inner) => text(inner.expression) === "fetch")
      .map((inner) => (inner.arguments[0] ? text(inner.arguments[0]).trim() : ""))
      .concat([...collect(body, (n): n is ts.VariableDeclaration => ts.isVariableDeclaration(n))].map((decl) => decl.initializer ? text(decl.initializer).trim() : ""));
    assert.ok(
      sources.some((arg) => pattern.test(arg)),
      `${name}() 里找不到 personalStateWritePath(Boolean(me)) 形式的落点（实际 ${JSON.stringify(sources.slice(0, 6))}）`,
    );
  }
});
test("items / stats 的 useApi 必须带 identityScope（切换身份不得复用上一个人的数据）", () => {
  // 变异 M18：把 items 的第二个参数删掉 → 7/7 全绿。但 useApi 的 key 是 url + scope，
  // 没有 scope 时身份切换（匿名→登录、A→B）不会重取，页面可能继续显示上一个人的
  // 收藏/已读/个性化顺序。这条把它钉住。
  const calls = collect(sf, isCall).filter((node) => text(node.expression) === "useApi");
  assert.ok(calls.length > 0, "App.tsx 里找不到 useApi 调用——接线测试已失效");
  const scoped = calls.filter((node) => node.arguments[1] && text(node.arguments[1]).trim().length > 0);
  assert.ok(scoped.length > 0, "没有任何 useApi 调用带 scope（identityScope/configScopeKey 全部丢失）→ 切换身份会看到上一个人的数据");
  const items = calls.filter((node) => text(node.arguments[0] ?? node).includes("feedItemsUrl"));
  assert.equal(items.length, 1, "找不到 items 的 useApi(feedItemsUrl(...)) 调用——接线测试已失效");
  const itemsScope = items[0]!.arguments[1] ? text(items[0]!.arguments[1]).trim() : "";
  assert.match(itemsScope, /^identityScope$/, `items 的 useApi 第二个参数必须是 identityScope（实际 "${itemsScope}"）→ 切换身份不会重取列表`);
});
