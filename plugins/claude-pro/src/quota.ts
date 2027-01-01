import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type { Credits, Quota, QuotaWindow } from "@du-et-yourself/core/views";

/**
 * 枠の残りは、モデルの返事に付いてくる。Claude Code がそれを rate_limit_event で知らせる。
 * 残りだけを聞く方法は使えない。setup-token のトークンには、そのための権限（user:profile）がない。
 *
 * unifiedWindows は実際には届くが、SDK の型にはまだない。形が変わっても動くように、確かめながら読む。
 */
type Info = SDKRateLimitInfo & { unifiedWindows?: unknown };

const LABELS: Record<string, string> = {
  five_hour: "5 時間",
  seven_day: "週",
  seven_day_opus: "週（Opus）",
  seven_day_sonnet: "週（Sonnet）",
};

/** 型に単位の説明がないので、秒でもミリ秒でも読めるようにする。 */
export function toMillis(at: number): number {
  return at < 1e12 ? at * 1000 : at;
}

export function quotaFrom(info: SDKRateLimitInfo, now: number): Quota | null {
  const windows = windowsOf(info);
  const credits = creditsOf(info);
  return windows.length === 0 && credits === null ? null : { windows, credits, asOf: now };
}

function windowsOf(info: Info): QuotaWindow[] {
  const all = typeof info.unifiedWindows === "object" && info.unifiedWindows !== null ? Object.entries(info.unifiedWindows) : [];
  const windows = all.flatMap(([type, value]) => {
    const { utilization, resetsAt } = (value ?? {}) as Record<string, unknown>;
    return typeof utilization === "number" ? [windowOf(type, utilization, resetsAt)] : [];
  });
  if (windows.length > 0) return windows;
  // 全部の枠が届かないときは、知らせの対象になった枠だけでも出す。
  const { rateLimitType: type, status, utilization, resetsAt } = info;
  if (type === undefined || !(type in LABELS)) return [];
  return [windowOf(type, status === "rejected" ? 1 : utilization, resetsAt)];
}

/** utilization は 0〜1。 */
function windowOf(type: string, utilization: number | undefined, resetsAt: unknown): QuotaWindow {
  return {
    label: LABELS[type] ?? type,
    usedPercent: utilization === undefined ? null : Math.min(100, Math.max(0, Math.round(utilization * 100))),
    resetsAt: typeof resetsAt === "number" ? toMillis(resetsAt) : null,
  };
}

/** 届くのは使えるかどうかだけで、残高は届かない。 */
function creditsOf({ overageStatus, overageDisabledReason }: Info): Credits | null {
  if (overageStatus === undefined) return null;
  if (overageStatus !== "rejected") return { remaining: null, note: "使えます（残高は不明）" };
  if (overageDisabledReason === "out_of_credits") return { remaining: null, note: "残っていません" };
  if (overageDisabledReason === "overage_not_provisioned" || overageDisabledReason === "org_level_disabled") {
    return { remaining: null, note: "使わない設定です" };
  }
  return { remaining: null, note: "いまは使えません" };
}
