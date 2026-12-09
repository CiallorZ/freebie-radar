import { useState } from "react";
import { AlertTriangle, Github, KeyRound, Loader2, Lock, LogIn, ShieldCheck, Ticket } from "lucide-react";
import type { Bootstrap } from "../lib/session.ts";
import { t } from "../lib/i18n.ts";
import { HASH_MESSAGES } from "./AuthModal.tsx";

/**
 * 登录墙首屏（LOGIN_REQUIRED=1 且未登录）。
 *
 * 只在登录墙生效时挂载：访客进站看不到列表、频道、统计，只有这一张卡。
 * 刻意不复用 AuthModal：那是「浏览中顺手登录」的浮层，这里是「进站唯一的门」，
 * 两者信息密度与失败提示都不一样（这里要能完整走完邀请码注册）。
 */
export function LoginWall({
  boot,
  initialHash,
  onAdmin,
}: {
  boot: Bootstrap;
  initialHash?: string | null;
  /** 站长入口：登录墙不能把没建成员账号的站长锁在管理区外 */
  onAdmin?: () => void;
}) {
  const inviteRequired = initialHash === "invite-required";
  const [invite, setInvite] = useState("");
  // 纯本地账号部署没有 OAuth，默认就落在密码表单上
  const [mode, setMode] = useState<"oauth" | "password">(boot.oauthConfigured || boot.githubConfigured ? "oauth" : "password");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(initialHash ? (HASH_MESSAGES[initialHash] ?? null) : null);

  const startLogin = (provider: "linuxdo" | "github" = "linuxdo") => {
    const code = invite.trim();
    window.location.href = `/api/auth/${provider}/login` + (code ? "?invite=" + encodeURIComponent(code) : "");
  };

  const submitInvite = async () => {
    if (!invite.trim()) return;
    setBusy("invite");
    setError(null);
    try {
      const res = await fetch("/api/auth/redeem-invite", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: invite.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; expired?: boolean };
      if (!res.ok) {
        setError(data.error ?? t("邀请码校验失败"));
        return;
      }
      // 会话已经种好，整页重载让首屏按登录态重新渲染
      window.location.href = "/";
    } catch {
      setError(t("网络异常，请重试"));
    } finally {
      setBusy(null);
    }
  };

  const submitPassword = async () => {
    if (!username.trim() || !password) return;
    setBusy("password");
    setError(null);
    try {
      const res = await fetch("/api/auth/password/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: username.trim(), password }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error ?? t("登录失败，请重试"));
        return;
      }
      window.location.href = "/";
    } catch {
      setError(t("网络异常，请重试"));
    } finally {
      setBusy(null);
    }
  };

  const devLogin = async (preset: "alice" | "bob") => {
    setBusy(preset);
    setError(null);
    try {
      const res = await fetch("/api/auth/dev-login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ preset }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; needInvite?: boolean; message?: string };
      if (!res.ok) {
        setError(data.error ?? t("本地测试登录失败"));
        return;
      }
      if (data.needInvite) {
        setError(data.error ?? data.message ?? t("站点开启了邀请码注册，请填写邀请码完成注册"));
        return;
      }
      window.location.href = "/";
    } catch {
      setError(t("网络异常，请重试"));
    } finally {
      setBusy(null);
    }
  };

  const showInviteInput = inviteRequired || boot.registrationMode === "invite";

  return (
    <div className="flex min-h-screen items-center justify-center bg-canvas px-4 py-10">
      <div className="panel w-full max-w-[420px] overflow-hidden">
        <div className="flex items-center gap-2 border-b border-ink-100 px-5 py-3.5">
          <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-accent-solid" aria-hidden="true" />
          <h1 className="text-[15px] font-semibold tracking-tight text-ink-950">{t("资源雷达")}</h1>
          <span className="ml-auto inline-flex items-center gap-1 rounded bg-ink-100 px-1.5 py-0.5 text-[11px] text-ink-600">
            <Lock size={10} /> {t("需要登录")}
          </span>
        </div>

        <div className="space-y-3 px-5 py-5">
          <p className="text-[13px] leading-relaxed text-ink-700">
            {t("本站不开放匿名浏览：登录后才能查看福利列表、频道、统计与 RSS 订阅。")}
          </p>

          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-md border border-alert-border bg-alert-subtle px-3 py-2 text-[12px] text-alert">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {boot.loginEnabled && (boot.oauthConfigured || boot.githubConfigured) && (
            <div role="tablist" aria-label={t("登录方式")} className="flex gap-1 rounded-lg border border-ink-200 bg-surface-hover p-0.5">
              {(["oauth", "password"] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={mode === key}
                  onClick={() => {
                    setMode(key);
                    setError(null);
                  }}
                  className={
                    "flex-1 rounded-md px-2 py-1.5 text-[12px] font-medium transition-colors " +
                    (mode === key ? "bg-surface text-ink-950 shadow-sm" : "text-ink-600 hover:text-ink-900")
                  }
                >
                  {key === "oauth" ? t("OAuth 登录") : t("账号密码")}
                </button>
              ))}
            </div>
          )}
          {!boot.loginEnabled ? (
            <p className="rounded-md border border-ink-200 bg-surface-hover px-3 py-2 text-[12px] text-ink-600">
              {t("站点当前已关闭登录入口，请联系站长。")}
            </p>
          ) : (
            <>
              {showInviteInput && mode === "oauth" && (
                <label className="block">
                  <span className="text-[12px] font-medium text-ink-700">{t("邀请码")}</span>
                  <input
                    value={invite}
                    onChange={(e) => setInvite(e.target.value.toUpperCase())}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        if (inviteRequired) void submitInvite();
                        else startLogin();
                      }
                    }}
                    placeholder={inviteRequired ? "FR-XXXX-XXXX" : t("新用户必填，老用户留空")}
                    maxLength={32}
                    autoFocus={inviteRequired}
                    className="mt-1 w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-2 font-mono text-[13px] tracking-wider text-ink-950 outline-none focus:border-accent"
                  />
                </label>
              )}

              {inviteRequired ? (
                <button
                  type="button"
                  onClick={() => void submitInvite()}
                  disabled={busy === "invite" || !invite.trim()}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-solid px-3 py-2 text-[13px] font-medium text-on-solid hover:bg-solid-hover disabled:opacity-60"
                >
                  {busy === "invite" ? <Loader2 size={14} className="animate-spin" /> : <Ticket size={14} />}
                  {t("验证并完成注册")}
                </button>
              ) : mode === "password" ? (
                <form
                  className="space-y-2.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitPassword();
                  }}
                >
                  <label className="block">
                    <span className="text-[12px] font-medium text-ink-700">{t("用户名")}</span>
                    <input
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      autoComplete="username"
                      maxLength={32}
                      className="mt-1 w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-2 text-[13px] text-ink-950 outline-none focus:border-accent"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[12px] font-medium text-ink-700">{t("密码")}</span>
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      autoComplete="current-password"
                      maxLength={128}
                      className="mt-1 w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-2 text-[13px] text-ink-950 outline-none focus:border-accent"
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={busy !== null || !username.trim() || !password}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-solid px-3 py-2 text-[13px] font-medium text-on-solid hover:bg-solid-hover disabled:opacity-60"
                  >
                    {busy === "password" ? <Loader2 size={14} className="animate-spin" /> : <KeyRound size={14} />}
                    {t("登录")}
                  </button>
                </form>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => startLogin("linuxdo")}
                    disabled={!boot.oauthConfigured}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-solid px-3 py-2 text-[13px] font-medium text-on-solid hover:bg-solid-hover disabled:opacity-60"
                  >
                    <LogIn size={14} />
                    {t("跳转 LINUX DO 授权")}
                  </button>
                  {boot.githubConfigured && (
                    <button
                      type="button"
                      onClick={() => startLogin("github")}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-ink-200 bg-surface px-3 py-2 text-[13px] font-medium text-ink-800 hover:bg-ink-100"
                    >
                      <Github size={14} /> {t("跳转 GitHub 授权")}
                    </button>
                  )}
                  {!boot.oauthConfigured && !boot.githubConfigured && (
                    <p className="text-[12px] text-ink-500">{t("服务端还没有配置登录凭据，请联系站长。")}</p>
                  )}
                </>
              )}

              {boot.devMockEnabled && (
                <div className="rounded-lg border border-ink-200 bg-surface-hover p-3">
                  <div className="mb-2 text-[12px] font-medium text-ink-700">{t("本地测试账号（仅非生产环境可见）")}</div>
                  <div className="flex gap-2">
                    {(["alice", "bob"] as const).map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => void devLogin(preset)}
                        disabled={busy !== null}
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-ink-200 bg-surface px-3 py-1.5 text-[12px] font-medium text-ink-700 hover:bg-ink-100 disabled:opacity-60"
                      >
                        {busy === preset ? <Loader2 size={12} className="animate-spin" /> : null}
                        {t("账号")} {preset === "alice" ? "A" : "B"}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          <p className="text-[11px] leading-relaxed text-ink-500">
            {t("站点不开放自助注册：新账号需要邀请码或由站长创建。")}
          </p>

          {/* 站长入口：管理区认的是 ADMIN_TOKEN，不是成员身份；没有这个入口，
              没建成员账号的站长开了登录墙就再也进不去管理区。 */}
          {onAdmin && (
            <div className="flex items-center justify-between gap-2 border-t border-ink-100 pt-2.5">
              <span className="text-[11px] text-ink-500">{t("站长？")}</span>
              <button
                type="button"
                onClick={onAdmin}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-accent hover:underline"
              >
                <ShieldCheck size={11} /> {t("管理员登录")}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
