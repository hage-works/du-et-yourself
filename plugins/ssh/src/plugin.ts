import { boolean, int, object, string } from "zod";
import { defineTool, type ToolPlugin } from "@du-et-yourself/core/ports";
import { quote, Remote, type RemoteOptions } from "./remote.ts";

export type SshOptions = RemoteOptions & {
  /** 作業環境について、モデルに伝えること。何が入っているか、どこへつながるかなど。 */
  guide?: string;
};

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 1_800;
/** 直せるファイルの大きさの上限。 */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const FILE_TIMEOUT_SECONDS = 30;
const DEFAULT_LINES = 400;

const GUIDE = `作業環境（shell、read_file、write_file、edit_file）:
- Linux の機械の中の、この会話だけの作業フォルダーで動く。中身は次の指示でも残っているが、機械が作り直されると消える。残したい変更は push する。
- shell は、呼ぶたびに新しい bash で始まる。cd と変数は次に残らないので、「cd リポジトリ && コマンド」のように続けて書く。
- 入力を待つコマンド（エディターやページャーなど）は使えない。裏で動かしたものは、コマンドが終わると止まる。
- ファイルの一部を直すときは edit_file を使う。直す前に read_file で今の中身を読む。`;

const path = string().min(1).describe("ファイルの場所。作業フォルダーからの相対パスか、絶対パス");

/** SSH でつなぐ作業環境。中には鍵を置かず、つなぐ先の機械をどう囲うかは、このプラグインの外で決める。 */
export function ssh({ guide, ...options }: SshOptions): ToolPlugin {
  const remote = new Remote(options);

  async function readWhole(file: string, threadId: string, signal: AbortSignal): Promise<{ text: string } | { problem: string }> {
    const { code, output, truncated } = await remote.exec({
      threadId, signal, timeoutSeconds: FILE_TIMEOUT_SECONDS, maxBytes: MAX_FILE_BYTES, script: `cat -- ${quote(file)}`,
    });
    if (code !== 0) return { problem: output };
    return truncated ? { problem: "ファイルが大きすぎるので、shell で直してください。" } : { text: output };
  }

  async function write(file: string, content: string, threadId: string, signal: AbortSignal): Promise<string | null> {
    const { code, output } = await remote.exec({
      threadId, signal, timeoutSeconds: FILE_TIMEOUT_SECONDS, stdin: content,
      script: `mkdir -p -- "$(dirname -- ${quote(file)})" && cat > ${quote(file)}`,
    });
    return code === 0 ? null : output;
  }

  return {
    name: "ssh",
    guide: guide === undefined ? GUIDE : `${GUIDE}\n${guide.trim()}`,
    tools: [
      defineTool({
        name: "shell",
        description: "作業環境で bash のコマンドを動かし、終了コードと出力を返す。",
        input: object({
          command: string().min(1).max(50_000).describe("動かすコマンド。複数行でもよい"),
          timeoutSeconds: int().min(1).max(MAX_TIMEOUT_SECONDS).optional().describe(`この秒数で止める。書かなければ ${DEFAULT_TIMEOUT_SECONDS}`),
        }),
        approval: "run",
        async run({ command, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS }, { threadId, signal }) {
          const { code, output, timedOut } = await remote.exec({ threadId, signal, timeoutSeconds, script: command });
          const head = timedOut ? `${timeoutSeconds} 秒で終わらなかったので止めました。` : `終了コード: ${code}`;
          return { ok: code === 0, text: `${head}\n${output}`.trimEnd() };
        },
      }),
      defineTool({
        name: "read_file",
        description: "作業環境のファイルを読む。",
        input: object({
          path,
          firstLine: int().min(1).optional().describe("読み始める行。書かなければ 1"),
          lines: int().min(1).max(2_000).optional().describe(`読む行数。書かなければ ${DEFAULT_LINES}`),
        }),
        approval: "run",
        async run({ path, firstLine = 1, lines = DEFAULT_LINES }, { threadId, signal }) {
          const file = quote(path);
          const last = firstLine + lines - 1;
          const { code, output } = await remote.exec({
            threadId, signal, timeoutSeconds: FILE_TIMEOUT_SECONDS,
            script: [
              `if [ -d ${file} ]; then ls -la -- ${file}; exit; fi`,
              `total=$(awk 'END { print NR }' ${file}) || exit 1`,
              `if [ "$(head -c 8000 ${file} | tr -dc '\\0' | wc -c)" -gt 0 ]; then echo '文字のファイルではありません。'; exit 1; fi`,
              `echo "（全 $total 行のうち ${firstLine}〜$(( total < ${last} ? total : ${last} )) 行目）"`,
              `sed -n '${firstLine},${last}p' ${file}`,
            ].join("\n"),
          });
          return { ok: code === 0, text: output };
        },
      }),
      defineTool({
        name: "write_file",
        description: "作業環境にファイルを作るか、中身をすべて置き換える。フォルダーがなければ作る。",
        input: object({ path, content: string().describe("ファイルの中身の全文") }),
        approval: "run",
        async run({ path, content }, { threadId, signal }) {
          const problem = await write(path, content, threadId, signal);
          return problem === null ? { ok: true, text: `${path} に ${content.length} 文字を書きました。` } : { ok: false, text: problem };
        },
      }),
      defineTool({
        name: "edit_file",
        description: "作業環境のファイルの一部を置き換える。oldText は、ファイルの中で 1 か所だけに合う文にする。",
        input: object({
          path,
          oldText: string().min(1).describe("置き換える前の文。空白と改行まで、ファイルの中身と同じに書く"),
          newText: string().describe("置き換えた後の文"),
          all: boolean().optional().describe("true なら、合うところをすべて置き換える"),
        }),
        approval: "run",
        async run({ path, oldText, newText, all = false }, { threadId, signal }) {
          const before = await readWhole(path, threadId, signal);
          if ("problem" in before) return { ok: false, text: before.problem };
          const count = before.text.split(oldText).length - 1;
          if (count === 0) return { ok: false, text: "oldText が、ファイルの中にありません。read_file で今の中身を確かめてください。" };
          if (count > 1 && !all) return { ok: false, text: `oldText が ${count} か所に合います。前後の行も入れて 1 か所に絞るか、all を true にしてください。` };
          const problem = await write(path, before.text.replaceAll(oldText, () => newText), threadId, signal);
          return problem === null ? { ok: true, text: `${path} の ${count} か所を置き換えました。` } : { ok: false, text: problem };
        },
      }),
    ],
  };
}
