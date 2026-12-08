import { get, run } from "./db.ts";
import { DEFAULT_CHANNELS, cloneChannels, validateChannels, type ChannelConfig } from "../shared/channels.ts";

/**
 * 频道配置的读写：存 settings 表单行（key = 'channels'），没有记录就用出厂频道。
 *
 * 不建表、不加 MIGRATIONS —— 「无记录 == 出厂默认」天然满足「没配置时行为与现在一致」。
 * 也不加进程内缓存：一次 settings 查询与 getPushSettings() 同量级，而写 settings 会 bump
 * total_changes()，`/api/taxonomy` 的公共缓存（dbRevision 驱动）自己就会失效。
 *
 * 版本号（rev）存在同一行的 JSON 里，每次成功写入 +1（保存与恢复出厂都推进，绝不归零）：
 * 两个页面各改一行再各自保存时，后提交的那份带的是旧 rev，直接 409，
 * 不会把别人刚存下的配置整份覆盖掉。
 */
const SETTINGS_KEY = "channels";

/**
 * 读出来的运行时配置。
 * `error` 是「存储里的配置本身坏了」的具体原因（坏 JSON / 校验失败）——此时 channels 是出厂回退，
 * 只有管理端接口会把它透出去：普通用户与游客看到的是出厂频道，没必要看到内部校验细节。
 */
export type ChannelsSnapshot = { channels: ChannelConfig[]; version: number; error?: string };

export type SaveChannelsResult =
  | { ok: true; channels: ChannelConfig[]; version: number }
  | { ok: false; error: string; /** 版本落后：调用方应回 409 并提示重新加载 */ conflict?: true; version?: number };

let warnedBroken = false;

function warnOnce(reason: string): void {
  if (warnedBroken) return;
  warnedBroken = true;
  console.warn(`[channels] ${reason}，已回退出厂频道`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 读存储里的版本号：无 rev 字段的旧记录算第 1 版（上一版格式只有 channels）。 */
function storedVersion(value: unknown): number {
  const rev = isRecord(value) ? value.rev : undefined;
  return typeof rev === "number" && Number.isInteger(rev) && rev > 0 ? rev : 1;
}

/**
 * 读运行时频道与版本；无记录 = 出厂频道 + 版本 0。
 * 坏 JSON / 校验不过仍然回退出厂频道（站点不 500），但版本照旧取存储值：
 * 拿旧版本号来写的客户端会 409，而不是把坏配置悄悄冲掉。
 */
export function getChannelsSnapshot(): ChannelsSnapshot {
  let row: { value: string } | undefined;
  try {
    row = get<{ value: string }>("SELECT value FROM settings WHERE key = ?", SETTINGS_KEY);
  } catch {
    return { channels: cloneChannels(DEFAULT_CHANNELS), version: 0 };
  }
  if (!row) return { channels: cloneChannels(DEFAULT_CHANNELS), version: 0 };

  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value) as unknown;
  } catch {
    warnOnce("频道配置不是合法 JSON");
    return { channels: cloneChannels(DEFAULT_CHANNELS), version: 1, error: "频道配置不是合法 JSON（已回退出厂频道）" };
  }

  const version = storedVersion(parsed);
  const result = validateChannels(isRecord(parsed) ? parsed.channels : parsed);
  if (result.ok) return { channels: result.channels, version };
  warnOnce(`频道配置校验失败（${result.error}）`);
  return { channels: cloneChannels(DEFAULT_CHANNELS), version, error: `频道配置校验失败：${result.error}（已回退出厂频道）` };
}

export function getChannels(): ChannelConfig[] {
  return getChannelsSnapshot().channels;
}

/** 请求里带的版本号；缺省或非法返回 null（不能拿「没带版本」当「无条件写入」）。 */
function requestVersion(input: unknown): number | null {
  const raw = isRecord(input) ? input.version : undefined;
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function staleVersionError(current: number): SaveChannelsResult {
  return {
    ok: false,
    conflict: true,
    version: current,
    error: `频道配置已被其他页面修改（当前版本 ${current}），请重新加载后再保存`,
  };
}

/** 整份保存：先比版本，再校验；失败一个字段就整份拒绝，绝不部分写入。 */
export function saveChannels(input: unknown): SaveChannelsResult {
  const body = isRecord(input) ? input : { channels: input };
  const expected = requestVersion(body);
  if (expected === null) return { ok: false, error: "缺少版本号 version：请先读取 /api/taxonomy 再保存" };

  const current = getChannelsSnapshot();
  if (expected !== current.version) return staleVersionError(current.version);

  const result = validateChannels(body.channels);
  if (!result.ok) return result;

  const version = current.version + 1;
  run(
    "INSERT INTO settings(key,value,updated_at) VALUES('channels',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    JSON.stringify({ channels: result.channels, rev: version }),
    new Date().toISOString(),
  );
  warnedBroken = false;
  return { ok: true, channels: result.channels, version };
}

/**
 * 恢复出厂：写入出厂频道并把版本 +1（不删记录）。
 * 删记录会让版本归零，重置后再保存就变成 1，另一个还停在旧版本的页面又能覆盖新配置——
 * 版本必须单调递增。无记录仍然等于出厂默认，只是「恢复出厂」会留下一行内容等于出厂的结果。
 */
export function resetChannels(input: unknown): SaveChannelsResult {
  const expected = requestVersion(input);
  if (expected === null) return { ok: false, error: "缺少版本号 version：请先读取 /api/taxonomy 再恢复出厂" };

  const current = getChannelsSnapshot();
  if (expected !== current.version) return staleVersionError(current.version);

  const version = current.version + 1;
  const channels = cloneChannels(DEFAULT_CHANNELS);
  run(
    "INSERT INTO settings(key,value,updated_at) VALUES('channels',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    JSON.stringify({ channels, rev: version }),
    new Date().toISOString(),
  );
  warnedBroken = false;
  return { ok: true, channels, version };
}
