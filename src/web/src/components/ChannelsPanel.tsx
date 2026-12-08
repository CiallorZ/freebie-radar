import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, ChevronDown, LayoutGrid, Loader2, Plus, RotateCcw, Save, Trash2 } from "lucide-react";
import { CATEGORY_GROUPS, CATEGORY_LABEL, KIND_LABEL, channelEditingAllowed, channelQueryDefaults, type ChannelConfig, type ChannelLoadStatus } from "../lib/sources.ts";
import { feedPolicyLabels } from "../lib/feedQuery.ts";
import { t } from "../lib/i18n.ts";

const MAX_CHANNELS = 12;

const clone = (list: ChannelConfig[]): ChannelConfig[] =>
  list.map((ch) => ({ ...ch, categories: [...ch.categories], exclude: [...ch.exclude] }));

/**
 * 外部配置变化时的逐行合并（草稿 / 上一版配置 / 新配置）。
 * 没被用户动过的行换成服务端的归一化结果（去空白、分类去重、order 重算），
 * 动过的行保留草稿——回包与初始加载都不能在打字途中吞掉输入。
 */
function reconcileDraft(draft: ChannelConfig[], previous: ChannelConfig[], next: ChannelConfig[]): ChannelConfig[] {
  const prevByKey = new Map(previous.map((ch) => [ch.key, JSON.stringify(ch)]));
  const nextByKey = new Map(next.map((ch) => [ch.key, ch]));
  const merged = draft.map((row) => {
    const saved = nextByKey.get(row.key);
    // 上一版配置里没有 = 本地新加的；与上一版逐字段不一致 = 用户正在改这一行（顺序由草稿本身决定）
    const untouched = prevByKey.get(row.key) === JSON.stringify(row);
    return saved && untouched ? saved : row;
  });
  // 服务端新增（别处新建）的频道补到末尾：不能因为本地草稿里没有就静默丢掉
  for (const row of next) {
    if (!prevByKey.has(row.key) && !draft.some((ch) => ch.key === row.key)) merged.push(row);
  }
  return merged;
}
/** 频道生效分类 = 包含 − 排除（排除优先）。 */
const effectiveCategories = (ch: ChannelConfig): string[] => ch.categories.filter((key) => !ch.exclude.includes(key));

function defaultKeyFor(list: ChannelConfig[]): string {
  let n = 1;
  while (list.some((ch) => ch.key === `channel-${n}`)) n += 1;
  return `channel-${n}`;
}

/** 只读一行：这个频道到底筛了什么。补上「勾了但没生效」无从排查的洞。 */
function policyLine(ch: ChannelConfig): string {
  const query = channelQueryDefaults(ch);
  const labels = feedPolicyLabels(new URLSearchParams(query).toString()).map((label) => t(label));
  const kinds = (query.kind ?? "").split(",").filter(Boolean).map((kind) => t(KIND_LABEL[kind] ?? kind));
  if (kinds.length) labels.push(t("形态：{list}", { list: kinds.join("/") }));
  return labels.length ? t("当前口径：{list}", { list: labels.join(" · ") }) : t("当前口径：不限");
}

export function ChannelsPanel({
  channels,
  status,
  version,
  configError,
  onReload,
  defaults,
  guestHidden,
  onSaved,
  onNotify,
}: {
  channels: ChannelConfig[];
  /** 配置加载状态：只有 ready 才允许编辑（加载中 / 加载失败一律只读，否则保存会覆盖服务端配置） */
  status: ChannelLoadStatus;
  /** 服务端版本号：保存时原样带回，落后就 409 */
  version: number;
  /**
   * 存储里的频道配置坏了的具体原因（/api/taxonomy 的 channelsError，仅管理员拿得到）。
   * 有值说明当前渲染的是出厂回退——必须显性告知，否则「配置丢了」无从排查。
   */
  configError: string | null;
  /** 重新读服务端配置：保存冲突（409）与加载失败的重试都走它 */
  onReload: () => Promise<{ channels: ChannelConfig[]; version: number } | null>;
  /** 出厂频道快照，仅用于「恢复出厂」提示与说明，不参与渲染 */
  defaults: ChannelConfig[];
  guestHidden: string[];
  onSaved: (channels: ChannelConfig[], version: number) => void;
  onNotify: (message: string) => void;
}) {
  const [draft, setDraft] = useState<ChannelConfig[]>(() => clone(channels));
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // 提交中或配置没读到（加载中 / 失败）都不接受编辑
  const canEdit = channelEditingAllowed(status);
  const locked = busy !== null || !canEdit;
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetArmed, setResetArmed] = useState(false);
  // 删除也是两步：已经存在的频道被删掉后，发出去的 /?preset=xxx 与 RSS 订阅链接会失效，
  // 服务端对未知 preset 不注入任何口径（等于全站流），所以先点一次只「上膛」，再点才真删。
  const [deleteArmed, setDeleteArmed] = useState<string | null>(null);

  // 外部换了配置：首次拿到运行时配置就整份替换（这时还没放开编辑），之后逐行合并，
  // 不覆盖用户正在编辑的行——否则保存回包或初始加载会在打字途中吞掉输入。
  const liveRef = useRef(channels);
  const readyRef = useRef(channelEditingAllowed(status));
  useEffect(() => {
    const previous = liveRef.current;
    const firstLoad = !readyRef.current;
    const editable = channelEditingAllowed(status);
    liveRef.current = channels;
    readyRef.current = editable;
    // 还没真正读到过运行时配置（首屏 / 重新加载 / 加载失败）就整份替换；之后就逐行合并，别吞正在编辑的行
    setDraft((current) => firstLoad || !editable ? clone(channels) : reconcileDraft(current, previous, channels));
  }, [channels, status]);

  // 「确认恢复」是两步按钮：4 秒内没有第二次点击就自动复位，项目里没有 confirm() 先例
  useEffect(() => {
    if (!resetArmed) return;
    const timer = window.setTimeout(() => setResetArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [resetArmed]);
  useEffect(() => {
    if (deleteArmed === null) return;
    const timer = window.setTimeout(() => setDeleteArmed(null), 4000);
    return () => window.clearTimeout(timer);
  }, [deleteArmed]);

  // 标签的比较口径与服务端一致（写入前会 trim）：只改首尾空格不该算「有未保存的修改」
  const comparable = (list: ChannelConfig[]) => JSON.stringify(list.map((ch) => ({ ...ch, label: ch.label.trim() })));
  const dirty = useMemo(() => comparable(draft) !== comparable(channels), [draft, channels]);

  const patch = (index: number, next: Partial<ChannelConfig>) => {
    if (locked) return; // 提交中不接受任何编辑
    setResetArmed(false);
    setDraft((current) => current.map((ch, i) => (i === index ? { ...ch, ...next } : ch)));
  };

  const toggleCategory = (index: number, list: "categories" | "exclude", key: string) => {
    const ch = draft[index];
    if (!ch) return;
    const exists = ch[list].includes(key as ChannelConfig["categories"][number]);
    // 至少保留 1 个包含分类，否则保存时必然被服务端整份拒绝，干脆别让 UI 走到那一步
    if (list === "categories" && exists && ch.categories.length <= 1) return;
    patch(index, {
      [list]: exists ? ch[list].filter((item) => item !== key) : [...ch[list], key],
    } as Partial<ChannelConfig>);
  };

  const move = (index: number, delta: number) => {
    if (locked) return;
    const target = index + delta;
    if (target < 0 || target >= draft.length) return;
    setResetArmed(false);
    setDraft((current) => {
      const next = clone(current);
      const [item] = next.splice(index, 1);
      if (item) next.splice(target, 0, item);
      return next;
    });
  };

  const addChannel = () => {
    if (locked) return;
    if (draft.length >= MAX_CHANNELS) return;
    setResetArmed(false);
    const key = defaultKeyFor(draft);
    setDraft((current) => [...current, { key, label: t("新频道"), categories: ["ai"], exclude: [], visible: true, order: current.length, labelStyle: "category" }]);
    setOpenKey(key);
  };

  const removeChannel = (index: number) => {
    if (locked) return;
    setResetArmed(false);
    setDraft((current) => current.filter((_, i) => i !== index));
  };

  /** 采纳服务端回包：整份替换草稿（不再合并），并同步 live 基准，避免父级状态更新把草稿又合回去。 */
  const adopt = (next: ChannelConfig[], nextVersion: number) => {
    liveRef.current = next;
    readyRef.current = true;
    setDraft(clone(next));
    setConflict(false);
    setError(null);
    onSaved(next, nextVersion);
  };

  /** 保存冲突（409）与加载失败后的「重新加载」：以服务端为准，丢弃本地草稿。 */
  const reloadFromServer = async () => {
    setBusy("reload");
    setError(null);
    const fresh = await onReload();
    setBusy(null);
    if (!fresh) { setError(t("重新加载失败，请稍后重试")); return; }
    adopt(fresh.channels, fresh.version);
  };

  const save = async () => {
    if (!canEdit) return;
    setBusy("save");
    setError(null);
    setConflict(false);
    try {
      const response = await fetch("/api/channels", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channels: draft, version }),
      });
      const data = (await response.json().catch(() => ({}))) as { channels?: ChannelConfig[]; version?: number; error?: string };
      if (!response.ok) {
        // 整份拒绝时保留 draft：用户刚选的东西不能因为一个字段不合法就清空。
        // 409 是版本落后（别人先保存过），给「重新加载」出口，不让用户手动刷整页。
        setError(data.error ?? t("保存失败，请检查输入"));
        setConflict(response.status === 409);
        return;
      }
      if (Array.isArray(data.channels)) {
        // 采纳服务端回包（归一化后的 channels + 新版本），不保留自己的 draft
        adopt(data.channels, typeof data.version === "number" ? data.version : version);
      }
      onNotify(t("频道配置已保存"));
    } catch {
      setError(t("网络异常，保存未完成，请重试"));
    } finally {
      setBusy(null);
    }
  };

  const restore = async () => {
    if (!resetArmed) { setResetArmed(true); return; }
    if (!canEdit) return;
    setResetArmed(false);
    setBusy("reset");
    setError(null);
    setConflict(false);
    try {
      const response = await fetch("/api/channels/reset", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version }) });
      const data = (await response.json().catch(() => ({}))) as { channels?: ChannelConfig[]; version?: number; error?: string };
      if (!response.ok) {
        setError(data.error ?? t("恢复出厂失败，请稍后重试"));
        setConflict(response.status === 409);
        return;
      }
      if (Array.isArray(data.channels)) adopt(data.channels, typeof data.version === "number" ? data.version : 0);
      onNotify(t("已恢复出厂频道"));
    } catch {
      setError(t("网络异常，恢复未完成，请重试"));
    } finally {
      setBusy(null);
    }
  };

  // 没读到运行时配置之前一律只读：加载中给占位，失败给可重试的提示。
  // 这里如果放行编辑，保存就会拿首屏那份出厂频道把服务端配置整份覆盖掉。
  if (!canEdit) {
    return (
      <section className="panel space-y-3 p-5">
        <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-950">
          <LayoutGrid size={14} className="text-accent" />
          {t("内容频道")}
        </div>
        {status === "error" ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-[12px] text-alert">
            <span>{t("频道配置加载失败，请重试")}</span>
            <button
              type="button"
              onClick={() => void reloadFromServer()}
              disabled={busy !== null}
              className="rounded-md border border-alert-border px-2.5 py-1 text-[12px] text-alert transition-colors hover:bg-ink-100 disabled:opacity-60"
            >
              {t("重新加载")}
            </button>
          </div>
        ) : (
          <p className="flex items-center gap-2 text-[12px] text-ink-500"><Loader2 size={13} className="animate-spin" />{t("频道配置加载中…")}</p>
        )}
      </section>
    );
  }

  return (
    <section className="panel space-y-3 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-950">
          <LayoutGrid size={14} className="text-accent" />
          {t("内容频道")}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void restore()}
            disabled={busy !== null}
            className={
              "inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[12px] transition-colors disabled:opacity-60 " +
              (resetArmed
                ? "border-alert-border text-alert hover:bg-ink-100"
                : "border-ink-200 text-ink-600 hover:bg-ink-100 hover:text-ink-900")
            }
          >
            <RotateCcw size={12} />
            {resetArmed ? t("确认恢复出厂") : t("恢复出厂")}
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={!dirty || busy !== null}
            className={
              "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors " +
              (dirty
                ? "bg-solid text-on-solid hover:bg-solid-hover"
                : "border border-ink-200 text-ink-400")
            }
          >
            {busy === "save" ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
            {t("保存频道")}
          </button>
        </div>
      </div>
      <p className="text-[12px] leading-relaxed text-ink-500">
        {t("资源流顶部的频道：标签、收录分类、顺序与显隐；保存后前台立即生效。")}
        {dirty && <span className="ml-1 font-medium text-alert">{t("有未保存的修改")}</span>}
      </p>

      {/* 存储里的配置坏了：当前渲染的是出厂回退，必须显性说出来并给一键恢复，否则只会看到「配置丢了」 */}
      {configError && (
        <div role="alert" className="panel flex flex-wrap items-center gap-2 border-alert-border p-3 text-[12px] text-alert">
          <span>{t("存储的频道配置无法读取，当前按出厂频道运行：{reason}", { reason: configError })}</span>
          <button
            type="button"
            onClick={() => void restore()}
            disabled={busy !== null}
            className="rounded border border-alert-border px-2 py-0.5 text-[12px] transition-colors hover:bg-ink-100 disabled:opacity-60"
          >
            {resetArmed ? t("确认恢复出厂") : t("恢复出厂")}
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="panel flex flex-wrap items-center gap-2 border-alert-border p-3 text-[12px] text-alert">
          <span>{error}</span>
          {conflict && (
            <button
              type="button"
              onClick={() => void reloadFromServer()}
              disabled={busy !== null}
              className="rounded border border-alert-border px-2 py-0.5 text-[12px] transition-colors hover:bg-ink-100 disabled:opacity-60"
            >
              {t("重新加载")}
            </button>
          )}
        </div>
      )}

      <div className="divide-y divide-ink-100 rounded-lg border border-ink-200 bg-surface">
        {draft.map((ch, index) => {
          const effective = effectiveCategories(ch);
          const open = openKey === ch.key;
          const blockedForGuests = guestHidden.length > 0 && effective.length > 0 && effective.every((key) => guestHidden.includes(key));
          return (
            <div key={ch.key} className="px-3 py-2">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                <button
                  type="button"
                  role="switch"
                  aria-checked={ch.visible}
                  aria-label={t("在频道条显示")}
                  onClick={() => patch(index, { visible: !ch.visible })}
                  disabled={locked}
                  className={
                    "inline-flex h-5 items-center gap-1 rounded border px-1.5 text-[11px] transition-colors disabled:opacity-50 " +
                    (ch.visible
                      ? "border-brand-border bg-brand-subtle font-medium text-accent"
                      : "border-ink-200 bg-canvas text-ink-500 hover:text-ink-900")
                  }
                >
                  {ch.visible ? <Check size={11} /> : null}
                  {ch.visible ? t("显示") : t("隐藏")}
                </button>
                <input
                  value={ch.label}
                  onChange={(event) => patch(index, { label: event.target.value })}
                  disabled={locked}
                  aria-label={t("频道标签")}
                  maxLength={16}
                  className="h-7 w-[7.5rem] rounded-md border border-ink-200 bg-canvas px-2 text-[12px] text-ink-900 outline-none focus:border-accent disabled:opacity-60"
                />
                <button
                  type="button"
                  onClick={() => setOpenKey(open ? null : ch.key)}
                  aria-expanded={open}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-ink-200 bg-surface px-2 text-[12px] text-ink-600 transition-colors hover:text-ink-900"
                >
                  {t("收录 {n} 类", { n: effective.length })}
                  <ChevronDown size={12} className={open ? "rotate-180 transition-transform" : "transition-transform"} />
                </button>
                {/* 当前口径在窄屏独占一行并允许换行：截断会让「这个频道到底筛了什么」完全看不见 */}
                <span className="w-full min-w-0 text-[11px] leading-snug text-ink-500 sm:w-auto sm:flex-1 sm:truncate">{policyLine(ch)}</span>
                <div className="flex shrink-0 items-center gap-0.5 sm:ml-auto">
                  <button type="button" onClick={() => move(index, -1)} disabled={locked || index === 0} aria-label={t("上移")} title={t("上移")}
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-500 hover:bg-ink-100 hover:text-ink-900 disabled:opacity-40">
                    <ArrowUp size={13} />
                  </button>
                  <button type="button" onClick={() => move(index, 1)} disabled={locked || index === draft.length - 1} aria-label={t("下移")} title={t("下移")}
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-500 hover:bg-ink-100 hover:text-ink-900 disabled:opacity-40">
                    <ArrowDown size={13} />
                  </button>
                  <button type="button"
                    disabled={locked}
                    onClick={() => {
                      if (deleteArmed === ch.key) { removeChannel(index); setDeleteArmed(null); return; }
                      setDeleteArmed(ch.key);
                    }}
                    aria-label={deleteArmed === ch.key ? t("再点一次确认删除") : t("删除频道")}
                    title={deleteArmed === ch.key ? t("再点一次确认删除，该频道的分享与 RSS 链接会失效") : t("删除频道")}
                    className={`inline-flex h-6 w-6 items-center justify-center rounded transition-colors ${deleteArmed === ch.key ? "bg-alert/10 text-alert" : "text-ink-500 hover:bg-ink-100 hover:text-alert"}`}>
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>

              {open && (
                <div className="mt-2 space-y-2 rounded-md border border-ink-100 bg-canvas/60 p-2.5">
                  <div>
                    <div className="mb-1 text-[11px] font-medium text-ink-700">{t("包含分类（至少 1 个）")}</div>
                    <div className="space-y-1">
                      {CATEGORY_GROUPS.map((group) => (
                        <div key={group.key} className="flex flex-wrap items-center gap-1">
                          <span className="w-16 shrink-0 text-[11px] text-ink-400">{t(group.label)}</span>
                          {group.categories.map((key) => (
                            <button
                              key={key}
                              type="button"
                              aria-pressed={ch.categories.includes(key)}
                              onClick={() => toggleCategory(index, "categories", key)}
                              disabled={locked}
                              className={
                                "rounded border px-1.5 py-0.5 text-[11px] transition-colors disabled:opacity-50 " +
                                (ch.categories.includes(key)
                                  ? "border-brand-border bg-brand-subtle font-medium text-accent"
                                  : "border-ink-200 bg-surface text-ink-600 hover:text-ink-900")
                              }
                            >
                              {t(CATEGORY_LABEL[key] ?? key)}
                            </button>
                          ))}
                        </div>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="mb-1 text-[11px] font-medium text-ink-700">{t("排除分类（排除优先于包含）")}</div>
                    <div className="space-y-1">
                      {CATEGORY_GROUPS.map((group) => (
                        <div key={group.key} className="flex flex-wrap items-center gap-1">
                          <span className="w-16 shrink-0 text-[11px] text-ink-400">{t(group.label)}</span>
                          {group.categories.map((key) => (
                            <button
                              key={key}
                              type="button"
                              aria-pressed={ch.exclude.includes(key)}
                              onClick={() => toggleCategory(index, "exclude", key)}
                              disabled={locked}
                              className={
                                "rounded border px-1.5 py-0.5 text-[11px] transition-colors disabled:opacity-50 " +
                                (ch.exclude.includes(key)
                                  ? "border-alert-border bg-canvas font-medium text-alert"
                                  : "border-ink-200 bg-surface text-ink-600 hover:text-ink-900")
                              }
                            >
                              {t(CATEGORY_LABEL[key] ?? key)}
                            </button>
                          ))}
                        </div>
                      ))}
                    </div>
                  </div>
                  <label className="flex items-center gap-1.5 text-[11px] text-ink-600">
                    <input
                      type="checkbox"
                      checked={ch.labelStyle === "news"}
                      onChange={(event) => patch(index, { labelStyle: event.target.checked ? "news" : "category" })}
                      disabled={locked}
                    />
                    {t("栏目名按资讯口径（新闻/资讯类频道用资讯栏目名）")}
                  </label>
                  {ch.categories.some((key) => ch.exclude.includes(key)) && (
                    <p className="text-[11px] text-alert">{t("已同时勾选，排除优先")}</p>
                  )}
                  {blockedForGuests && (
                    <p className="text-[11px] text-alert">{t("这个频道对未登录访客是空的（分类被站点访问策略隐藏）")}</p>
                  )}
                  <p className="text-[11px] text-ink-400">{t("频道参数 key：{key}（链接参数 ?preset={key}，创建后不可修改）", { key: ch.key })}</p>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={addChannel}
          disabled={locked || draft.length >= MAX_CHANNELS}
          className="inline-flex items-center gap-1 rounded-md border border-ink-200 px-2.5 py-1 text-[12px] text-ink-700 transition-colors hover:bg-ink-100 disabled:opacity-60"
        >
          <Plus size={12} />
          {t("新增频道")}
        </button>
        <span className="text-[11px] text-ink-400">{t("最多 {n} 个频道；出厂 {m} 个", { n: MAX_CHANNELS, m: defaults.length })}</span>
      </div>
    </section>
  );
}
