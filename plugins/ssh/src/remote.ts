import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type RemoteOptions = {
  host: string;
  port: number;
  user: string;
  /** サーバーの公開鍵。「ssh-ed25519 AAAA...」の形。これと違う相手にはつながない。 */
  hostKey: string;
  /** ログインに使う秘密鍵の中身。 */
  privateKey: string;
  /** 会話ごとの作業フォルダーを置く場所。 */
  workspace: string;
  /** コマンドに渡す環境変数。 */
  environment: Record<string, string>;
};

export type RemoteCommand = {
  threadId: string;
  /** 作業フォルダーで動かす bash の文。 */
  script: string;
  stdin?: string;
  timeoutSeconds: number;
  signal: AbortSignal;
  /** 受け取る出力の上限（バイト）。超えたら、初めと終わりを残す。 */
  maxBytes?: number;
};

export type RemoteResult = { code: number; timedOut: boolean; output: string; truncated: boolean };

/** 作業環境につながらない。コマンドの失敗とは区別する。 */
export class UnreachableError extends Error {}

const MAX_BYTES = 128 * 1024;
/** timeout コマンドが、時間切れで止めたときに返す番号。 */
const TIMED_OUT = 124;
/** ssh が、つなげなかったときに返す番号。 */
const SSH_FAILED = 255;

/** OpenSSH の ssh で、作業環境のコマンドを動かす。つないだ接続は、次のコマンドでも使い回す。 */
export class Remote {
  private readonly options: RemoteOptions;
  private arguments: Promise<string[]> | undefined;

  constructor(options: RemoteOptions) {
    this.options = options;
  }

  async exec({ threadId, script, stdin = "", timeoutSeconds, signal, maxBytes = MAX_BYTES }: RemoteCommand): Promise<RemoteResult> {
    signal.throwIfAborted();
    const { workspace, environment } = this.options;
    const id = randomUUID();
    const wrapper = [
      "export LANG=C.UTF-8",
      ...Object.entries(environment).map(([name, value]) => `export ${name}=${quote(value)}`),
      `mkdir -p ${quote(`${workspace}/${threadId}`)} && cd ${quote(`${workspace}/${threadId}`)} || exit 1`,
      // timeout は、自分と子を 1 つのまとまりにする。止めるときと終わったときに、裏で動かしたものも残さない。
      `timeout --kill-after=5 ${timeoutSeconds} bash -c ${quote(script)} <&0 2>&1 &`,
      `pid=$!; echo $pid > /tmp/dey-${id}; wait $pid; code=$?`,
      `kill -- -$pid 2>/dev/null; rm -f /tmp/dey-${id}; exit $code`,
    ].join("\n");
    const stopRemote = () => {
      void this.ssh(`test -f /tmp/dey-${id} && kill -- -$(cat /tmp/dey-${id})`, "", AbortSignal.timeout(15_000), 1024).catch(() => {});
    };
    signal.addEventListener("abort", stopRemote, { once: true });
    try {
      const { code, output, truncated, problem } = await this.ssh(
        wrapper, stdin, AbortSignal.any([signal, AbortSignal.timeout((timeoutSeconds + 30) * 1000)]), maxBytes,
      );
      if (code === SSH_FAILED && problem !== "") throw new UnreachableError(`作業環境につながりません: ${problem}`);
      return { code, output, truncated, timedOut: code === TIMED_OUT };
    } finally {
      signal.removeEventListener("abort", stopRemote);
    }
  }

  /** コマンドの中の記号を、途中のシェルに読ませないために、base64 で渡す。 */
  private async ssh(script: string, stdin: string, signal: AbortSignal, maxBytes: number) {
    this.arguments ??= this.prepare();
    const encoded = Buffer.from(script).toString("base64");
    const child = spawn("ssh", [...(await this.arguments), `bash -c "$(echo ${encoded} | base64 -d)"`], {
      stdio: ["pipe", "pipe", "pipe"], signal, env: { PATH: process.env.PATH },
    });
    const output = new Clipped(maxBytes);
    const problem = new Clipped(4096);
    child.stdout.on("data", (bytes: Buffer) => output.push(bytes));
    child.stderr.on("data", (bytes: Buffer) => problem.push(bytes));
    // 読み終える前に終わるコマンドもある。
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? SSH_FAILED));
    });
    return { code, output: output.toString(), truncated: output.truncated, problem: problem.toString().trim() };
  }

  private async prepare(): Promise<string[]> {
    const { host, port, user, hostKey, privateKey } = this.options;
    const folder = await mkdtemp(join(tmpdir(), "dey-ssh-"));
    const key = join(folder, "key");
    const hosts = join(folder, "known_hosts");
    await writeFile(key, `${privateKey.trim()}\n`, { mode: 0o600 });
    await writeFile(hosts, `${port === 22 ? host : `[${host}]:${port}`} ${hostKey}\n`);
    const settings = [
      "BatchMode=yes", "IdentitiesOnly=yes", "StrictHostKeyChecking=yes", `UserKnownHostsFile=${hosts}`, "GlobalKnownHostsFile=/dev/null",
      "ConnectTimeout=10", "ServerAliveInterval=15", "ServerAliveCountMax=4", "LogLevel=ERROR",
      "ControlMaster=auto", `ControlPath=${join(folder, "%C")}`, "ControlPersist=60",
    ];
    return ["-F", "/dev/null", "-i", key, "-p", String(port), ...settings.flatMap((setting) => ["-o", setting]), `${user}@${host}`, "--"];
  }
}

/** 長い出力は、初めと終わりを残す。 */
class Clipped {
  truncated = false;
  private readonly head: Buffer[] = [];
  private tail: Buffer[] = [];
  private headBytes = 0;
  private tailBytes = 0;
  private dropped = 0;
  private readonly half: number;

  constructor(maxBytes: number) {
    this.half = Math.floor(maxBytes / 2);
  }

  push(bytes: Buffer): void {
    const room = this.half - this.headBytes;
    if (room > 0) {
      this.head.push(bytes.subarray(0, room));
      this.headBytes += Math.min(room, bytes.length);
    }
    const rest = bytes.subarray(Math.max(0, room));
    if (rest.length === 0) return;
    this.tail.push(rest);
    this.tailBytes += rest.length;
    while (this.tailBytes > this.half) {
      const [first] = this.tail as [Buffer];
      const excess = Math.min(first.length, this.tailBytes - this.half);
      if (excess === first.length) this.tail.shift();
      else this.tail[0] = first.subarray(excess);
      this.truncated = true;
      this.tailBytes -= excess;
      this.dropped += excess;
    }
  }

  toString(): string {
    if (!this.truncated) return Buffer.concat([...this.head, ...this.tail]).toString();
    return `${Buffer.concat(this.head)}\n…（${this.dropped} バイトを省略）…\n${Buffer.concat(this.tail)}`;
  }
}

/** bash に、1 つの文字列として読ませる。 */
export function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
