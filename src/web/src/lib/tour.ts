import { t } from "./i18n.ts";

/**
 * 首次部署的聚光灯导览（issue #30 PR-C）。
 *
 * 这里只放**纯逻辑**：步骤表、缺失元素跳过、是否自动开始的判定、localStorage 键。
 * DOM 测量与绘制在 components/TourOverlay.tsx，两者分开是为了能在 node:test 里
 * 直接断言「哪些步骤会被跳过」，不用引入 jsdom。
 */

export type TourStep = {
  /** 稳定 id：aria 播报与测试用，不展示 */
  id: string;
  /** `[data-tour="<target>"]` 的值；null = 不指向具体元素（居中卡片） */
  target: string | null;
  title: string;
  body: string;
};

export type TourContext = {
  /** 已登录：推送那一步讲「怎么配」，未登录改成「登录后可用」 */
  loggedIn: boolean;
  /** 已解锁管理区：设置那一步讲「去改哪两项」，否则讲「这些要站长密码才能改」 */
  admin: boolean;
};

/**
 * 八步，顺序即产品希望新用户建立的认知顺序：
 * 在哪 → 怎么排 → 怎么筛 → 怎么找 → 怎么订阅 → 怎么收推送 → 去哪配 → 怎么换外观
 *
 * 目标元素允许「桌面/移动两套壳」各挂一个同值的 `data-tour`：找目标时取第一个可见的，
 * 因此同一份步骤表在两个壳上都能走（见 lib/tourDom.ts）。
 */
export function tourSteps(ctx: TourContext): TourStep[] {
  return [
    {
      id: "channels",
      target: "channels",
      title: t("频道切换"),
      body: t("顶部这排是频道：真福利、实物福利、要闻、开源、好价……点一下只看该频道，再点「全部收录」回到全量。"),
    },
    {
      id: "toolbar",
      target: "toolbar",
      title: t("排序与视图"),
      body: t("这里切列表 / 双列 / 三列和排序。分数视图下还能打开「个性化排序」，按你自己的收藏与关闭记录重排（只影响你）。"),
    },
    {
      id: "filters",
      target: "filters",
      title: t("筛选条"),
      body: t("分类、时间、价格、获取方式都在这里；手机上点「筛选条件」展开，「高级筛选」里还有最低分、形态与语言。"),
    },
    {
      id: "search",
      target: "search",
      title: t("搜索"),
      body: t("按 / 聚焦搜索框，回车把关键词带进资源流；右边的按钮是去第三方来源检索。"),
    },
    {
      id: "rss",
      target: "rss",
      title: t("RSS 订阅"),
      body: t("点这里能拿到当前筛选的订阅链接（手机上先展开「更多工具」）；登录后还有套用个人屏蔽规则的专属地址。"),
    },
    {
      id: "push",
      target: "account",
      title: t("推送与 Bot"),
      body: ctx.loggedIn
        ? t("在「我的」里绑定自己的 Telegram Bot 或 Webhook，按个人规则收推送，不会打扰别人。")
        : t("登录后可用：绑定自己的 Telegram Bot 或 Webhook，按个人规则收推送。"),
    },
    {
      id: "settings",
      target: "settings",
      title: t("设置与后台"),
      body: ctx.admin
        ? t("采集源、分类与频道、屏蔽规则、推送、账号与登录都在这里：「账号与通知」管个人项，「站点管理」下的各页管全站项（要站长密码）。第一次进来先动两处：数据源运维里打开采集源，站点设置里确认访问权限与频道。")
        : t("采集源、分类与频道、屏蔽规则、推送、账号与登录都在「管理区」里，改它需要站长密码；「账号与通知」里能改个人资料、推送渠道与外观。第一次部署先看「数据源运维」和「站点设置」两页。"),
    },
    {
      id: "appearance",
      target: "appearance",
      title: t("外观与语言"),
      body: t("这里切浅色 / 深色与界面语言，选择马上生效并记在这台浏览器里。想再看一遍导览：站点设置 →「入站公告与新手引导」→ 查看导览。"),
    },
  ];
}

/**
 * 目标是 `data-tour="<target>"` 的元素是否存在。元素缺失（或当前布局下不渲染，
 * 比如桌面端的移动端筛选面板）就**跳过这一步**，而不是让导览卡死。
 */
export function planTour(steps: readonly TourStep[], exists: (target: string) => boolean): TourStep[] {
  return steps.filter((step) => step.target === null || exists(step.target));
}

export function tourSeenKey(version: number): string {
  return `radar_tour_seen_v${version}`;
}

export const ONBOARDING_SEEN_PREFIX = "radar_onboarding_seen_v";

/**
 * 是否在进站时自动开始导览。
 * 首次部署 = 自建站，或公开站但没开登录墙（开了登录墙的话访客只看得到登录页，
 * 不会有频道/筛选这些目标，导览只留给站长在后台手动「查看导览」）。
 *
 * 判定顺序是 **手动重放 > 会话抑制 > 自动开始**：`suppressed` 是「这次会话里空计划已经
 * 判定过一次，别再反复开」的内存标记（不写 localStorage，刷新即忘）。
 */
export function shouldAutoStartTour(input: {
  tourEnabled: boolean;
  siteMode: "selfhost" | "public";
  loginRequired: boolean;
  seen: boolean;
  /** 本会话已经有一次「打开后计划为空」，不再自动尝试 */
  suppressed?: boolean;
}): boolean {
  if (!input.tourEnabled) return false;
  if (input.seen) return false;
  if (input.suppressed) return false;
  if (input.siteMode === "public" && input.loginRequired) return false;
  return true;
}

/** 关闭原因：正常关闭（走过/跳过/Esc/完成）与「打开后一个目标都没有」要区别对待 */
export type TourCloseReason = "done" | "empty";

/**
 * 关闭之后的副作用：
 * - done  → 记 seen（同一版本不再自动弹），不抑制会话；
 * - empty → **不记 seen**（用户根本没看到导览），只在本会话里抑制，避免每次 boot 重载都重试。
 */
export function tourCloseOutcome(reason: TourCloseReason): { seen: boolean; suppressSession: boolean } {
  return reason === "empty" ? { seen: false, suppressSession: true } : { seen: true, suppressSession: false };
}

/**
 * 读 seen 标记。storage 传 null（隐私模式下连 `window.localStorage` 都取不到）或读的时候抛错，
 * 都按**已看过**处理：宁可少弹一次，也不要在每次刷新时对着同一个用户弹导览。
 */
export function tourSeen(storage: Pick<Storage, "getItem"> | null | undefined, version: number): boolean {
  if (!storage) return true;
  try {
    return Boolean(storage.getItem(tourSeenKey(version)));
  } catch {
    return true;
  }
}

/**
 * 开始导览的状态迁移（纯函数，便于测试）：
 * 手动重放永远优先，并清掉会话抑制；自动开始遇到抑制就不开。
 */
export function applyTourStart(suppressed: boolean, cause: "manual" | "auto"): { open: boolean; suppressed: boolean } {
  if (cause === "manual") return { open: true, suppressed: false };
  if (suppressed) return { open: false, suppressed: true };
  return { open: true, suppressed: false };
}
