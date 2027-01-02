import { basename } from "node:path";
import { boolean, int, object, string } from "zod";
import { defineTool, type PluginTool, type ToolContext } from "@du-et-yourself/core/ports";
import { quote, type Remote } from "./remote.ts";

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 1_800;
/** 直せるファイルの大きさの上限。 */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const FILE_TIMEOUT_SECONDS = 30;
const DEFAULT_LINES = 400;
/** 会話に付いたファイルを置くフォルダー。 */
const ATTACHMENTS = "attachments";
/** read_file が、文字ではないと伝える終了コード。 */
const NOT_TEXT = 90;
/** モデルに見せるか、答えに付けるために読み出す大きさの上限。見せられる大きさと付けられる大きさは、受け取った側が決める。 */
const MAX_FETCHED_BYTES = 32 * 1024 * 1024;
const TRANSFER_TIMEOUT_SECONDS = 120;

/** 作業環境の道具に共通の使い方。中身がいつまで残るかは、場所の用意の仕方で違うので、呼ぶ側が足す。 */
const GUIDE = `作業環境（shell、read_file、write_file、edit_file、share_file）:
- Linux の機械の中の、この会話だけの作業フォルダーで動く。
- shell は、呼ぶたびに新しい bash で始まる。cd と変数は次に残らないので、「cd リポジトリ && コマンド」のように続けて書く。
- 入力を待つコマンド（エディターやページャーなど）は使えない。裏で動かしたものは、コマンドが終わると止まる。
- 作ったファイルは、share_file で答えに付けるまで、利用者には届かない。利用者が見るか、保存して使うもの（画像、表、文書など）は、できたら付ける。
- 画像と PDF は、read_file で見る。作った画像や画面の写しは、見て確かめてから付ける。
- ファイルの一部を直すときは edit_file を使う。直す前に read_file で今の中身を読む。`;

const path = string().min(1).describe("ファイルの場所。作業フォルダーからの相対パスか、絶対パス");

/** SSH でつなぐ作業環境の道具。中には鍵を置かず、つなぐ先の機械をどう囲うかは、ここの外で決める。guide は、作業環境について、モデルに伝えること。 */
export function desk(remote: Remote, guide: string): { tools: PluginTool[]; guide: string } {

  /** 会話に付いたファイルのうち、まだ置いていないものを置く。機械が替わることがあるので、毎回確かめる。中身を変えていたら、上書きしない。 */
  async function place({ threadId, signal, files }: ToolContext): Promise<void> {
    const attached = await files();
    if (attached.length === 0) return;
    const listed = await remote.exec({
      threadId, signal, timeoutSeconds: FILE_TIMEOUT_SECONDS, script: `mkdir -p ${ATTACHMENTS} && ls -A1 --quoting-style=literal ${ATTACHMENTS}`,
    });
    const placed = new Set(listed.output.split("\n"));
    for (const { name, read } of attached) {
      const bytes = placed.has(name) ? null : await read();
      if (!bytes) continue;
      // 途中で切れたものを、全部あるように見せない。
      const { code, output } = await remote.exec({
        threadId, signal, timeoutSeconds: TRANSFER_TIMEOUT_SECONDS, stdin: bytes,
        script: `part=$(mktemp) && cat > "$part" && [ "$(stat -c %s "$part")" -eq ${bytes.length} ] && chmod 644 "$part" && mv -- "$part" ${quote(`${ATTACHMENTS}/${name}`)}`,
      });
      if (code !== 0) throw new Error(`会話に付いた ${name} を、作業環境に置けませんでした: ${output}`);
    }
  }

  /** どの道具も、会話に付いたファイルを置いてから動かす。 */
  const placing = (tool: PluginTool): PluginTool => ({
    ...tool,
    async run(input, context) {
      await place(context);
      return tool.run(input, context);
    },
  });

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

  /** 1 つのファイルの中身を、そのまま受け取る。 */
  async function fetchFile(path: string, threadId: string, signal: AbortSignal): Promise<{ bytes: Buffer } | { problem: string }> {
    const file = quote(path);
    const { code, output } = await remote.exec({
      threadId, signal, timeoutSeconds: TRANSFER_TIMEOUT_SECONDS, maxBytes: Math.ceil(MAX_FETCHED_BYTES / 3) * 4 + 1024,
      script: [
        `[ -f ${file} ] || { echo 'ファイルがありません。フォルダーなら、1 つのファイルにまとめてください。'; exit 1; }`,
        `[ "$(stat -Lc %s -- ${file})" -le ${MAX_FETCHED_BYTES} ] || { echo '大きすぎて扱えません。'; exit 1; }`,
        `base64 -w0 -- ${file}`,
      ].join("\n"),
    });
    return code === 0 ? { bytes: Buffer.from(output, "base64") } : { problem: output };
  }

  return {
    guide: `${GUIDE}\n${guide.trim()}`,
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
        description: "作業環境のファイルを読む。文字のファイルは行で、画像と PDF は、見られるモデルならそのまま見る。",
        input: object({
          path,
          firstLine: int().min(1).optional().describe("読み始める行。書かなければ 1"),
          lines: int().min(1).max(2_000).optional().describe(`読む行数。書かなければ ${DEFAULT_LINES}`),
        }),
        approval: "run",
        async run({ path, firstLine = 1, lines = DEFAULT_LINES }, { threadId, signal, look }) {
          const file = quote(path);
          const last = firstLine + lines - 1;
          const { code, output } = await remote.exec({
            threadId, signal, timeoutSeconds: FILE_TIMEOUT_SECONDS,
            script: [
              `if [ -d ${file} ]; then ls -la -- ${file}; exit; fi`,
              `total=$(awk 'END { print NR }' ${file}) || exit 1`,
              `if [ "$(head -c 8000 ${file} | tr -dc '\\0' | wc -c)" -gt 0 ] || [ "$(head -c 5 ${file} | tr -d '\\0')" = '%PDF-' ]; then exit ${NOT_TEXT}; fi`,
              `echo "（全 $total 行のうち ${firstLine}〜$(( total < ${last} ? total : ${last} )) 行目）"`,
              `sed -n '${firstLine},${last}p' ${file}`,
            ].join("\n"),
          });
          if (code !== NOT_TEXT) return { ok: code === 0, text: output };
          const fetched = await fetchFile(path, threadId, signal);
          if ("problem" in fetched) return { ok: false, text: fetched.problem };
          const shown = look(basename(path), fetched.bytes);
          return typeof shown === "string" ? { ok: false, text: shown } : { ok: true, text: `${path} を、この後に見せます。`, files: [shown] };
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
      defineTool({
        name: "share_file",
        description: "作業環境のファイルを、この答えに付ける。利用者は、画面で見るか、保存できる。",
        input: object({ path, name: string().min(1).max(200).optional().describe("利用者に見せる名前。拡張子まで書く。書かなければ、ファイルの名前") }),
        approval: "run",
        async run({ path, name = basename(path) }, { threadId, signal, share }) {
          const fetched = await fetchFile(path, threadId, signal);
          const problem = "problem" in fetched ? fetched.problem : await share(name, fetched.bytes);
          return problem === null ? { ok: true, text: `${name} を答えに付けました。` } : { ok: false, text: problem };
        },
      }),
    ].map(placing),
  };
}
