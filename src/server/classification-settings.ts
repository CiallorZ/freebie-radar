import { get, run } from "./db.ts";

export function getClassificationSettings(): { guardEnabled: boolean } {
  try {
    const row = get<{ value: string }>("SELECT value FROM settings WHERE key = 'classification'");
    const value = JSON.parse(row?.value ?? "{}") as { guardEnabled?: unknown };
    return { guardEnabled: typeof value.guardEnabled === "boolean" ? value.guardEnabled : true };
  } catch { return { guardEnabled: true }; }
}

export function saveClassificationSettings(guardEnabled: boolean): { guardEnabled: boolean } {
  run("INSERT INTO settings(key,value,updated_at) VALUES('classification',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    JSON.stringify({ guardEnabled }), new Date().toISOString());
  return { guardEnabled };
}

/* ------------------------------------------------------------------ *
 * 分类审计快照：面板打开时只读这一行，绝不现场跑全量重算。
 * 全量重算是同步 CPU 密集循环（6000 行还要 SUBSTR(content, 12000)），
 * 以前直接写在 GET 里，会把单线程事件循环占满，同机所有请求一起排队。
 * ------------------------------------------------------------------ */

export type ClassificationAuditSample = {
  id: number;
  title: string;
  sourceId: string;
  fromKind: string | null;
  toKind: string | null;
  fromCategory: string | null;
  toCategory: string | null;
};

export type ClassificationAuditSnapshot = {
  generatedAt: string;
  scanned: number;
  updated: number;
  movedFromOther: number;
  rerouted: number;
  batches: number;
  durationMs: number;
  samples: ClassificationAuditSample[];
  error?: string;
};

/** 超过这个年龄的快照标记为 stale：数据还能看，但要在面板上明说「不是刚算的」。 */
export const AUDIT_STALE_MS = 24 * 3_600_000;

const AUDIT_KEY = "classification_audit";

export function saveClassificationAudit(snapshot: ClassificationAuditSnapshot): void {
  run(
    "INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    AUDIT_KEY,
    JSON.stringify(snapshot),
    new Date().toISOString(),
  );
}

/**
 * 读审计快照。`state`：missing（从没算过 / 存坏了）、stale（>24h）、ok。
 * 快照本身仍然返回——stale 不等于没用，面板会标出生成时间。
 */
export function readClassificationAudit(now = Date.now()): {
  snapshot: ClassificationAuditSnapshot | null;
  state: "ok" | "stale" | "missing";
  ageMs: number | null;
} {
  let parsed: Partial<ClassificationAuditSnapshot> | null = null;
  try {
    const row = get<{ value: string }>("SELECT value FROM settings WHERE key = ?", AUDIT_KEY);
    if (row) parsed = JSON.parse(row.value) as Partial<ClassificationAuditSnapshot>;
  } catch {
    return { snapshot: null, state: "missing", ageMs: null };
  }
  if (!parsed || typeof parsed.generatedAt !== "string") return { snapshot: null, state: "missing", ageMs: null };
  const generated = Date.parse(parsed.generatedAt);
  if (!Number.isFinite(generated)) return { snapshot: null, state: "missing", ageMs: null };
  const ageMs = Math.max(0, now - generated);
  const snapshot: ClassificationAuditSnapshot = {
    generatedAt: parsed.generatedAt,
    scanned: Number(parsed.scanned ?? 0),
    updated: Number(parsed.updated ?? 0),
    movedFromOther: Number(parsed.movedFromOther ?? 0),
    rerouted: Number(parsed.rerouted ?? 0),
    batches: Number(parsed.batches ?? 0),
    durationMs: Number(parsed.durationMs ?? 0),
    samples: Array.isArray(parsed.samples) ? parsed.samples : [],
    ...(parsed.error ? { error: parsed.error } : {}),
  };
  return { snapshot, state: ageMs > AUDIT_STALE_MS ? "stale" : "ok", ageMs };
}
