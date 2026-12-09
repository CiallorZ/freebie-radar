import { useCallback, useEffect, useState } from "react";
import {
  Ban,
  Check,
  Copy,
  DownloadCloud,
  KeyRound,
  Loader2,
  Lock,
  Megaphone,
  RefreshCw,
  ShieldCheck,
  Ticket,
  Users,
} from "lucide-react";
import { getToken } from "../lib/auth.ts";
import { t } from "../lib/i18n.ts";

type Access = {
  loginEnabled: boolean;
  suspendUserSessionsOnClose: boolean;
  registrationMode: "open" | "invite" | "closed";
  minTrustLevel: number;
  maxUsers: number;
};

type Onboarding = { enabled: boolean; title: string; content: string; showGuideCards: boolean; version: number; tourEnabled?: boolean; tourVersion?: number };

type Invite = {
  id: number;
  code: string;
  max_uses: number;
  used_count: number;
  disabled: number;
  note: string | null;
  expires_at: string | null;
  created_at: string;
};

type AdminUser = {
  id: number;
  linuxdo_id: number;
  username: string;
  name: string | null;
  trust_level: number;
  disabled: number;
  created_at: string;
  last_login_at: string;
  hidden: number;
  starred: number;
  push_enabled: number;
};

type FeedToken = { token: string; source: "env" | "settings"; loginRequired: boolean; url: string };

type BuildInfo = {
  version: string;
  commitShort: string | null;
  branch: string | null;
  runtimeMode: "git" | "docker-webhook" | "docker-readonly";
  buildTime: string | null;
};

type UpdateCheck = {
  runtimeMode: string;
  current: BuildInfo;
  available: boolean;
  behind: number;
  latest: { short: string; message: string; date: string; author: string } | null;
  commits: { short: string; message: string; date: string; author: string }[];
  dirtyFiles: string[];
  canAutoUpdate: boolean;
  notes: string[];
};

type UpdateJob = {
  id: string;
  status: "running" | "done" | "failed";
  steps: { name: string; status: string; detail?: string }[];
  log: string;
  error: string | null;
  restartScheduled: boolean;
};

const authHeaders = (): Record<string, string> => {
  const token = getToken();
  return token ? { authorization: "Bearer " + token } : {};
};

const jsonAuth = (): Record<string, string> => ({ "content-type": "application/json", ...authHeaders() });

function Section({ icon: Icon, title, desc, children }: { icon: typeof Users; title: string; desc?: string; children: React.ReactNode }) {
  return (
    <section className="panel space-y-3 p-5">
      <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-950">
        <Icon size={14} className="text-accent" /> {title}
      </div>
      {desc && <p className="text-[12px] leading-relaxed text-ink-500">{desc}</p>}
      {children}
    </section>
  );
}

const MODE_LABEL: Record<string, string> = {
  git: t("Git 源码直跑"),
  "docker-webhook": t("Docker + 宿主机 Webhook"),
  "docker-readonly": t("Docker（只读，需宿主机操作）"),
};

export function SiteAdminPanel({ onPublicConfigChange }: { onPublicConfigChange?: () => void }) {
  const [access, setAccess] = useState<Access | null>(null);
  const [onboarding, setOnboarding] = useState<Onboarding | null>(null);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [build, setBuild] = useState<BuildInfo | null>(null);
  const [hostCmd, setHostCmd] = useState("");
  const [check, setCheck] = useState<UpdateCheck | null>(null);
  const [job, setJob] = useState<UpdateJob | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [inviteCount, setInviteCount] = useState(5);
  const [inviteUses, setInviteUses] = useState(1);
  const [inviteDays, setInviteDays] = useState(0);
  const [inviteNote, setInviteNote] = useState("");
  const [feedToken, setFeedToken] = useState<FeedToken | null>(null);
  const [localName, setLocalName] = useState("");
  const [localPass, setLocalPass] = useState("");
  const [resetFor, setResetFor] = useState<number | null>(null);
  const [resetPass, setResetPass] = useState("");
  const [issued, setIssued] = useState<string | null>(null);

  const notify = useCallback((m: string) => {
    setMsg(m);
    setTimeout(() => setMsg(null), 2600);
  }, []);

  const loadAll = useCallback(async () => {
    const [ov, inv, usr, feed] = await Promise.all([
      fetch("/api/admin/overview", { headers: authHeaders() }).then((r) => (r.ok ? r.json() : null)),
      fetch("/api/admin/invites", { headers: authHeaders() }).then((r) => (r.ok ? r.json() : null)),
      fetch("/api/admin/users?limit=200", { headers: authHeaders() }).then((r) => (r.ok ? r.json() : null)),
      fetch("/api/admin/site-feed-token", { headers: authHeaders() }).then((r) => (r.ok ? r.json() : null)),
    ]);
    if (feed) setFeedToken(feed as FeedToken);
    if (ov) {
      setAccess(ov.access as Access);
      setOnboarding(ov.onboarding as Onboarding);
      setBuild(ov.build as BuildInfo);
      setHostCmd(String(ov.hostUpdateCommand ?? ""));
    }
    if (inv) setInvites((inv.codes ?? []) as Invite[]);
    if (usr) setUsers((usr.users ?? []) as AdminUser[]);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const patchAccess = async (patch: Partial<Access>) => {
    const res = await fetch("/api/admin/access", { method: "PATCH", headers: jsonAuth(), body: JSON.stringify(patch) });
    const data = (await res.json().catch(() => ({}))) as { access?: Access; error?: string };
    if (!res.ok) return notify(data.error ?? t("保存失败"));
    setAccess(data.access ?? null);
    onPublicConfigChange?.();
    notify(t("已保存"));
  };

  const saveOnboarding = async (patch: Record<string, unknown>) => {
    const res = await fetch("/api/admin/onboarding", { method: "PATCH", headers: jsonAuth(), body: JSON.stringify(patch) });
    const data = (await res.json().catch(() => ({}))) as { onboarding?: Onboarding; error?: string };
    if (!res.ok) return notify(data.error ?? t("保存失败"));
    setOnboarding(data.onboarding ?? null);
    onPublicConfigChange?.();
    notify(t("已保存"));
  };

  const runCheck = async () => {
    setBusy("check");
    try {
      const res = await fetch("/api/admin/update/check", { headers: authHeaders() });
      const data = (await res.json().catch(() => ({}))) as UpdateCheck & { error?: string };
      if (!res.ok) return notify(data.error ?? t("检查失败"));
      setCheck(data);
      notify(data.available ? t("发现 {n} 个新提交", { n: data.behind }) : t("已是最新"));
    } finally {
      setBusy(null);
    }
  };

  const runUpdate = async () => {
    setBusy("update");
    try {
      const res = await fetch("/api/admin/update/run", { method: "POST", headers: authHeaders() });
      const data = (await res.json().catch(() => ({}))) as { job?: UpdateJob; error?: string };
      if (!res.ok) return notify(data.error ?? t("启动失败"));
      setJob(data.job ?? null);
      pollJob();
    } finally {
      setBusy(null);
    }
  };

  const pollJob = useCallback(() => {
    let n = 0;
    const timer = setInterval(async () => {
      n += 1;
      const res = await fetch("/api/admin/update/status", { headers: authHeaders() });
      if (res.ok) {
        const data = (await res.json()) as { job: UpdateJob | null };
        setJob(data.job);
        if (data.job && data.job.status !== "running") {
          clearInterval(timer);
          notify(data.job.status === "done" ? t("更新完成") : t("更新失败：") + (data.job.error ?? ""));
        }
      }
      if (n > 100) clearInterval(timer);
    }, 2000);
  }, [notify]);

  return (
    <div className="space-y-4">
      {msg && (
        <div className="toast-enter fixed bottom-6 left-1/2 z-[60] -translate-x-1/2 rounded-lg border border-ink-700 bg-solid px-3.5 py-2 text-[12px] font-medium text-on-solid">
          {msg}
        </div>
      )}

      <Section
        icon={ShieldCheck}
        title={t("访问控制")}
        desc={t("登录与注册规则保存后立即生效；普通账号登录不会获得站点管理权限。")}
      >
        {!access ? (
          <div className="text-[12px] text-ink-500">{t("加载中…")}</div>
        ) : (
          <div className="space-y-2.5">
            <label className="flex items-center justify-between gap-2 rounded-lg border border-ink-200 bg-surface-hover px-3 py-2 text-[12px] text-ink-800">
              <span>{t("开放登录入口")}</span>
              <input
                type="checkbox"
                checked={access.loginEnabled}
                onChange={(e) => void patchAccess({ loginEnabled: e.target.checked })}
                className="h-3.5 w-3.5 accent-[var(--color-accent)]"
              />
            </label>
            <label className="flex items-center justify-between gap-2 rounded-lg border border-ink-200 bg-surface-hover px-3 py-2 text-[12px] text-ink-800">
              <span>{t("关闭登录时同步暂停个人端（维护模式）")}</span>
              <input
                type="checkbox"
                checked={access.suspendUserSessionsOnClose}
                onChange={(e) => void patchAccess({ suspendUserSessionsOnClose: e.target.checked })}
                className="h-3.5 w-3.5 accent-[var(--color-accent)]"
              />
            </label>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[12px] text-ink-700">{t("注册模式")}</span>
              {(
                [
                  ["open", t("开放注册")],
                  ["invite", t("邀请码注册")],
                  ["closed", t("停止新注册")],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => void patchAccess({ registrationMode: key })}
                  className={
                    "rounded-lg border px-2.5 py-1 text-[12px] font-medium " +
                    (access.registrationMode === key
                      ? "border-brand-border bg-brand-subtle text-accent"
                      : "border-ink-200 bg-surface text-ink-700 hover:bg-ink-100")
                  }
                >
                  {label}
                </button>
              ))}
            </div>
            <label className="flex items-center justify-between gap-2 rounded-lg border border-ink-200 bg-surface-hover px-3 py-2 text-[12px] text-ink-800">
              <span>{t("最低 LINUX DO 信任等级")}</span>
              <select
                value={access.minTrustLevel}
                onChange={(e) => void patchAccess({ minTrustLevel: Number(e.target.value) })}
                className="rounded border border-ink-200 bg-surface px-2 py-1 text-[12px] text-ink-900 outline-none focus:border-accent"
              >
                {[0, 1, 2, 3, 4].map((n) => (
                  <option key={n} value={n}>
                    TL{n}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center justify-between gap-2 rounded-lg border border-ink-200 bg-surface-hover px-3 py-2 text-[12px] text-ink-800">
              <span>
                {t("注册名额上限")}
                <span className="ml-1.5 text-[11px] text-ink-500">{t("0 = 不限；满了只挡新注册，老用户照常登录")}</span>
              </span>
              <input
                type="number"
                min={0}
                max={100000}
                value={access.maxUsers}
                onChange={(e) => void patchAccess({ maxUsers: Number(e.target.value) })}
                className="w-24 rounded border border-ink-200 bg-surface px-2 py-1 text-right text-[12px] text-ink-900 outline-none focus:border-accent"
              />
            </label>
          </div>
        )}
      </Section>

      <Section icon={Lock} title={t("登录墙")} desc={t("开启后未登录访客只看得到登录页；RSS 订阅改用站点级 token。开关由 LOGIN_REQUIRED 环境变量控制，改完重启生效。")}>
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <span
            className={
              "rounded px-2 py-0.5 font-mono " +
              (feedToken?.loginRequired ? "bg-alert-subtle text-alert" : "bg-ink-100 text-ink-600")
            }
          >
            LOGIN_REQUIRED {feedToken?.loginRequired ? t("生效中") : t("未启用")}
          </span>
          <span className="text-ink-500">
            {feedToken?.loginRequired
              ? t("未登录访客访问任何数据接口都会得到 401，只有 OAuth 登录与站点元信息放行。")
              : t("当前访客可匿名浏览；开启需要 SITE_MODE=public 且配好任一登录方式。")}
          </span>
        </div>

        {feedToken && (
          <div className="rounded-lg border border-ink-200 bg-surface-hover p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-ink-900">{t("站点级 Feed 链接")}</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(feedToken.url);
                      notify(t("已复制"));
                    } catch {
                      /* clipboard 不可用时用户可以手动选择 */
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-ink-200 bg-surface px-2 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100"
                >
                  <Copy size={12} /> {t("复制")}
                </button>
                <button
                  type="button"
                  disabled={busy !== null || feedToken.source === "env"}
                  onClick={async () => {
                    setBusy("feed-token");
                    try {
                      const res = await fetch("/api/admin/site-feed-token", { method: "POST", headers: authHeaders() });
                      const data = (await res.json().catch(() => ({}))) as typeof feedToken | { error?: string };
                      if (!res.ok) return notify((data as { error?: string }).error ?? t("重置失败"));
                      setFeedToken(data as typeof feedToken);
                      notify(t("已重置，旧链接立即失效"));
                    } finally {
                      setBusy(null);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-ink-200 bg-surface px-2 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100 disabled:opacity-60"
                >
                  {busy === "feed-token" ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} {t("重置")}
                </button>
              </div>
            </div>
            <code className="mt-1.5 block overflow-x-auto rounded border border-ink-200 bg-surface px-2 py-1.5 font-mono text-[11px] whitespace-nowrap text-ink-700">
              {feedToken.url}
            </code>
            <p className="mt-1 text-[11px] leading-relaxed text-ink-500">
              {feedToken.source === "env"
                ? t("token 来自 SITE_FEED_TOKEN 环境变量，面板改不了；要换请在部署配置里修改后重启。")
                : t("重置后旧 token 立即失效，已分发的订阅链接需要重新分发。")}
            </p>
          </div>
        )}
      </Section>
      <Section icon={Ticket} title={t("邀请码")} desc={t("为新用户生成邀请码，可设置使用次数与有效期；已有账号无需重复注册。")}>
        <div className="flex flex-wrap items-end gap-2">
          {[
            { label: t("数量"), value: inviteCount, set: setInviteCount, max: 50 },
            { label: t("每码可用次数"), value: inviteUses, set: setInviteUses, max: 10000 },
            { label: t("有效天数（0=永久）"), value: inviteDays, set: setInviteDays, max: 3650 },
          ].map((f) => (
            <label key={f.label} className="block">
              <span className="block text-[12px] text-ink-600">{f.label}</span>
              <input
                type="number"
                min={0}
                max={f.max}
                value={f.value}
                onChange={(e) => f.set(Number(e.target.value))}
                className="mt-1 w-[110px] rounded-lg border border-ink-200 bg-surface px-2 py-1.5 text-[12px] text-ink-950 outline-none focus:border-accent"
              />
            </label>
          ))}
          <label className="block">
            <span className="block text-[12px] text-ink-600">{t("备注")}</span>
            <input
              value={inviteNote}
              onChange={(e) => setInviteNote(e.target.value)}
              placeholder={t("可选")}
              className="mt-1 w-[150px] rounded-lg border border-ink-200 bg-surface px-2 py-1.5 text-[12px] text-ink-950 outline-none focus:border-accent"
            />
          </label>
          <button
            type="button"
            onClick={async () => {
              setBusy("invite");
              try {
                const res = await fetch("/api/admin/invites", {
                  method: "POST",
                  headers: jsonAuth(),
                  body: JSON.stringify({ count: inviteCount, maxUses: inviteUses, expiresDays: inviteDays, note: inviteNote }),
                });
                const data = (await res.json().catch(() => ({}))) as { created?: Invite[]; codes?: Invite[]; error?: string };
                if (!res.ok) return notify(data.error ?? t("生成失败"));
                setInvites((data.codes ?? []) as Invite[]);
                notify(t("已生成 {n} 个邀请码", { n: data.created?.length ?? 0 }));
                setInviteNote("");
              } finally {
                setBusy(null);
              }
            }}
            disabled={busy !== null}
            className="inline-flex items-center gap-1.5 rounded-lg bg-solid px-3 py-1.5 text-[12px] font-medium text-on-solid hover:bg-solid-hover disabled:opacity-60"
          >
            {busy === "invite" ? <Loader2 size={12} className="animate-spin" /> : <Ticket size={12} />} {t("生成")}
          </button>
        </div>

        <div className="max-h-[260px] divide-y divide-ink-100 overflow-auto rounded-lg border border-ink-200">
          {invites.length === 0 && <div className="px-3 py-6 text-center text-[12px] text-ink-500">{t("还没有邀请码")}</div>}
          {invites.map((v) => (
            <div key={v.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-[12px]">
              <code className="font-mono font-medium text-ink-900">{v.code}</code>
              <span className="text-ink-500">
                {v.used_count}/{v.max_uses}
              </span>
              {v.note && <span className="text-ink-500">· {v.note}</span>}
              {v.expires_at && <span className="text-ink-400">{t("· {date} 到期", { date: v.expires_at.slice(0, 10) })}</span>}
              {v.disabled === 1 && <span className="rounded bg-ink-100 px-1.5 py-0.5 text-ink-600">{t("已停用")}</span>}
              <div className="ml-auto flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(v.code);
                      notify(t("已复制"));
                    } catch {
                      /* ignore */
                    }
                  }}
                  className="rounded p-1 text-ink-400 hover:bg-ink-100 hover:text-ink-900"
                  title={t("复制")}
                >
                  <Copy size={12} />
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const res = await fetch("/api/admin/invites/" + v.id, {
                      method: "PATCH",
                      headers: jsonAuth(),
                      body: JSON.stringify({ disabled: v.disabled !== 1 }),
                    });
                    if (res.ok) setInvites(((await res.json()) as { codes: Invite[] }).codes);
                  }}
                  className="rounded px-1.5 py-0.5 text-[12px] text-ink-600 hover:bg-ink-100"
                >
                  {v.disabled === 1 ? t("启用") : t("停用")}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const res = await fetch("/api/admin/invites/" + v.id, { method: "DELETE", headers: authHeaders() });
                    if (res.ok) setInvites(((await res.json()) as { codes: Invite[] }).codes);
                  }}
                  className="rounded px-1.5 py-0.5 text-[12px] text-alert hover:bg-ink-100"
                >
                  {t("删除")}
                </button>
              </div>
            </div>
          ))}
        </div>
      </Section>

            <Section icon={Users} title={t("已注册用户（{n}）", { n: users.length })} desc={t("封禁会同时清掉该用户的登录态；个人 Bot 推送也会随之停用。本地账号没有第三方授权，只能由管理员在这里创建。")}>
        <div className="max-h-[280px] divide-y divide-ink-100 overflow-auto rounded-lg border border-ink-200">
          {users.length === 0 && <div className="px-3 py-6 text-center text-[12px] text-ink-500">{t("还没有用户")}</div>}
          {users.map((u) => (
            <div key={u.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-[12px]">
              <span className="font-medium text-ink-900">{u.name ?? u.username}</span>
              <span className="text-ink-500">@{u.username}</span>
              <span className="rounded bg-ink-100 px-1.5 py-0.5 text-ink-600">TL{u.trust_level}</span>
              <span className="text-ink-500">
                {t("收藏 {starred} · 关闭 {hidden}", { starred: u.starred, hidden: u.hidden })} {u.push_enabled === 1 ? t("· 个人推送") : ""}
              </span>
              <span className="text-ink-400">{t("最近 {date}", { date: u.last_login_at.slice(0, 10) })}</span>
              {u.disabled === 1 && <span className="rounded bg-alert-subtle px-1.5 py-0.5 text-alert">{t("已封禁")}</span>}
              <button
                type="button"
                onClick={() => {
                  setResetFor(resetFor === u.id ? null : u.id);
                  setResetPass("");
                  setIssued(null);
                }}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[12px] text-ink-600 hover:bg-ink-100"
              >
                <KeyRound size={11} /> {t("重置密码")}
              </button>
              <button
                type="button"
                onClick={async () => {
                  const res = await fetch("/api/admin/users/" + u.id, {
                    method: "PATCH",
                    headers: jsonAuth(),
                    body: JSON.stringify({ disabled: u.disabled !== 1 }),
                  });
                  if (res.ok) {
                    setUsers((prev) => prev.map((x) => (x.id === u.id ? { ...x, disabled: u.disabled === 1 ? 0 : 1 } : x)));
                    notify(u.disabled === 1 ? t("已解封") : t("已封禁"));
                  }
                }}
                className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[12px] text-ink-600 hover:bg-ink-100"
              >
                {u.disabled === 1 ? <Check size={11} /> : <Ban size={11} />}
                {u.disabled === 1 ? t("解封") : t("封禁")}
              </button>
              {resetFor === u.id && (
                <div className="flex w-full flex-wrap items-center gap-2 rounded-md border border-ink-200 bg-surface-hover px-2 py-1.5">
                  <input
                    value={resetPass}
                    onChange={(e) => setResetPass(e.target.value)}
                    placeholder={t("新密码（留空则生成一次性密码）")}
                    maxLength={128}
                    className="w-[220px] rounded border border-ink-200 bg-surface px-2 py-1 font-mono text-[12px] text-ink-950 outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={async () => {
                      setBusy("reset-password");
                      try {
                        const res = await fetch("/api/admin/users/" + u.id + "/password", {
                          method: "POST",
                          headers: jsonAuth(),
                          body: JSON.stringify(resetPass ? { password: resetPass } : {}),
                        });
                        const data = (await res.json().catch(() => ({}))) as { password?: string; error?: string };
                        if (!res.ok) return notify(data.error ?? t("重置失败"));
                        setIssued(data.password ?? t("已重置，旧密码立即失效"));
                        setResetPass("");
                      } finally {
                        setBusy(null);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-md bg-solid px-2 py-1 text-[12px] font-medium text-on-solid hover:bg-solid-hover disabled:opacity-60"
                  >
                    {busy === "reset-password" ? <Loader2 size={11} className="animate-spin" /> : <KeyRound size={11} />} {t("确认重置")}
                  </button>
                  {issued && <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-deal">{issued}</code>}
                </div>
              )}
            </div>
          ))}
        </div>

        {/* 本地账号（账号密码登录）：站点不开放自助注册，只能在这里发号 */}
        <div className="flex flex-wrap items-end gap-2">
          <label className="block">
            <span className="block text-[12px] text-ink-600">{t("本地账号用户名")}</span>
            <input
              value={localName}
              onChange={(e) => setLocalName(e.target.value)}
              placeholder="member-01"
              maxLength={32}
              className="mt-1 w-[160px] rounded-lg border border-ink-200 bg-surface px-2 py-1.5 font-mono text-[12px] text-ink-950 outline-none focus:border-accent"
            />
          </label>
          <label className="block">
            <span className="block text-[12px] text-ink-600">{t("初始密码")}</span>
            <input
              value={localPass}
              onChange={(e) => setLocalPass(e.target.value)}
              placeholder={t("至少 8 位")}
              maxLength={128}
              className="mt-1 w-[180px] rounded-lg border border-ink-200 bg-surface px-2 py-1.5 font-mono text-[12px] text-ink-950 outline-none focus:border-accent"
            />
          </label>
          <button
            type="button"
            disabled={busy !== null || !localName.trim() || localPass.length < 8}
            onClick={async () => {
              setBusy("create-local");
              try {
                const res = await fetch("/api/admin/users/local", {
                  method: "POST",
                  headers: jsonAuth(),
                  body: JSON.stringify({ username: localName.trim(), password: localPass }),
                });
                const data = (await res.json().catch(() => ({}))) as { error?: string };
                if (!res.ok) return notify(data.error ?? t("创建失败"));
                notify(t("已创建本地账号 {name}", { name: localName.trim() }));
                setLocalName("");
                setLocalPass("");
                void loadAll();
              } finally {
                setBusy(null);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-ink-200 bg-surface px-3 py-1.5 text-[12px] font-medium text-ink-700 hover:bg-ink-100 disabled:opacity-60"
          >
            {busy === "create-local" ? <Loader2 size={12} className="animate-spin" /> : <KeyRound size={12} />} {t("创建本地账号")}
          </button>
        </div>
      </Section>

      <Section icon={Megaphone} title={t("入站公告与新手引导")} desc={t("公告按版本提示一次，不阻断浏览；聚光灯导览会带新访客走一遍主要入口。两者各自有版本号，改版本号后所有人下次进站重看一次。")}>
        {!onboarding ? (
          <div className="text-[12px] text-ink-500">{t("加载中…")}</div>
        ) : (
          <div className="space-y-2.5">
            <label className="block">
              <span className="text-[12px] text-ink-700">{t("标题")}</span>
              <input
                defaultValue={onboarding.title}
                onBlur={(e) => e.target.value !== onboarding.title && void saveOnboarding({ title: e.target.value })}
                className="mt-1 w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 text-[12px] text-ink-950 outline-none focus:border-accent"
              />
            </label>
            <label className="block">
              <span className="text-[12px] text-ink-700">{t("正文")}</span>
              <textarea
                defaultValue={onboarding.content}
                rows={6}
                onBlur={(e) => e.target.value !== onboarding.content && void saveOnboarding({ content: e.target.value })}
                className="mt-1 w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 text-[13px] leading-relaxed text-ink-950 outline-none focus:border-accent"
              />
            </label>
            <div className="flex flex-wrap items-center gap-3 text-[12px] text-ink-700">
              <label className="inline-flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={onboarding.enabled}
                  onChange={(e) => void saveOnboarding({ enabled: e.target.checked })}
                  className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                />
                {t("启用公告")}
              </label>
              <label className="inline-flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={onboarding.showGuideCards}
                  onChange={(e) => void saveOnboarding({ showGuideCards: e.target.checked })}
                  className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                />
                {t("显示使用指南")}
              </label>
              <span className="text-ink-400">{t("当前版本 v{n}", { n: onboarding.version })}</span>
              <button
                type="button"
                onClick={() => void saveOnboarding({ bumpVersion: true })}
                className="rounded-lg border border-ink-200 bg-surface px-2.5 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100"
              >
                {t("更新版本并重新提示")}
              </button>
            </div>

            {/* 聚光灯导览：与公告共用 Onboarding 配置，但版本号独立 */}
            <div className="flex flex-wrap items-center gap-3 border-t border-ink-100 pt-2.5 text-[12px] text-ink-700">
              <label className="inline-flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={onboarding.tourEnabled !== false}
                  onChange={(e) => void saveOnboarding({ tourEnabled: e.target.checked })}
                  className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                />
                {t("启用新手导览")}
              </label>
              <span className="text-ink-400">{t("当前导览 v{n}", { n: onboarding.tourVersion ?? 1 })}</span>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event("radar-start-tour"))}
                className="rounded-lg border border-ink-200 bg-surface px-2.5 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100"
              >
                {t("查看导览")}
              </button>
              <button
                type="button"
                onClick={() => void saveOnboarding({ bumpTourVersion: true })}
                className="rounded-lg border border-ink-200 bg-surface px-2.5 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100"
              >
                {t("重置导览（所有人重看）")}
              </button>
            </div>
          </div>
        )}
      </Section>

      <Section icon={DownloadCloud} title={t("版本与更新")} desc={t("容器内无法重建镜像，会如实提示边界，不会假装能自更新。")}>
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-700">
          <span className="rounded bg-ink-100 px-2 py-0.5 font-mono">
            v{build?.version ?? "?"} {build?.commitShort ? "· " + build.commitShort : ""}
          </span>
          <span className="text-ink-500">{build ? (MODE_LABEL[build.runtimeMode] ?? build.runtimeMode) : ""}</span>
          <button
            type="button"
            onClick={() => void runCheck()}
            disabled={busy !== null}
            className="inline-flex items-center gap-1.5 rounded-lg border border-ink-200 bg-surface px-2.5 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100 disabled:opacity-60"
          >
            {busy === "check" ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />} {t("检查更新")}
          </button>
          {check?.canAutoUpdate && (
            <button
              type="button"
              onClick={() => void runUpdate()}
              disabled={busy !== null}
              className="inline-flex items-center gap-1.5 rounded-lg bg-solid px-2.5 py-1 text-[12px] font-medium text-on-solid hover:bg-solid-hover disabled:opacity-60"
            >
              {busy === "update" ? <Loader2 size={11} className="animate-spin" /> : <DownloadCloud size={11} />} {t("备份并一键更新")}
            </button>
          )}
        </div>

        {check && (
          <div className="space-y-2 rounded-lg border border-ink-200 bg-surface-hover p-3 text-[12px] leading-relaxed">
            <div className="text-ink-700">
              {check.available ? t("落后 {n} 个提交", { n: check.behind }) : t("已是最新")}
              {check.latest ? t(" · 最新 {short} {message}", { short: check.latest.short, message: check.latest.message }) : ""}
            </div>
            {check.notes.map((n) => (
              <div key={n} className="text-ink-500">
                · {n}
              </div>
            ))}
            {check.dirtyFiles.length > 0 && (
              <div className="font-mono text-[11px] text-alert">{check.dirtyFiles.slice(0, 6).join(" · ")}</div>
            )}
            {check.commits.slice(0, 8).map((c) => (
              <div key={c.short} className="flex gap-2 text-ink-600">
                <span className="font-mono text-ink-400">{c.short}</span>
                <span className="truncate">{c.message}</span>
              </div>
            ))}
            {check.runtimeMode === "docker-readonly" && hostCmd && (
              <div className="rounded border border-ink-200 bg-surface px-2 py-1.5 font-mono text-[11px] break-all text-ink-700">
                {hostCmd}
              </div>
            )}
          </div>
        )}

        {job && (
          <div className="space-y-1.5 rounded-lg border border-ink-200 bg-surface-hover p-3 text-[12px]">
            <div className="flex items-center gap-2">
              <span className="font-medium text-ink-800">{t("更新任务 {status}", { status: job.status })}</span>
              {job.restartScheduled && <span className="text-ink-500">{t("· 已安排重启")}</span>}
              {job.error && <span className="text-alert">· {job.error}</span>}
            </div>
            {job.steps.map((s) => (
              <div key={s.name} className="flex items-center gap-2 text-ink-600">
                <span className={s.status === "done" ? "text-deal" : s.status === "failed" ? "text-alert" : "text-ink-400"}>
                  {s.status === "done" ? "✔" : s.status === "failed" ? "✘" : "…"}
                </span>
                {s.name}
                {s.detail && <span className="truncate text-ink-500">· {s.detail}</span>}
              </div>
            ))}
            {job.log && (
              <pre className="max-h-[160px] overflow-auto rounded border border-ink-200 bg-surface p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink-600">
                {job.log}
              </pre>
            )}
          </div>
        )}
      </Section>

      <p className="px-1 text-[12px] leading-relaxed text-ink-500">
        <ShieldCheck size={11} className="mr-1 inline" />
        {t("站点设置仅管理员可修改，普通账号不会获得管理权限。")}
      </p>
    </div>
  );
}