import { AsyncLocalStorage } from "node:async_hooks";
import {
  ansiColorFormatter, configureSync, getJsonLinesFormatter, parseLogLevel, type LogRecord, type TextFormatter,
} from "@logtape/logtape";
import { localTime } from "@du-et-yourself/core/time";

const secrets = new Set<string>();

/** この値がログに混ざったら、伏せて出す。 */
export function hideInLogs(value: string | undefined): void {
  if (!value) return;
  secrets.add(value);
  // JSON の中では、引用符や改行が別の書き方になる。
  secrets.add(JSON.stringify(value).slice(1, -1));
}

/** ログの出し方を決めるのは、ここだけ。中心とプラグインは getLogger() で書くだけで、出し先を知らない。 */
export function configureLogging(level: string, write: (line: string) => void = (line) => void process.stdout.write(line)): void {
  // 人が端末で見るときは読みやすい形、Pod では 1 行に 1 つの JSON。
  const format: TextFormatter = process.stdout.isTTY ? ansiColorFormatter : jsonLine;
  configureSync({
    reset: true,
    contextLocalStorage: new AsyncLocalStorage<Record<string, unknown>>(),
    sinks: { stdout: (record: LogRecord) => write(hide(format(record))) },
    loggers: [
      { category: "du-et-yourself", lowestLevel: parseLogLevel(level), sinks: ["stdout"] },
      { category: ["logtape", "meta"], lowestLevel: "warning", sinks: ["stdout"] },
    ],
  });
}

const toJson = getJsonLinesFormatter({ properties: "flatten" });

/** LogTape は時刻を必ず UTC で書くので、コンテナのタイムゾーンに直す。 */
function jsonLine(record: LogRecord): string {
  return toJson(record).replace(/^\{"@timestamp":"[^"]*"/, `{"@timestamp":"${localTime(record.timestamp)}"`);
}

function hide(line: string): string {
  for (const secret of secrets) line = line.replaceAll(secret, "[伏せた値]");
  // 環境変数の値（JSON）の一部として入っている秘密鍵。
  line = line.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gs, "[伏せた値]");
  // 環境変数の値から作られる、期限の短いトークン（Google の access token）と、Claude のトークン。
  return line.replace(/\b(?:ya29\.|sk-ant-)[\w.-]+/g, "[伏せた値]");
}
