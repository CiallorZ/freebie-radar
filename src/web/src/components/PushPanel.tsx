import { useEffect, useState } from "react";
import {
  BellRing,
  Bot,
  Check,
  Clock,
  Eye,
  Filter,
  Languages,
  ListOrdered,
  Loader2,
  Moon,
  RotateCcw,
  Send,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Zap,
} from "lucide-react";
import {
  CATEGORY_DESC,
  CATEGORY_GROUPS,
  CATEGORY_LABEL,
  categoriesForPreset,
  KIND_LABEL,
  KIND_ORDER,
  OBTAIN_LABEL,
  OBTAIN_ORDER,
  categoryLabel,
  type ChannelConfig,
} from "../lib/sources.ts";
import { t } from "../lib/i18n.ts";
import type {
  AiFallbackMode,
  PushLogItem,
  PushPayload,
  PushPreview,
  PushSettings,
  PushRoute,
  PushSourceMode,
  Source,
} from "../types.ts";

function Toggle({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint?: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={value}
      onClick={() => onChange(!value)}
      className="flex w-full items-center justify-between gap-3 rounded-lg border border-ink-200 bg-surface-hover px-3.5 py-2.5 text-left transition-colors hover:border-ink-300"
    >
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-ink-900">{label}</div>
        {hint && <div className="mt-0.5 text-[11px] leading-snug text-ink-500">{hint}</div>}
      </div>
      <span
        className={
          "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors " +
          (value ? "bg-solid" : "bg-ink-300")
        }
      >
        <span
          className={
            "inline-block h-3.5 w-3.5 transform rounded-full bg-knob shadow-sm transition-transform " +
            (value ? "translate-x-4.5" : "translate-x-0.5")
          }
        />
      </span>
    </button>
  );
}

/** 支持拖动滑杆（松手提交）与直接输入精确数值（失焦/回车提交）。 */
function NumberField({
  label,
  hint,
  value,
  min,
  max,
  step = 1,
  suffix = "",
  onCommit,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
  onCommit: (v: number) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => {
    setDraft(value);
  }, [value]);

  const clampAndCommit = (raw: number) => {
    const clamped = Math.min(Math.max(Number.isFinite(raw) ? Math.round(raw) : value, min), max);
    setDraft(clamped);
    if (clamped !== value) onCommit(clamped);
  };

  return (
    <div className="rounded-lg border border-ink-200 bg-surface-hover px-3.5 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium text-ink-900">{label}</span>
        <div className="flex items-center gap-1">
          <input
            type="number"
            min={min}
            max={max}
            step={step}
            value={draft}
            onChange={(e) => setDraft(Number(e.target.value))}
            onBlur={(e) => clampAndCommit(Number(e.target.value))}
            onKeyDown={(e) => {
              if (e.key === "Enter") clampAndCommit(Number((e.target as HTMLInputElement).value));
            }}
            className="w-16 rounded-md border border-ink-200 bg-surface px-1.5 py-0.5 text-right font-mono text-[12px] font-semibold tabular-nums text-accent outline-none focus:border-brand"
          />
          {suffix && <span className="text-[12px] text-ink-500">{suffix}</span>}
        </div>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={Math.min(Math.max(draft, min), max)}
        onChange={(e) => setDraft(Number(e.target.value))}
        onPointerUp={() => clampAndCommit(draft)}
        onKeyUp={() => clampAndCommit(draft)}
        className="mt-2 w-full accent-brand"
      />
      {hint && <div className="mt-1 text-[11px] leading-snug text-ink-500">{hint}</div>}
    </div>
  );
}

const PRICE_CAPS: { label: string; value: number | null }[] = [
  { label: t("不限价格"), value: null },
  { label: t("只推白嫖"), value: 0 },
  { label: t("≤ 5 元"), value: 5 },
  { label: t("≤ 10 元"), value: 10 },
  { label: t("≤ 30 元"), value: 30 },
  { label: t("≤ 100 元"), value: 100 },
];

const AGE_OPTIONS: { label: string; hours: number }[] = [
  { label: t("24 小时内"), hours: 24 },
  { label: t("72 小时内（默认）"), hours: 72 },
  { label: t("7 天内"), hours: 168 },
  { label: t("30 天内"), hours: 720 },
  { label: t("不限时间"), hours: 0 },
];

const REJECT_LABELS: { key: string; label: string }[] = [
  { key: "hidden", label: t("个人已关闭") },
  { key: "blocked", label: t("屏蔽词") },
  { key: "duplicate", label: t("跨源去重") },
  { key: "stale", label: t("超新帖时效") },
  { key: "source", label: t("数据源限制") },
  { key: "lang", label: t("语言不符") },
  { key: "kind", label: t("内容形态") },
  { key: "category", label: t("分类不符") },
  { key: "price", label: t("超价格上限") },
  { key: "ai", label: t("AI 审核拦截") },
  { key: "obtain", label: t("获取方式") },
  { key: "route", label: t("未命中路由") },
  { key: "lowScore", label: t("低于推送分") },
];

type PushSubTab = "filters" | "timing" | "logs";

export function PushPanel({
  payload,
  preview,
  logs,
  sources,
  channels,
  onSave,
  onPreview,
  onFlush,
  onTest,
}: {
  payload: PushPayload | null;
  preview: PushPreview | null;
  logs: PushLogItem[];
  sources: Source[];
  /** 运行时频道（站点设置里可改），「套用频道」按 categories − exclude 取生效分类 */
  channels: ChannelConfig[];
  onSave: (patch: Partial<PushSettings>) => Promise<void>;
  onPreview: () => Promise<void>;
  onFlush: () => Promise<void>;
  onTest: () => Promise<void>;
}) {
  const [subTab, setSubTab] = useState<PushSubTab>("filters");
  const [busy, setBusy] = useState<string | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const s = payload?.settings;
  const stats = payload?.stats;

  const [quietFrom, setQuietFrom] = useState("23:30");
  const [quietTo, setQuietTo] = useState("08:00");
  const [customHeaderDraft, setCustomHeaderDraft] = useState("");
  const [customPriceDraft, setCustomPriceDraft] = useState("");
  const [editingRouteId, setEditingRouteId] = useState<string | null>(null);
  const [routeDraft, setRouteDraft] = useState<PushRoute | null>(null);
  const [routeKeywordsInput, setRouteKeywordsInput] = useState("");
  const [routePriceInput, setRoutePriceInput] = useState("");

  useEffect(() => {
    if (!s) return;
    if (s.quietHours) {
      const [a, b] = s.quietHours.split("-");
      if (a) setQuietFrom(a);
      if (b) setQuietTo(b);
    }
    setCustomHeaderDraft(s.customHeader ?? "");
    setCustomPriceDraft(s.maxPrice !== null && ![0, 5, 10, 30, 100].includes(s.maxPrice) ? String(s.maxPrice) : "");
  }, [s?.quietHours, s?.customHeader, s?.maxPrice]);

  const save = async (patch: Partial<PushSettings>) => {
    setBusy("save");
    setOperationError(null);
    try {
      await onSave(patch);
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : t("保存失败，请重试"));
    } finally {
      setBusy(null);
    }
  };

  if (!s) return <div className="panel p-6 text-[13px] text-ink-500">{t("正在加载推送规则…")}</div>;

  const toggleCategory = (cat: string) => {
    const exists = s.categories.includes(cat);
    const next = exists ? s.categories.filter((c) => c !== cat) : [...s.categories, cat];
    void save({ categories: next });
  };

  const toggleSourceId = (id: string) => {
    const exists = s.sourceIds.includes(id);
    const next = exists ? s.sourceIds.filter((x) => x !== id) : [...s.sourceIds, id];
    void save({ sourceIds: next });
  };

  const enabledSources = sources.filter((src) => src.enabled);

  return (
    <fieldset disabled={busy !== null} className="min-w-0 space-y-4">
      {operationError && <p role="alert" className="panel border-alert-border p-3 text-[12px] text-alert">{operationError}</p>}
      {/* 总开关 + 实时状态条 */}
      <section className="panel flex flex-wrap items-center justify-between gap-4 p-4">
        <div className="flex flex-wrap items-center gap-6">
          <div className="flex items-center gap-3">
            <div className={`grid h-10 w-10 place-items-center rounded-lg ${s.enabled ? "bg-deal-subtle text-deal" : "bg-ink-100 text-ink-500"}`}>
              <BellRing size={18} />
            </div>
            <div>
              <div className="text-[14px] font-semibold text-ink-950">{s.deliverVia === "webhook" ? "Webhook" : "Telegram"} {t("自动推送")}</div>
              <div className="text-[12px] text-ink-500">
                {s.enabled
                  ? payload?.quiet
                    ? t("开启中 · 处于免打扰时段（{action}）", { action: s.quietAction === "drop" ? t("直接跳过") : t("转攒批队列") })
                    : t("实时监控中 · {mode}", { mode: s.pushTiming === "wait_ai" ? t("先过 AI 再推") : t("极速抢码先推后审") })
                  : t("已暂停推送，仅本地收集入库")}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-5 border-l border-ink-200 pl-6 text-[12px]">
            <div>
              <span className="block font-mono text-[18px] font-semibold tabular-nums text-ink-950">
                {stats?.pushedLastHour ?? 0}/{s.maxPerHour}
              </span>
              <span className="text-ink-500">{t("本小时额度")}</span>
            </div>
            <div>
              <span className="block font-mono text-[18px] font-semibold tabular-nums text-ink-950">
                {stats?.pushedLast24h ?? 0}
              </span>
              <span className="text-ink-500">{t("24小时已推")}</span>
            </div>
            <div>
              <span className="block font-mono text-[18px] font-semibold tabular-nums text-accent">
                {stats?.queued ?? 0}
              </span>
              <span className="text-ink-500">{t("攒批队列")}</span>
            </div>
            {(stats?.failures ?? 0) > 0 && (
              <div>
                <span className="block font-mono text-[18px] font-semibold tabular-nums text-alert">
                  {stats?.failures ?? 0}
                </span>
                <span className="text-ink-500">{t("推送失败")}</span>
              </div>
            )}
            {/* 「已放弃」与「永久失败」必须显示：这两个数以前没有任何出口，
                配置性错误（bot 被踢 / 文本超限）导致整批发不出去时，面板上只剩 「推送失败」而不见条目。 */}
            {(stats?.givenUp ?? 0) > 0 && (
              <div title={t("连续重试 {n} 次仍未成功，已停止重试，行仍留在 push_pending 里", { n: 8 })}>
                <span className="block font-mono text-[18px] font-semibold tabular-nums text-alert">
                  {stats?.givenUp ?? 0}
                </span>
                <span className="text-ink-500">{t("已放弃重试")}</span>
              </div>
            )}
            {(stats?.permanentlyFailed ?? 0) > 0 && (
              <div title={t("Telegram 返回 4xx（bot 被踢 / chat_id 错误 / 正文超长），重试无意义，已标永久失败")}>
                <span className="block font-mono text-[18px] font-semibold tabular-nums text-alert">
                  {stats?.permanentlyFailed ?? 0}
                </span>
                <span className="text-ink-500">{t("永久失败")}</span>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {payload?.defaults && (
            <button
              type="button"
              onClick={() => { if (window.confirm(t("恢复默认会重置全部推送规则并关闭推送，继续吗？"))) void save({ ...payload.defaults, enabled: false }); }}
              className="inline-flex items-center gap-1 rounded-lg border border-ink-200 bg-surface px-3 py-2 text-[12px] font-medium text-ink-600 hover:bg-ink-100"
              title={t("恢复全部推送规则为默认值")}
            >
              <RotateCcw size={13} /> {t("恢复默认")}
            </button>
          )}
          <button
            type="button"
            onClick={() => save({ enabled: !s.enabled })}
            className={
              "inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-[13px] font-medium transition-colors " +
              (s.enabled
                ? "border-deal-border bg-deal-subtle text-deal hover:bg-deal-subtle"
                : "border-ink-200 bg-ink-100 text-ink-600 hover:bg-ink-200")
            }
          >
            <Settings2 size={14} /> {s.enabled ? t("推送已开启（点击暂停）") : t("推送已关闭（点击开启）")}
          </button>
        </div>
      </section>

      {!payload?.ready && (
        <div className="rounded-lg border border-code-border bg-code-subtle p-3.5 text-[12px] text-code">
          {t("当前渠道尚未就绪。个人用户请先在「我的」保存渠道凭据；自建站请检查服务端推送配置。规则可以先保存，但不会发送消息。")}
        </div>
      )}

      {/* 子页签导航 */}
      <div className="panel flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { key: "filters" as PushSubTab, label: t("推送时机与筛选"), icon: Filter },
            { key: "timing" as PushSubTab, label: t("阈值、格式与免打扰"), icon: Clock },
            { key: "logs" as PushSubTab, label: t("试算预览与记录 ({n})", { n: logs.length }), icon: Sparkles },
          ].map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setSubTab(tab.key)}
              className={
                "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors " +
                (subTab === tab.key ? "border border-brand-border bg-brand-subtle text-accent" : "border border-transparent text-ink-600 hover:bg-ink-100")
              }
            >
              <tab.icon size={13} />
              {tab.label}
            </button>
          ))}
        </div>
        <span className="text-[12px] text-ink-500">
          {busy === "save" ? t("保存中…") : t("改动即时热生效（无需重启服务）")}
        </span>
      </div>

      {subTab === "filters" && (
        <div className="space-y-4">
          {/* 1. AI 协同与推送时机（统一归属到推送规则中） */}
          <section className="panel space-y-4 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-950">
                <Bot size={15} className="text-accent" /> {t("推送时机与 AI 协同策略")}
              </div>
              <span className="text-[12px] text-ink-500">
                {t("模型连接、规则初筛与提示词请在「AI 引擎」页配置")}
              </span>
            </div>

            {/* 当前这套设置下，一条新条目会怎么走：把「阈值 / 上限 / 时间窗 / 兜底」四件事讲清楚 */}
            <div className="rounded-lg border border-ink-200 bg-surface-hover p-3.5">
              <div className="mb-2 text-[12px] font-medium text-ink-900">{t("按当前设置，一条新条目会这样走")}</div>
              <ol className="space-y-1.5 text-[12px] leading-relaxed text-ink-600">
                <li>
                  <span className="font-mono text-ink-400">1</span> {t("采集入库后先过规则初筛（求助/更新公告/自定义噪音词直接丢掉，不送 AI）。")}
                </li>
                <li>
                  <span className="font-mono text-ink-400">2</span>{" "}
                  {s.pushTiming === "wait_ai"
                    ? t("每轮最多 {n} 条当场等 AI 结论，其余进后台队列{suffix}。", { n: s.syncPrePushLimit, suffix: s.pushAfterBackfill ? t("，审完通过再补推") : t("，审完不补推") })
                    : t("先按规则立刻判定推送，需要审的进后台队列，AI 结论稍后补齐。")}
                </li>
                <li>
                  <span className="font-mono text-ink-400">3</span>{" "}
                  <span className="font-medium text-ink-900">{t("质量门槛")}</span>{t("：分数 ≥ {instant} 走即时；≥ {batch} 走攒批。", { instant: s.instantScore, batch: s.batchScore })}
                  {s.instantOnCodes ? t("含兑换码、") : ""}
                  {s.instantOnUrgent ? t("标题带限量/限时、") : ""}
                  {s.prioritizeSubscribed ? t("命中订阅词") : t("无额外直推条件")}{t("可直接即时。")}
                </li>
                <li>
                  <span className="font-mono text-ink-400">4</span>{" "}
                  <span className="font-medium text-ink-900">{t("数量上限")}</span>{t("：每小时最多 {hour} 条（即时+攒批共用）， 每轮即时最多 {n} 条；超出的自动转进攒批队列，不会丢。", { hour: s.maxPerHour, n: s.maxPerInstant })}
                </li>
                <li>
                  <span className="font-mono text-ink-400">5</span>{" "}
                  <span className="font-medium text-ink-900">{t("时间窗")}</span>：
                  {s.batchIntervalMin === 0 ? t("攒批已关闭，队列只在手动「立即发攒批」时发出。") : t("攒批每 {min} 分钟发一次，每批最多 {max} 条。", { min: s.batchIntervalMin, max: s.maxPerBatch })}
                  {s.quietEnabled ? t(" {hours} 免打扰，{action}。", { hours: s.quietHours, action: s.quietAction === "drop" ? t("期间不推也不攒") : t("期间只攒不发") }) : t(" 未开启免打扰。")}
                </li>
                <li>
                  <span className="font-mono text-ink-400">6</span>{" "}
                  <span className="font-medium text-ink-900">{t("兜底")}</span>：
                  {s.aiFallbackMode === "strict"
                    ? t("必须 AI 明确判真福利才推，AI 没结论就不推。")
                    : s.aiFallbackMode === "rule_fallback"
                      ? t("AI 明确拒绝的拦掉；AI 还没结论时，含兑换码或高分信号才放行。")
                      : t("完全忽略 AI 结论，只按屏蔽词/分数/价格/获取方式过滤。")}
                </li>
              </ol>
            </div>

            <div className="grid gap-2.5 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => save({ pushTiming: "wait_ai" })}
                className={
                  "rounded-lg border px-3.5 py-2.5 text-left transition-colors " +
                  (s.pushTiming === "wait_ai"
                    ? "border-brand-border bg-brand-subtle text-accent"
                    : "border-ink-200 bg-surface-hover text-ink-700 hover:bg-ink-100")
                }
              >
                <div className="text-[13px] font-semibold">{t("推送前先过 AI（推荐）")}</div>
                <div className="mt-0.5 text-[12px] font-normal text-ink-500">
                  {t("新条目先同步等待 AI 验真再发 Telegram，多等 1~3 秒，精准拦掉新闻/更新公告")}
                </div>
              </button>
              <button
                type="button"
                onClick={() => save({ pushTiming: "instant_first" })}
                className={
                  "rounded-lg border px-3.5 py-2.5 text-left transition-colors " +
                  (s.pushTiming === "instant_first"
                    ? "border-brand-border bg-brand-subtle text-accent"
                    : "border-ink-200 bg-surface-hover text-ink-700 hover:bg-ink-100")
                }
              >
                <div className="text-[13px] font-semibold">{t("极速抢码先推后审")}</div>
                <div className="mt-0.5 text-[12px] font-normal text-ink-500">
                  {t("高分/兑换码 0 延迟立刻发出，AI 随后在后台异步补齐结论与分类")}
                </div>
              </button>
            </div>

            {s.pushTiming === "wait_ai" && (
              <NumberField
                label={t("推送前同步等待审核条数上限")}
                hint={t("单轮采集最多同步等多少条过 AI 后立刻判定推送；超出条数转入后台队列，审完后按下方开关决定是否补推")}
                value={s.syncPrePushLimit}
                min={5}
                max={60}
                step={1}
                suffix={t(" 条/轮")}
                onCommit={(v) => void save({ syncPrePushLimit: v })}
              />
            )}

            <div>
              <div className="mb-1.5 text-[12px] font-medium text-ink-700">{t("AI 兜底与过滤模式（当某条尚无 AI 结论或被 AI 拒绝时）")}</div>
              <div className="grid gap-2 sm:grid-cols-3">
                {[
                  {
                    key: "strict" as AiFallbackMode,
                    title: t("严进模式（宁缺毋滥）"),
                    desc: t("启用 AI 时必须明确判为真福利才推；超时/未审到不推（AI 未启用时按规则放行）"),
                  },
                  {
                    key: "rule_fallback" as AiFallbackMode,
                    title: t("均衡兜底（推荐）"),
                    desc: t("AI 明确拒绝的拦掉；未出结果时，含兑换码或高分福利信号才放行"),
                  },
                  {
                    key: "ignore_ai" as AiFallbackMode,
                    title: t("仅用规则（忽略 AI）"),
                    desc: t("不以 AI 结论拦推送，只按屏蔽词、评分、价格与获取方式过滤"),
                  },
                ].map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => save({ aiFallbackMode: opt.key })}
                    className={
                      "rounded-lg border px-3 py-2 text-left transition-colors " +
                      (s.aiFallbackMode === opt.key
                        ? "border-brand-border bg-brand-subtle text-accent"
                        : "border-ink-200 bg-surface-hover text-ink-700 hover:bg-ink-100")
                    }
                  >
                    <div className="text-[12px] font-semibold">{opt.title}</div>
                    <div className="mt-0.5 text-[11px] leading-snug text-ink-500">{opt.desc}</div>
                  </button>
                ))}
              </div>
            </div>

            <div className="grid gap-2.5 sm:grid-cols-3">
              <Toggle
                label={t("后台补审通过后自动补推")}
                hint={t("超出同步上限或极速模式补审确认真福利时，自动补入推送管道（不会重复推已发条目）")}
                value={s.pushAfterBackfill}
                onChange={(v) => save({ pushAfterBackfill: v })}
              />
              <Toggle
                label={t("订阅命中优先直推")}
                hint={t("命中「我的订阅」关键词立刻单条直发")}
                value={s.prioritizeSubscribed}
                onChange={(v) => save({ prioritizeSubscribed: v })}
              />
              <Toggle
                label={t("同步应用到每日精选")}
                hint={t("每日早报也遵守价格、分类、源与 AI 条件")}
                value={s.applyToDigest}
                onChange={(v) => save({ applyToDigest: v })}
              />
            </div>
          </section>

          {/* 2. 多维推送筛选条件 */}
          <section className="panel space-y-4 p-5">
            <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-950">
              <SlidersHorizontal size={15} className="text-accent" /> {t("推送内容筛选条件")}
            </div>

            <div className="grid gap-4 lg:grid-cols-3">
              {/* 最高价格上限 */}
              <div className="rounded-lg border border-ink-200 bg-surface-hover p-3.5">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[13px] font-medium text-ink-900">{t("最高推送价格")}</span>
                  <span className="font-mono text-[12px] text-accent">
                    {s.maxPrice === null ? t("不限") : s.maxPrice === 0 ? t("完全白嫖") : t("≤ {n} 元", { n: s.maxPrice })}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {PRICE_CAPS.map((p) => {
                    const active = s.maxPrice === p.value;
                    return (
                      <button
                        key={String(p.value)}
                        type="button"
                        onClick={() => save({ maxPrice: p.value })}
                        className={
                          "rounded-lg border px-2 py-1.5 text-[12px] font-medium transition-colors " +
                          (active
                            ? "border-brand-border bg-brand-subtle text-accent"
                            : "border-ink-200 bg-surface text-ink-700 hover:bg-ink-100")
                        }
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>
                <div className="mt-2 flex items-center gap-1.5">
                  <input
                    type="number"
                    min={0}
                    max={10000}
                    step={1}
                    value={customPriceDraft}
                    onChange={(e) => setCustomPriceDraft(e.target.value)}
                    placeholder={t("自定义金额(元)")}
                    className="min-w-0 flex-1 rounded-lg border border-ink-200 bg-surface px-2 py-1 font-mono text-[12px] text-ink-900 outline-none focus:border-brand"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const n = Number(customPriceDraft);
                      if (customPriceDraft.trim() !== "" && Number.isFinite(n) && n >= 0) {
                        void save({ maxPrice: n });
                      }
                    }}
                    className="rounded-lg border border-ink-200 bg-surface px-2.5 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100"
                  >
                    {t("应用")}
                  </button>
                </div>
              </div>

              {/* 语言过滤 */}
              <div className="rounded-lg border border-ink-200 bg-surface-hover p-3.5">
                <div className="mb-2 flex items-center gap-1.5 text-[13px] font-medium text-ink-900">
                  <Languages size={14} className="text-ink-500" /> {t("语言过滤")}
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {[
                    { key: "all" as const, label: t("中英都推") },
                    { key: "zh" as const, label: t("仅中文源") },
                    { key: "en" as const, label: t("仅英文源") },
                  ].map((o) => (
                    <button
                      key={o.key}
                      type="button"
                      onClick={() => save({ langMode: o.key })}
                      className={
                        "rounded-lg border px-2 py-1.5 text-[12px] font-medium transition-colors " +
                        (s.langMode === o.key
                          ? "border-brand-border bg-brand-subtle text-accent"
                          : "border-ink-200 bg-surface text-ink-700 hover:bg-ink-100")
                      }
                    >
                      {o.label}
                    </button>
                  ))}
                </div>
                <p className="mt-2 text-[11px] leading-snug text-ink-500">
                  {t("自动按标题中文占比识别；英文条目可附带 EN 标签并折算人民币价格。")}
                </p>
              </div>

              {/* 新帖时效上限 */}
              <div className="rounded-lg border border-ink-200 bg-surface-hover p-3.5">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[13px] font-medium text-ink-900">{t("新帖时效闸门")}</span>
                  <span className="font-mono text-[12px] text-accent">
                    {s.maxAgeHours <= 0 ? t("不限") : `${s.maxAgeHours}h`}
                  </span>
                </div>
                <select
                  value={AGE_OPTIONS.some((o) => o.hours === s.maxAgeHours) ? s.maxAgeHours : "custom"}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v)) void save({ maxAgeHours: v });
                  }}
                  className="w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 text-[12px] text-ink-900 outline-none focus:border-brand"
                >
                  {AGE_OPTIONS.map((o) => (
                    <option key={o.hours} value={o.hours}>
                      {o.label}
                    </option>
                  ))}
                  {!AGE_OPTIONS.some((o) => o.hours === s.maxAgeHours) && (
                    <option value="custom">{t("自定义：{h} 小时内", { h: s.maxAgeHours })}</option>
                  )}
                </select>
                <p className="mt-2 text-[11px] leading-snug text-ink-500">
                  {t("拦截发布时间过久的老帖重复当新羊毛推，避免老论坛顶帖刷屏。")}
                </p>
              </div>
            </div>

            {/* 内容形态白名单 */}
            <div className="rounded-lg border border-ink-200 bg-surface-hover p-3.5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-ink-900">{t("只推哪些内容形态（不勾选表示全部有效形态）")}</span>
                {(s.kinds?.length ?? 0) > 0 && (
                  <button
                    type="button"
                    onClick={() => save({ kinds: [] })}
                    className="text-[12px] font-medium text-accent hover:underline"
                  >
                    {t("恢复全部形态")}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {KIND_ORDER.map((key) => {
                  const checked = (s.kinds ?? []).includes(key);
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() =>
                        save({
                          kinds: checked ? (s.kinds ?? []).filter((x) => x !== key) : [...(s.kinds ?? []), key],
                        })
                      }
                      className={
                        "inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[12px] transition-colors " +
                        (checked
                          ? "border-brand-border bg-brand-subtle font-medium text-accent"
                          : "border-ink-200 bg-surface text-ink-700 hover:bg-ink-100")
                      }
                    >
                      {checked && <Check size={12} />}
                      {t(KIND_LABEL[key] ?? key)}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 分类白名单：分组与主页频道一致，可直接套用频道默认集合 */}
            <div className="rounded-lg border border-ink-200 bg-surface-hover p-3.5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-ink-900">{t("只推哪些分类（不勾选表示全部分类都推）")}</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[12px] text-ink-500">{t("套用主页频道：")}</span>
                  {channels.map((ch) => {
                    // 刻意对齐主页口径：套用 = categoriesForPreset —— 也就是 categories − exclude，
                    // 不是 ch.categories。所以「真福利」从 17 项收窄到 15 项（去掉 lottery/opensource），
                    // 按钮文字也跟着用 tab 上的「开源项目」「黑五/好价」。已保存的推送分类不会被改写，
                    // 只有点这个按钮才会换成新集合（影响已记入 CHANGELOG）。
                    const applied = categoriesForPreset(ch.key, channels);
                    const same =
                      s.categories.length === applied.length &&
                      applied.every((c) => s.categories.includes(c));
                    return (
                      <button
                        key={ch.key}
                        type="button"
                        onClick={() => save({ categories: applied })}
                        className={
                          "rounded border px-2 py-0.5 text-[12px] transition-colors " +
                          (same
                            ? "border-brand-border bg-brand-subtle font-medium text-accent"
                            : "border-ink-200 bg-surface text-ink-600 hover:border-brand-border hover:text-accent")
                        }
                      >
                        {t(ch.label)}
                      </button>
                    );
                  })}
                  {s.categories.length > 0 && (
                    <button
                      type="button"
                      onClick={() => save({ categories: [] })}
                      className="text-[12px] font-medium text-accent hover:underline"
                    >
                      {t("恢复全部分类")}
                    </button>
                  )}
                </div>
              </div>
              <div className="space-y-1.5">
                {CATEGORY_GROUPS.map((group) => (
                  <div key={group.key} className="flex flex-wrap items-center gap-1.5">
                    <span className="w-[62px] shrink-0 text-[11px] text-ink-400">{t(group.label)}</span>
                    {group.categories.map((key) => {
                      const checked = s.categories.includes(key);
                      return (
                        <button
                          key={key}
                          type="button"
                          title={CATEGORY_DESC[key]}
                          onClick={() => toggleCategory(key)}
                          className={
                            "inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[12px] transition-colors " +
                            (checked
                              ? "border-brand-border bg-brand-subtle font-medium text-accent"
                              : "border-ink-200 bg-surface text-ink-700 hover:bg-ink-100")
                          }
                        >
                          {checked && <Check size={12} />}
                          {t(CATEGORY_LABEL[key] ?? key)}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>

            {/* 获取方式白名单 */}
            <div className="rounded-lg border border-ink-200 bg-surface-hover p-3.5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-ink-900">{t("只推这些获取方式（都不选表示不限制）")}</span>
                {s.obtainModes.length > 0 && (
                  <button
                    type="button"
                    onClick={() => save({ obtainModes: [] })}
                    className="text-[12px] font-medium text-accent hover:underline"
                  >
                    {t("不限获取方式")}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(["free", "conditional", "paid", "lottery", "trial", "promo"] as const).map((key) => {
                  const checked = s.obtainModes.includes(key);
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() =>
                        save({
                          obtainModes: checked ? s.obtainModes.filter((x) => x !== key) : [...s.obtainModes, key],
                        })
                      }
                      className={
                        "inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[12px] transition-colors " +
                        (checked
                          ? "border-brand-border bg-brand-subtle font-medium text-accent"
                          : "border-ink-200 bg-surface text-ink-700 hover:bg-ink-100")
                      }
                    >
                      {checked && <Check size={12} />}
                      {t(OBTAIN_LABEL[key] ?? key)}
                    </button>
                  );
                })}
              </div>
              <p className="mt-1.5 text-[11px] text-ink-500">
                {t("抽奖、试用、推广容易混入营销内容，默认只推「直接白嫖」。")}
              </p>
            </div>

            {/* 多频道推送路由 */}
            <div className="rounded-lg border border-ink-200 bg-surface-hover p-3.5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="text-[13px] font-medium text-ink-900">{t("多频道专题路由（可选）")}</span>
                  <p className="mt-0.5 text-[11px] text-ink-500">
                    {t("启用任意路由后，将按路由条件分流匹配（可同时推「黑五 VPS」与「开源项目」，未启用路由时走全局筛选）")}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const next: PushRoute = {
                        id: `free-${Date.now()}`,
                        name: t("真福利直推"),
                        enabled: true,
                        kinds: ["freebie"],
                        categories: [],
                        obtainModes: ["free", "conditional"],
                        keywords: [],
                        maxPrice: 0,
                        minScore: 65,
                        instant: true,
                        header: t("🎁 真福利精选"),
                      };
                      void save({ routes: [...(s.routes ?? []), next] });
                    }}
                    className="rounded-lg border border-ink-200 bg-surface px-2.5 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100"
                  >
                    {t("+ 真福利路由")}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      save({
                        routes: [
                          ...(s.routes ?? []),
                          {
                            id: `vps-${Date.now()}`,
                            name: t("黑五/VPS 好价"),
                            enabled: true,
                            kinds: ["deal", "freebie"],
                            categories: ["vps", "cloud", "domain"],
                            obtainModes: ["free", "conditional", "paid"],
                            keywords: ["黑五", "vps", "kvm", "年付"],
                            maxPrice: null,
                            minScore: 55,
                            instant: true,
                            header: t("🖥 VPS 好价"),
                          },
                        ],
                      })
                    }
                    className="rounded-lg border border-ink-200 bg-surface px-2.5 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100"
                  >
                    {t("+ 黑五/VPS 路由")}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      save({
                        routes: [
                          ...(s.routes ?? []),
                          {
                            id: `os-${Date.now()}`,
                            name: t("开源项目精选"),
                            enabled: true,
                            kinds: ["opensource"],
                            categories: [],
                            obtainModes: [],
                            keywords: [],
                            maxPrice: null,
                            minScore: 60,
                            instant: false,
                            header: t("📦 开源雷达"),
                          },
                        ],
                      })
                    }
                    className="rounded-lg border border-ink-200 bg-surface px-2.5 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100"
                  >
                    {t("+ 开源项目路由")}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      save({
                        routes: [
                          ...(s.routes ?? []),
                          {
                            id: `news-${Date.now()}`,
                            name: t("新闻资讯早报"),
                            enabled: true,
                            kinds: ["info"],
                            categories: ["finance", "ai", "dev", "opensource", "security", "hardware", "news"],
                            obtainModes: [],
                            keywords: [],
                            maxPrice: null,
                            minScore: 55,
                            instant: false,
                            header: t("📰 新闻资讯"),
                          },
                        ],
                      })
                    }
                    className="rounded-lg border border-ink-200 bg-surface px-2.5 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100"
                  >
                    {t("+ 新闻资讯路由")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const next: PushRoute = {
                        id: `custom-${Date.now()}`,
                        name: t("自定义专题路由"),
                        enabled: true,
                        kinds: [],
                        categories: [],
                        obtainModes: [],
                        keywords: [],
                        maxPrice: null,
                        minScore: 60,
                        instant: false,
                        header: "",
                      };
                      void save({ routes: [...(s.routes ?? []), next] }).then(() => {
                        setEditingRouteId(next.id);
                        setRouteDraft(next);
                        setRouteKeywordsInput("");
                        setRoutePriceInput("");
                      });
                    }}
                    className="rounded-lg border border-brand-border bg-brand-subtle px-2.5 py-1 text-[12px] font-medium text-accent hover:bg-brand-border/30"
                  >
                    {t("+ 新建自定义路由")}
                  </button>
                </div>
              </div>
              {(s.routes?.length ?? 0) > 0 && (
                <div className="mt-2 space-y-2">
                  {(s.routes ?? []).map((rt, idx) => {
                    const isEditing = editingRouteId === rt.id && routeDraft;
                    return (
                      <div
                        key={rt.id}
                        className="rounded-lg border border-ink-200 bg-surface px-3 py-2 text-[12px]"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5 font-medium text-ink-900">
                              <span>{rt.name}</span>
                              <span className="rounded bg-ink-100 px-1.5 py-0.5 text-[11px] text-ink-600">
                                {rt.instant ? t("可即时") : t("仅攒批")}
                              </span>
                              <span className="rounded bg-ink-100 px-1.5 py-0.5 font-mono text-[11px] text-ink-600">
                                {t("≥{n}分", { n: rt.minScore })}
                              </span>
                              {rt.kinds.length > 0 && (
                                <span className="text-[11px] font-normal text-ink-500">
                                  {t("形态：{list}", { list: rt.kinds.map((k) => t(KIND_LABEL[k] ?? k)).join("/") })}
                                </span>
                              )}
                              {rt.categories.length > 0 && (
                                <span className="text-[11px] font-normal text-ink-500">
                                  {t("分类：{list}", { list: rt.categories.map((c) => t(categoryLabel(c))).join("/") })}
                                </span>
                              )}
                              {rt.keywords.length > 0 && (
                                <span className="text-[11px] font-normal text-ink-500">
                                  {t("词：{list}", { list: rt.keywords.join("/") })}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                if (isEditing) {
                                  setEditingRouteId(null);
                                  setRouteDraft(null);
                                } else {
                                  setEditingRouteId(rt.id);
                                  setRouteDraft({ ...rt });
                                  setRouteKeywordsInput(rt.keywords.join(", "));
                                  setRoutePriceInput(rt.maxPrice === null ? "" : String(rt.maxPrice));
                                }
                              }}
                              className="rounded border border-ink-200 px-2 py-0.5 text-[11px] text-ink-700 hover:bg-ink-100"
                            >
                              {isEditing ? t("收起") : t("编辑")}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                save({
                                  routes: (s.routes ?? []).map((x, i) => (i === idx ? { ...x, enabled: !x.enabled } : x)),
                                })
                              }
                              className={
                                "rounded border px-2 py-0.5 text-[11px] font-medium " +
                                (rt.enabled
                                  ? "border-deal-border bg-deal-subtle text-deal"
                                  : "border-ink-200 bg-ink-100 text-ink-500")
                              }
                            >
                              {rt.enabled ? t("已启用") : t("已停用")}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                if (isEditing) {
                                  setEditingRouteId(null);
                                  setRouteDraft(null);
                                }
                                void save({
                                  routes: (s.routes ?? []).filter((_, i) => i !== idx),
                                });
                              }}
                              className="rounded border border-ink-200 px-2 py-0.5 text-[11px] text-ink-500 hover:text-alert"
                            >
                              {t("删除")}
                            </button>
                          </div>
                        </div>

                        {isEditing && routeDraft && (
                          <div className="mt-3 space-y-2.5 border-t border-ink-100 pt-3">
                            <div className="grid gap-2.5 sm:grid-cols-4">
                              <label className="block">
                                <span className="text-[11px] text-ink-500">{t("路由名称")}</span>
                                <input
                                  value={routeDraft.name}
                                  onChange={(e) => setRouteDraft({ ...routeDraft, name: e.target.value })}
                                  className="mt-1 w-full rounded border border-ink-200 bg-surface px-2 py-1 text-[12px] outline-none focus:border-brand"
                                />
                              </label>
                              <label className="block">
                                <span className="text-[11px] text-ink-500">{t("消息前缀头（可选）")}</span>
                                <input
                                  value={routeDraft.header ?? ""}
                                  onChange={(e) => setRouteDraft({ ...routeDraft, header: e.target.value })}
                                  placeholder={t("如：🖥 VPS 好价")}
                                  className="mt-1 w-full rounded border border-ink-200 bg-surface px-2 py-1 text-[12px] outline-none focus:border-brand"
                                />
                              </label>
                              <label className="block">
                                <span className="text-[11px] text-ink-500">{t("最低评分 (0-100)")}</span>
                                <input
                                  type="number"
                                  min={0}
                                  max={100}
                                  value={routeDraft.minScore}
                                  onChange={(e) =>
                                    setRouteDraft({ ...routeDraft, minScore: Number(e.target.value) || 0 })
                                  }
                                  className="mt-1 w-full rounded border border-ink-200 bg-surface px-2 py-1 font-mono text-[12px] outline-none focus:border-brand"
                                />
                              </label>
                              <label className="block">
                                <span className="text-[11px] text-ink-500">{t("最高价（元，空=不限，0=仅免费）")}</span>
                                <input
                                  value={routePriceInput}
                                  onChange={(e) => setRoutePriceInput(e.target.value)}
                                  placeholder={t("留空不限")}
                                  className="mt-1 w-full rounded border border-ink-200 bg-surface px-2 py-1 font-mono text-[12px] outline-none focus:border-brand"
                                />
                              </label>
                            </div>

                            <div className="grid gap-2.5 sm:grid-cols-2">
                              <label className="block">
                                <span className="text-[11px] text-ink-500">{t("主题关键词（逗号分隔，空=不限，命中任意一个即匹配）")}</span>
                                <input
                                  value={routeKeywordsInput}
                                  onChange={(e) => setRouteKeywordsInput(e.target.value)}
                                  placeholder={t("例如：黑五, vps, kvm, claude")}
                                  className="mt-1 w-full rounded border border-ink-200 bg-surface px-2 py-1 text-[12px] outline-none focus:border-brand"
                                />
                              </label>
                              <div className="flex items-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => setRouteDraft({ ...routeDraft, instant: !routeDraft.instant })}
                                  className={
                                    "rounded border px-2.5 py-1 text-[12px] font-medium " +
                                    (routeDraft.instant
                                      ? "border-brand-border bg-brand-subtle text-accent"
                                      : "border-ink-200 bg-surface text-ink-700")
                                  }
                                >
                                  {routeDraft.instant ? t("方式：满足条件可即时推送") : t("方式：仅进入定时攒批汇总")}
                                </button>
                              </div>
                            </div>

                            <div>
                              <span className="text-[11px] text-ink-500">{t("允许形态（不选表示全部有效形态）")}</span>
                              <div className="mt-1 flex flex-wrap gap-1">
                                {KIND_ORDER.map((k) => {
                                  const on = routeDraft.kinds.includes(k);
                                  return (
                                    <button
                                      key={k}
                                      type="button"
                                      onClick={() =>
                                        setRouteDraft({
                                          ...routeDraft,
                                          kinds: on
                                            ? routeDraft.kinds.filter((x) => x !== k)
                                            : [...routeDraft.kinds, k],
                                        })
                                      }
                                      className={
                                        "rounded border px-2 py-0.5 text-[11px] " +
                                        (on
                                          ? "border-brand-border bg-brand-subtle font-medium text-accent"
                                          : "border-ink-200 bg-surface text-ink-600")
                                      }
                                    >
                                      {t(KIND_LABEL[k] ?? k)}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>

                            <div>
                              <span className="text-[11px] text-ink-500">{t("允许获取方式（不选表示不限）")}</span>
                              <div className="mt-1 flex flex-wrap gap-1">
                                {OBTAIN_ORDER.map((o) => {
                                  const on = routeDraft.obtainModes.includes(o);
                                  return (
                                    <button
                                      key={o}
                                      type="button"
                                      onClick={() =>
                                        setRouteDraft({
                                          ...routeDraft,
                                          obtainModes: on
                                            ? routeDraft.obtainModes.filter((x) => x !== o)
                                            : [...routeDraft.obtainModes, o],
                                        })
                                      }
                                      className={
                                        "rounded border px-2 py-0.5 text-[11px] " +
                                        (on
                                          ? "border-brand-border bg-brand-subtle font-medium text-accent"
                                          : "border-ink-200 bg-surface text-ink-600")
                                      }
                                    >
                                      {t(OBTAIN_LABEL[o] ?? o)}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>

                            <div>
                              <div className="flex flex-wrap items-center justify-between gap-1">
                                <span className="text-[11px] text-ink-500">{t("允许分类（不选表示全部分类）")}</span>
                                <div className="flex flex-wrap items-center gap-1">
                                  <span className="text-[11px] text-ink-400">{t("套用频道：")}</span>
                                  {channels.map((ch) => (
                                    <button
                                      key={ch.key}
                                      type="button"
                                      onClick={() => setRouteDraft({ ...routeDraft, categories: categoriesForPreset(ch.key, channels) })}
                                      className="rounded border border-ink-200 bg-surface px-1.5 py-0.5 text-[11px] text-ink-600 hover:border-brand-border hover:text-accent"
                                    >
                                      {t(ch.label)}
                                    </button>
                                  ))}
                                  {routeDraft.categories.length > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => setRouteDraft({ ...routeDraft, categories: [] })}
                                      className="text-[11px] font-medium text-accent hover:underline"
                                    >
                                      {t("清空")}
                                    </button>
                                  )}
                                </div>
                              </div>
                              <div className="mt-1 space-y-1">
                                {CATEGORY_GROUPS.map((group) => (
                                  <div key={group.key} className="flex flex-wrap items-center gap-1">
                                    <span className="w-[52px] shrink-0 text-[11px] text-ink-400">{t(group.label)}</span>
                                    {group.categories.map((ck) => {
                                      const on = routeDraft.categories.includes(ck);
                                      return (
                                        <button
                                          key={ck}
                                          type="button"
                                          title={CATEGORY_DESC[ck]}
                                          onClick={() =>
                                            setRouteDraft({
                                              ...routeDraft,
                                              categories: on
                                                ? routeDraft.categories.filter((x) => x !== ck)
                                                : [...routeDraft.categories, ck],
                                            })
                                          }
                                          className={
                                            "rounded border px-2 py-0.5 text-[11px] " +
                                            (on
                                              ? "border-brand-border bg-brand-subtle font-medium text-accent"
                                              : "border-ink-200 bg-surface text-ink-600")
                                          }
                                        >
                                          {t(CATEGORY_LABEL[ck] ?? ck)}
                                        </button>
                                      );
                                    })}
                                  </div>
                                ))}
                              </div>
                            </div>

                            <div className="flex items-center justify-end gap-2 pt-1">
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingRouteId(null);
                                  setRouteDraft(null);
                                }}
                                className="rounded border border-ink-200 px-3 py-1 text-[12px] text-ink-600 hover:bg-ink-100"
                              >
                                {t("取消")}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const kws = routeKeywordsInput
                                    .split(/[,，]/)
                                    .map((x) => x.trim())
                                    .filter(Boolean);
                                  const pNum = routePriceInput.trim() === "" ? null : Number(routePriceInput.trim());
                                  const updated: PushRoute = {
                                    ...routeDraft,
                                    name: routeDraft.name.trim() || t("未命名路由"),
                                    keywords: kws,
                                    maxPrice: pNum !== null && Number.isFinite(pNum) && pNum >= 0 ? pNum : null,
                                  };
                                  void save({
                                    routes: (s.routes ?? []).map((x, i) => (i === idx ? updated : x)),
                                  }).then(() => {
                                    setEditingRouteId(null);
                                    setRouteDraft(null);
                                  });
                                }}
                                className="rounded bg-solid px-3 py-1 text-[12px] font-medium text-on-solid hover:bg-solid-hover"
                              >
                                {t("保存路由")}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 数据源范围控制 */}
            <div className="rounded-lg border border-ink-200 bg-surface-hover p-3.5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-ink-900">{t("数据源推送范围")}</span>
                <div className="flex items-center gap-1.5">
                  {[
                    { key: "all" as PushSourceMode, label: t("全部启用源") },
                    { key: "include" as PushSourceMode, label: t("仅推指定源") },
                    { key: "exclude" as PushSourceMode, label: t("排除指定源") },
                  ].map((m) => (
                    <button
                      key={m.key}
                      type="button"
                      onClick={() => save({ sourceMode: m.key })}
                      className={
                        "rounded-lg border px-2.5 py-1 text-[12px] font-medium transition-colors " +
                        (s.sourceMode === m.key
                          ? "border-brand-border bg-brand-subtle text-accent"
                          : "border-ink-200 bg-surface text-ink-700 hover:bg-ink-100")
                      }
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>
              {s.sourceMode !== "all" && (
                <div className="mt-2.5 space-y-2">
                  <div className="flex items-center justify-between text-[12px] text-ink-500">
                    <span>
                      {s.sourceMode === "include"
                        ? t("仅推送已选的 {n} 个数据源", { n: s.sourceIds.length })
                        : t("跳过已选的 {n} 个数据源（仍在网页收录）", { n: s.sourceIds.length })}
                    </span>
                    {s.sourceIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => save({ sourceIds: [] })}
                        className="font-medium text-accent hover:underline"
                      >
                        {t("清空选择")}
                      </button>
                    )}
                  </div>
                  <div className="flex max-h-[160px] flex-wrap gap-1.5 overflow-auto rounded-lg border border-ink-200 bg-surface p-2">
                    {enabledSources.map((src) => {
                      const active = s.sourceIds.includes(src.id);
                      return (
                        <button
                          key={src.id}
                          type="button"
                          onClick={() => toggleSourceId(src.id)}
                          className={
                            "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[12px] transition-colors " +
                            (active
                              ? "border-brand-border bg-brand-subtle font-medium text-accent"
                              : "border-ink-200 bg-surface-hover text-ink-700 hover:bg-ink-100")
                          }
                        >
                          {active && <Check size={11} />}
                          {src.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {subTab === "timing" && (
        <div className="grid gap-5 lg:grid-cols-2">
          {/* 评分阈值与消息内容自定义 */}
          <section className="panel space-y-3 p-5">
            <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-950">
              <Zap size={15} className="text-accent" /> {t("触发阈值与消息格式")}
            </div>
            <NumberField
              label={t("立即单发阈值 ≥")}
              hint={t("达到此分数马上单条发出，不等攒批（松手或回车生效）")}
              value={s.instantScore}
              min={0}
              max={100}
              step={5}
              suffix={t(" 分")}
              onCommit={(v) => save({ instantScore: v })}
            />
            <NumberField
              label={t("攒批合发阈值 ≥")}
              hint={t("低于立即阈值的先入攒批队列定时合并发（自动 ≤ 立即阈值 {n} 分）", { n: s.instantScore })}
              value={s.batchScore}
              min={0}
              max={s.instantScore}
              step={5}
              suffix={t(" 分")}
              onCommit={(v) => save({ batchScore: v })}
            />
            <div className="grid grid-cols-2 gap-2">
              <Toggle
                label={t("含兑换码直推")}
                value={s.instantOnCodes}
                onChange={(v) => save({ instantOnCodes: v })}
              />
              <Toggle
                label={t("限量/名额直推")}
                value={s.instantOnUrgent}
                onChange={(v) => save({ instantOnUrgent: v })}
              />
            </div>

            <div className="pt-1">
              <div className="mb-1.5 text-[12px] font-medium text-ink-700">{t("消息元素与去重开关")}</div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <Toggle label={t("带价格")} value={s.includePrice} onChange={(v) => save({ includePrice: v })} />
                <Toggle label={t("带截止日")} value={s.includeDeadline} onChange={(v) => save({ includeDeadline: v })} />
                <Toggle label={t("带评分")} value={s.includeScore} onChange={(v) => save({ includeScore: v })} />
                <Toggle label={t("带获取方式")} value={s.includeObtain} onChange={(v) => save({ includeObtain: v })} />
                <Toggle label={t("带 AI 理由")} value={s.includeAiReason} onChange={(v) => save({ includeAiReason: v })} />
                <Toggle label={t("跨源去重")} value={s.dedupeByTitle} onChange={(v) => save({ dedupeByTitle: v })} />
              </div>
            </div>

            <label className="block rounded-lg border border-ink-200 bg-surface-hover px-3.5 py-2.5">
              <span className="text-[12px] font-medium text-ink-900">{t("自定义消息头前缀（失焦保存，留空用默认）")}</span>
              <input
                value={customHeaderDraft}
                onChange={(e) => setCustomHeaderDraft(e.target.value)}
                onBlur={() => {
                  if (customHeaderDraft.trim() !== s.customHeader) {
                    void save({ customHeader: customHeaderDraft.trim() });
                  }
                }}
                placeholder={t("例如：🛰 资源雷达 · 精选")}
                maxLength={60}
                className="mt-1.5 w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 text-[12px] text-ink-900 outline-none focus:border-brand"
              />
            </label>
          </section>

          {/* 频率限制与夜间免打扰 */}
          <section className="panel space-y-3 p-5">
            <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-950">
              <Clock size={15} className="text-accent" /> {t("频率控制与夜间免打扰")}
            </div>
            <NumberField
              label={t("每小时推送上限")}
              hint={t("含单发与攒批条数总和（1~200）")}
              value={s.maxPerHour}
              min={1}
              max={200}
              suffix={t(" 条")}
              onCommit={(v) => save({ maxPerHour: v })}
            />
            <div className="grid grid-cols-2 gap-2">
              <NumberField
                label={t("单轮最多即时发")}
                value={s.maxPerInstant}
                min={1}
                max={10}
                suffix={t(" 条")}
                onCommit={(v) => save({ maxPerInstant: v })}
              />
              <NumberField
                label={t("单批最多合并发")}
                value={s.maxPerBatch}
                min={1}
                max={20}
                suffix={t(" 条")}
                onCommit={(v) => save({ maxPerBatch: v })}
              />
            </div>

            <label className="block rounded-lg border border-ink-200 bg-surface-hover px-3.5 py-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[13px] font-medium text-ink-900">{t("攒批周期（修改后立即重建定时器）")}</span>
                <span className="font-mono text-[12px] text-accent">
                  {s.batchIntervalMin === 0 ? t("已关闭") : t("每 {n} 分钟", { n: s.batchIntervalMin })}
                </span>
              </div>
              <select
                value={s.batchIntervalMin}
                onChange={(e) => save({ batchIntervalMin: Number(e.target.value) })}
                className="mt-2 w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 text-[12px] text-ink-900 outline-none focus:border-brand"
              >
                <option value={0}>{t("关闭攒批")}</option>
                <option value={5}>{t("每 5 分钟")}</option>
                <option value={10}>{t("每 10 分钟")}</option>
                <option value={15}>{t("每 15 分钟")}</option>
                <option value={30}>{t("每 30 分钟")}</option>
                <option value={60}>{t("每 1 小时")}</option>
                <option value={120}>{t("每 2 小时")}</option>
              </select>
            </label>

            <div className="space-y-2.5 rounded-lg border border-ink-200 bg-surface-hover p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-900">
                  <Moon size={13} className="text-ink-500" /> {t("夜间免打扰时段")}
                </span>
                <div className="flex items-center gap-2">
                  <span className={`text-[12px] font-medium ${payload?.quiet ? "text-code" : "text-ink-500"}`}>
                    {!s.quietEnabled ? t("未启用") : payload?.quiet ? t("免打扰中") : t("正常推送时段")}
                  </span>
                  <button
                    type="button"
                    onClick={() => save({ quietEnabled: !s.quietEnabled })}
                    className={
                      "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors " +
                      (s.quietEnabled ? "bg-solid" : "bg-ink-300")
                    }
                    title={s.quietEnabled ? t("点击关闭夜间免打扰") : t("点击开启夜间免打扰")}
                  >
                    <span
                      className={
                        "inline-block h-3.5 w-3.5 transform rounded-full bg-knob shadow-sm transition-transform " +
                        (s.quietEnabled ? "translate-x-4.5" : "translate-x-0.5")
                      }
                    />
                  </button>
                </div>
              </div>

              {s.quietEnabled && (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="time"
                      value={quietFrom}
                      onChange={(e) => setQuietFrom(e.target.value)}
                      onBlur={() => {
                        const next = `${quietFrom}-${quietTo}`;
                        if (next !== s.quietHours) void save({ quietHours: next });
                      }}
                      className="rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 font-mono text-[12px] text-ink-900 outline-none focus:border-brand"
                    />
                    <span className="text-ink-400">{t("至")}</span>
                    <input
                      type="time"
                      value={quietTo}
                      onChange={(e) => setQuietTo(e.target.value)}
                      onBlur={() => {
                        const next = `${quietFrom}-${quietTo}`;
                        if (next !== s.quietHours) void save({ quietHours: next });
                      }}
                      className="rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 font-mono text-[12px] text-ink-900 outline-none focus:border-brand"
                    />
                    <select
                      value={s.timezone}
                      onChange={(e) => save({ timezone: e.target.value })}
                      className="ml-auto rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 text-[12px] text-ink-800 outline-none focus:border-brand"
                    >
                      <option value="Asia/Shanghai">{t("北京时间 (UTC+8)")}</option>
                      <option value="Asia/Tokyo">{t("东京时间 (UTC+9)")}</option>
                      <option value="UTC">UTC</option>
                      <option value="America/New_York">{t("美东时间")}</option>
                      <option value="Europe/London">{t("伦敦时间")}</option>
                    </select>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    {[
                      { key: "batch" as const, label: t("转入攒批早上发") },
                      { key: "drop" as const, label: t("静默期直接跳过") },
                    ].map((opt) => (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => save({ quietAction: opt.key })}
                        className={
                          "rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition-colors " +
                          (s.quietAction === opt.key
                            ? "border-brand-border bg-brand-subtle text-accent"
                            : "border-ink-200 bg-surface text-ink-700 hover:bg-ink-100")
                        }
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          </section>
        </div>
      )}

      {subTab === "logs" && (
        <div className="space-y-4">
          {/* 预览与测试 */}
          <section className="panel space-y-3.5 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-950">
                  <Sparkles size={15} className="text-accent" /> {t("实时效果预览（不会真正发出）")}
                </div>
                <p className="mt-0.5 text-[12px] text-ink-500">
                  {t("用数据库里未推送的最新 180 条按上述全部筛选条件试算，立刻检查命中和被拦截原因分布。")}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={async () => {
                    setBusy("preview");
                    try {
                      await onPreview();
                    } catch {
                      setOperationError(t("网络异常，试算失败，请重试"));
                    } finally {
                      setBusy(null);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-solid px-3.5 py-2 text-[12px] font-medium text-on-solid transition-colors hover:bg-solid-hover"
                >
                  {busy === "preview" ? <Loader2 size={13} className="animate-spin" /> : <Eye size={13} />} {t("试算推送预览")}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    setBusy("flush");
                    try {
                      if (payload?.quiet && !window.confirm(t("当前处于免打扰时段，仍要手动发送攒批吗？"))) return;
                      await onFlush();
                    } catch {
                      setOperationError(t("网络异常，无法确认发送结果，请查看记录"));
                    } finally {
                      setBusy(null);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-ink-200 bg-surface px-3 py-2 text-[12px] font-medium text-ink-700 hover:bg-ink-100"
                >
                  {busy === "flush" ? <Loader2 size={13} className="animate-spin" /> : <ListOrdered size={13} />} {t("立即发攒批")}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    setBusy("test");
                    try {
                      await onTest();
                    } catch {
                      setOperationError(t("网络异常，无法确认测试结果，请查看记录"));
                    } finally {
                      setBusy(null);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-ink-200 bg-surface px-3 py-2 text-[12px] font-medium text-ink-700 hover:bg-ink-100"
                >
                  {busy === "test" ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />} {t("发测试消息")}
                </button>
              </div>
            </div>

            {preview && (
              <div className="space-y-3 pt-1">
                {preview.rejectedBy && (
                  <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-ink-200 bg-surface-hover px-3 py-2 text-[12px]">
                    <span className="font-medium text-ink-700">
                      {t("扫描 {scanned} 条 · 通过筛选 {matched} 条 · 拦截分布：", { scanned: preview.scanned, matched: preview.matched })}
                    </span>
                    {REJECT_LABELS.filter((r) => (preview.rejectedBy?.[r.key] ?? 0) > 0).map((r) => (
                      <span key={r.key} className="rounded bg-ink-100 px-2 py-0.5 text-ink-600">
                        {r.label} <span className="font-mono font-medium">{preview.rejectedBy?.[r.key]}</span>
                      </span>
                    ))}
                  </div>
                )}

                <div className="grid gap-3 lg:grid-cols-2">
                  <div className="rounded-lg border border-ink-200 bg-surface-hover p-3">
                    <div className="mb-1.5 flex items-center justify-between text-[12px] font-medium text-deal">
                      <span>{t("⚡ 立即推送（够格 {n}）", { n: preview.instantTotal ?? preview.instant.length })}</span>
                      <span className="font-mono text-[11px] text-ink-500">
                        {t("本轮实发 {n} 条", { n: preview.sendableInstant ?? preview.instant.length })}
                      </span>
                    </div>
                    <pre className="max-h-[220px] overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink-700">
                      {preview.instant.length ? preview.instant.join("\n\n") : t("（当前条件下没有触发立即推送的条目）")}
                    </pre>
                  </div>
                  <div className="rounded-lg border border-ink-200 bg-surface-hover p-3">
                    <div className="mb-1.5 text-[12px] font-medium text-accent">
                      {t("📦 攒批队列（够格 {qualified}，内存中已排队 {queued}）", { qualified: preview.batchTotal ?? preview.batch.length, queued: preview.queued })}
                    </div>
                    <pre className="max-h-[220px] overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink-700">
                      {preview.batch.length ? preview.batch.join("\n\n") : t("（当前条件下没有达到攒批阈值的条目）")}
                    </pre>
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* 历史推送记录 */}
          <section className="panel overflow-hidden">
            <div className="border-b border-ink-100 px-5 py-3.5 text-[14px] font-semibold text-ink-950">
              {t("最近推送记录（{n}）", { n: logs.length })}
            </div>
            <div className="max-h-[420px] divide-y divide-ink-100 overflow-auto">
              {logs.length === 0 && (
                <div className="px-5 py-10 text-center text-[12px] text-ink-500">{t("还没有历史推送记录")}</div>
              )}
              {logs.map((l) => (
                <div key={l.id} className="px-5 py-3">
                  <div className="mb-1 flex flex-wrap items-center gap-2 text-[12px]">
                    <span
                      className={
                        "rounded-md px-2 py-0.5 font-medium " +
                        (l.kind === "instant"
                          ? "bg-code-subtle text-code"
                          : l.kind === "batch"
                            ? "bg-brand-subtle text-accent"
                            : "bg-ink-100 text-ink-700")
                      }
                    >
                      {l.kind === "instant" ? t("即时推送") : l.kind === "batch" ? t("攒批推送") : l.kind}
                    </span>
                    <span className="font-mono text-ink-500">{l.created_at.replace("T", " ").slice(5, 19)}</span>
                    <span className="text-ink-600">{t("{n} 条", { n: l.count })}</span>
                    {l.ok === 0 && <span className="rounded bg-alert-subtle px-1.5 py-0.5 text-alert">{t("发送失败")}</span>}
                    {l.reason && <span className="truncate text-ink-500">{t("· 因为 {reason}", { reason: l.reason })}</span>}
                  </div>
                  <pre className="max-h-[72px] overflow-hidden font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink-600">
                    {(l.text ?? "").slice(0, 240)}
                    {(l.text ?? "").length > 240 ? "…" : ""}
                  </pre>
                  {l.error && <div className="mt-1 font-mono text-[11px] text-alert">{l.error}</div>}
                </div>
              ))}
            </div>
          </section>
        </div>
      )}
    </fieldset>
  );
}
