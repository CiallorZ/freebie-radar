import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * 聚光灯导览的纯逻辑（issue #30 PR-C）。
 *
 * 只测 lib/tour.ts：步骤序列、元素缺失时跳过、自动开始的判定、关闭副作用、seen 读取。
 * DOM 定位/焦点锁/遮罩在 TourOverlay.tsx，用真实渲染验证（不想为一个 overlay 引入 jsdom）；
 * 洞与气泡的几何换算在 tour-layout.test.ts 里单独测。
 */

const { applyTourStart, planTour, shouldAutoStartTour, tourCloseOutcome, tourSeen, tourSeenKey, tourSteps } = await import(
  "../src/web/src/lib/tour.ts"
);

test("步骤序列固定为 8 步，顺序即产品希望新用户建立的认知顺序", () => {
  const steps = tourSteps({ loggedIn: false, admin: false });
  assert.deepEqual(
    steps.map((s) => s.id),
    ["channels", "toolbar", "filters", "search", "rss", "push", "settings", "appearance"],
  );
  assert.deepEqual(
    steps.map((s) => s.target),
    ["channels", "toolbar", "filters", "search", "rss", "account", "settings", "appearance"],
  );
  for (const step of steps) {
    assert.ok(step.title.length > 1, `${step.id} 需要标题`);
    assert.ok(step.body.length > 10, `${step.id} 需要正文`);
  }
});

test("未登录时推送那一步改成「登录后可用」，其余步骤文案不变", () => {
  const guest = tourSteps({ loggedIn: false, admin: false });
  const member = tourSteps({ loggedIn: true, admin: false });
  assert.equal(guest.length, member.length);
  assert.notEqual(guest[5]!.body, member[5]!.body);
  assert.ok(guest[5]!.body.includes("登录后可用"), "未登录应明说登录后才有");
  for (const [i, step] of guest.entries()) {
    if (i === 5) continue;
    assert.equal(step.body, member[i]!.body, `第 ${i + 1} 步不该因登录态变化`);
  }
});

test("设置那一步按「是否已解锁管理区」给不同做法，但指向同一个入口", () => {
  const admin = tourSteps({ loggedIn: true, admin: true }).find((s) => s.id === "settings")!;
  const guest = tourSteps({ loggedIn: true, admin: false }).find((s) => s.id === "settings")!;
  assert.equal(admin.target, "settings");
  assert.equal(guest.target, "settings");
  assert.notEqual(admin.body, guest.body, "能改和只能看的用户拿到的指引必须不同");
  assert.ok(admin.body.includes("数据源运维"), "已解锁管理区：要说清先开采集源");
  assert.ok(admin.body.includes("站点设置"), "已解锁管理区：要说清再确认访问权限与频道");
  assert.ok(guest.body.includes("管理区"), "未解锁：要说明这些在管理区、需要站长密码");
});

test("设置与外观两步都讲到了新用户最缺的信息", () => {
  const steps = tourSteps({ loggedIn: true, admin: true });
  const settings = steps.find((s) => s.id === "settings")!;
  const appearance = steps.find((s) => s.id === "appearance")!;
  for (const word of ["采集源", "分类与频道", "屏蔽规则", "推送", "账号与登录"]) {
    assert.ok(settings.body.includes(word), `设置那一步应提到「${word}」`);
  }
  assert.ok(appearance.body.includes("深色"), "外观那一步应讲主题");
  assert.ok(appearance.body.includes("查看导览"), "外观那一步应讲怎么重看导览");
});

test("元素缺失时跳过该步，而不是卡死或打乱顺序", () => {
  const steps = tourSteps({ loggedIn: true, admin: true });
  const all = planTour(steps, () => true);
  assert.equal(all.length, 8);

  const noFilters = planTour(steps, (target) => target !== "filters");
  assert.deepEqual(
    noFilters.map((s) => s.id),
    ["channels", "toolbar", "search", "rss", "push", "settings", "appearance"],
    "缺筛选条时应跳过 filters，其余顺序不变",
  );

  const onlySearch = planTour(steps, (target) => target === "search");
  assert.deepEqual(onlySearch.map((s) => s.id), ["search"]);

  // 全部缺失（比如登录墙后面根本没有工作台）→ 空计划，调用方据此不渲染
  assert.equal(planTour(steps, () => false).length, 0);
});

test("target 为 null 的步骤永不跳过", () => {
  const steps = [{ id: "fixed", target: null, title: "居中卡片", body: "没有具体目标时也要显示" }];
  assert.equal(planTour(steps, () => false).length, 1);
});

test("seen 键按版本号区分：版本 bump 后老记录不生效", () => {
  assert.equal(tourSeenKey(1), "radar_tour_seen_v1");
  assert.equal(tourSeenKey(2), "radar_tour_seen_v2");
  assert.notEqual(tourSeenKey(1), tourSeenKey(2));
});

test("自动开始：首次部署（自建站 / 未开登录墙的公开站）才自动弹", () => {
  const base = { tourEnabled: true, siteMode: "selfhost" as const, loginRequired: false, seen: false };
  assert.equal(shouldAutoStartTour(base), true);
  assert.equal(shouldAutoStartTour({ ...base, siteMode: "public" }), true);
  // 登录墙后面没有频道/筛选，自动开始只会得到一个空计划
  assert.equal(shouldAutoStartTour({ ...base, siteMode: "public", loginRequired: true }), false);
  // 自建站没有登录墙概念，loginRequired 恒为 false，这里再确认一次不会被误挡
  assert.equal(shouldAutoStartTour({ ...base, loginRequired: true }), true);
  assert.equal(shouldAutoStartTour({ ...base, seen: true }), false);
  assert.equal(shouldAutoStartTour({ ...base, tourEnabled: false }), false);
});

test("自动开始组合：任何一条否决都压过「没看过、开关开着」", () => {
  const yes = { tourEnabled: true, siteMode: "selfhost" as const, loginRequired: false, seen: false, suppressed: false };
  assert.equal(shouldAutoStartTour(yes), true);
  // 会话抑制（本次会话里已经判定过空计划）挡掉自动开始
  assert.equal(shouldAutoStartTour({ ...yes, suppressed: true }), false);
  // 组合：抑制 + 已看过 → 仍然不开；抑制 + 公开站登录墙 → 也不开
  assert.equal(shouldAutoStartTour({ ...yes, suppressed: true, seen: true }), false);
  assert.equal(shouldAutoStartTour({ ...yes, suppressed: true, siteMode: "public", loginRequired: true }), false);
  // 关掉开关时，其余条件怎么写都不开
  assert.equal(shouldAutoStartTour({ ...yes, tourEnabled: false, suppressed: false }), false);
});

test("关闭路径：走过 / 跳过 / Esc / 完成都记 seen，只有空计划不记", () => {
  // 三条正常路径（Esc、跳过按钮、最后一步的完成）在组件里都走 onClose("done")
  const done = tourCloseOutcome("done");
  assert.equal(done.seen, true, "正常关闭要记 seen，否则每次进站都重弹");
  assert.equal(done.suppressSession, false);

  const empty = tourCloseOutcome("empty");
  assert.equal(empty.seen, false, "空计划不能让用户「被看过」，否则以后再也不弹");
  assert.equal(empty.suppressSession, true, "空计划只抑制本会话，避免每次 boot 重载都重试");
});

test("localStorage 读不到 / 读的时候抛错（隐私模式）都按已看过处理", () => {
  assert.equal(tourSeen(null, 1), true, "拿不到 localStorage 时宁可少弹一次");
  assert.equal(tourSeen(undefined, 1), true);
  const throwing = {
    getItem() {
      throw new Error("SecurityError: localStorage is not available");
    },
  };
  assert.equal(tourSeen(throwing, 1), true);

  const empty = { getItem: () => null };
  assert.equal(tourSeen(empty, 1), false, "没有记录时应当允许自动开始");
  const seen = { getItem: (key: string) => (key === tourSeenKey(2) ? "1" : null) };
  assert.equal(tourSeen(seen, 2), true);
  assert.equal(tourSeen(seen, 3), false, "版本 bump 后老记录不算数");
});

test("手动重放不被会话抑制挡住，并且会清掉抑制标记", () => {
  // 自动开始遇到抑制 → 不开，标记保留
  assert.deepEqual(applyTourStart(true, "auto"), { open: false, suppressed: true });
  // 手动重放永远优先 → 开，并清掉抑制（这样之后刷新/重载的自动开始还能正常走）
  assert.deepEqual(applyTourStart(true, "manual"), { open: true, suppressed: false });
  // 没有抑制时两条路径都开
  assert.deepEqual(applyTourStart(false, "auto"), { open: true, suppressed: false });
  assert.deepEqual(applyTourStart(false, "manual"), { open: true, suppressed: false });
});
