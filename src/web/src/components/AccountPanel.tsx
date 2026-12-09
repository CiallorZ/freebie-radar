import { useState } from "react";
import { KeyRound, Loader2, ShieldCheck } from "lucide-react";
import type { Bootstrap } from "../lib/session.ts";
import { t } from "../lib/i18n.ts";

/**
 * 「我的」页顶部的账号区块：登录方式 + 设置/修改密码。
 *
 * 放在这里而不是推送到面板里：密码属于账号域（推送面板只该管推送渠道），
 * 而且本地账号登录后唯一会来「我的」找一个账号入口。
 */
export function AccountPanel({ boot }: { boot: Bootstrap }) {
  const user = boot.user;
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  // 保存成功后本地翻一下，不用为了一个布尔值整页重载
  const hasPassword = Boolean(user?.hasPassword) || done;

  if (!user) return null;

  const provider = user.linuxdoId === null
    ? t("本地账号")
    : user.linuxdoId < 0
      ? "GitHub"
      : "LINUX DO";

  const submit = async () => {
    setError(null);
    if (newPassword !== confirm) {
      setError(t("两次输入的新密码不一致"));
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/auth/password/set", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ currentPassword: currentPassword || undefined, newPassword }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error ?? t("保存失败"));
        return;
      }
      setCurrentPassword("");
      setNewPassword("");
      setConfirm("");
      setDone(true);
    } catch {
      setError(t("网络异常，请重试"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2 text-[14px] font-semibold text-ink-950">
        <ShieldCheck size={15} className="text-accent" /> {t("账号与密码")}
        <span className="rounded bg-ink-100 px-1.5 py-0.5 font-mono text-[11px] font-normal text-ink-600">{provider}</span>
        <span className="font-mono text-[12px] font-normal text-ink-500">@{user.username}</span>
      </div>

      <p className="text-[12px] leading-relaxed text-ink-500">
        {hasPassword
          ? t("已设置密码：之后可以用「账号 / 密码」登录，不依赖第三方授权。修改需要先验证当前密码。")
          : t("还没有设置密码。设置后你会多一种登录方式；OAuth 账号第一次设置不需要旧密码。")}
      </p>

      {error && <p role="alert" className="rounded-md border border-alert-border bg-alert-subtle px-3 py-2 text-[12px] text-alert">{error}</p>}
      {done && !error && <p role="status" className="rounded-md border border-ink-200 bg-surface-hover px-3 py-2 text-[12px] text-deal">{t("密码已保存")}</p>}

      <form
        className="grid gap-2 sm:grid-cols-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {hasPassword && (
          <label className="block">
            <span className="text-[12px] text-ink-700">{t("当前密码")}</span>
            <input
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              autoComplete="current-password"
              maxLength={128}
              className="mt-1 w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 text-[13px] text-ink-950 outline-none focus:border-accent"
            />
          </label>
        )}
        <label className="block">
          <span className="text-[12px] text-ink-700">{t("新密码")}</span>
          <input
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            autoComplete="new-password"
            maxLength={128}
            placeholder={t("至少 8 位")}
            className="mt-1 w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 text-[13px] text-ink-950 outline-none focus:border-accent"
          />
        </label>
        <label className="block">
          <span className="text-[12px] text-ink-700">{t("确认新密码")}</span>
          <input
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            autoComplete="new-password"
            maxLength={128}
            className="mt-1 w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 text-[13px] text-ink-950 outline-none focus:border-accent"
          />
        </label>
        <div className="sm:col-span-3">
          <button
            type="submit"
            disabled={busy || newPassword.length < 8 || !confirm}
            className="inline-flex items-center gap-1.5 rounded-lg bg-solid px-3 py-1.5 text-[12px] font-medium text-on-solid hover:bg-solid-hover disabled:opacity-60"
          >
            {busy ? <Loader2 size={12} className="animate-spin" /> : <KeyRound size={12} />}
            {hasPassword ? t("修改密码") : t("设置密码")}
          </button>
        </div>
      </form>
    </section>
  );
}
