import { ConfigError } from "./settings.ts";

// タイムゾーンは、プロセスの環境変数 TZ だけで決まる。1 日の区切り、記録の日時、ログの時刻、Claude Code に伝わる今日の日付が、これに従う。

/** Node.js は、知らない TZ を黙って UTC として扱う。始める前に断る。 */
export function checkTimeZone(timeZone: string | undefined): void {
  if (!timeZone) return;
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new ConfigError(`環境変数 TZ の ${timeZone} は使えません。例: Asia/Tokyo`);
  }
}

/** 例: 2027-01-01 */
export function today(): string {
  return localTime(Date.now()).slice(0, 10);
}

/** 例: 2027-01-01T02:26:51.120+09:00。Date.parse で元のミリ秒に戻る。 */
export function localTime(ms: number): string {
  return Temporal.Instant.fromEpochMilliseconds(ms).toString({
    timeZone: Temporal.Now.timeZoneId(), fractionalSecondDigits: 3,
  });
}
