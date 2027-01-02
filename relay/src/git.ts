import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { createGunzip } from "node:zlib";
import { checkPass, shortName } from "@du-et-yourself/core/pass";

export type GitOptions = {
  /** リポジトリのある場所。例: https://github.com */
  upstream: string;
  token: string;
  /** 読んでよいリポジトリ。「持ち主/名前」の形。 */
  read: string[];
  /** push してよいリポジトリ。 */
  write: string[];
  /** push してよいブランチの名前の初め。例: duet/ */
  branchPrefix: string;
  /** 合言葉のもと。あれば、合言葉で会話を見分け、その会話の名前が付いたブランチへの push だけを通す。 */
  passSecret?: string;
};

/** push の初めに並ぶ命令の長さの上限。 */
const MAX_COMMANDS_BYTES = 256 * 1024;
const ZERO = /^0+$/;
/** 作業環境の git が付ける見出し。「会話の ID 合言葉」の形。GitHub には渡さない。 */
const PASS_HEADER = "x-duet-thread";
/** そのまま渡してよい見出し。相手の場所や接続の仕方を表すものと、鍵は渡さない。 */
const FORWARDED = ["accept", "content-type", "git-protocol", "user-agent"];

/**
 * git の HTTP を中継し、リポジトリの鍵はここで付ける。作業環境には鍵を置かない。
 * push は、決めた名前で始まるブランチを作ることと進めることだけを通す。
 */
export function gitHandler({ upstream, token, read, write, branchPrefix, passSecret }: GitOptions) {
  const readable = new Set([...read, ...write].map((name) => name.toLowerCase()));
  const writable = new Set(write.map((name) => name.toLowerCase()));
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

  return async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const match = /^\/git\/([\w-]+\/[\w.-]+?)(?:\.git)?\/(info\/refs\?service=)?(git-upload-pack|git-receive-pack)$/.exec(request.url ?? "");
    if (!match || request.method !== (match[2] ? "GET" : "POST")) return plain(response, 404, "git の取得と push だけを中継します。");
    const [, repository, asking, service] = match as unknown as [string, string, string | undefined, string];
    const pushing = service === "git-receive-pack";
    const name = repository.toLowerCase();
    if (!readable.has(name)) return plain(response, 403, `${repository} は、この作業環境から使えません。`);
    if (pushing && !writable.has(name)) return plain(response, 403, `${repository} には push できません。`);

    let body: Readable | undefined;
    if (!asking) {
      body = request.headers["content-encoding"] === "gzip" ? request.pipe(createGunzip()) : request;
      if (pushing) {
        const commands = await readCommands(body);
        const prefix = passSecret === undefined ? branchPrefix : prefixFor(request.headers[PASS_HEADER], branchPrefix, passSecret);
        const refusal = prefix === null ? "どの会話からの push か分からないので、断りました。" : refuse(commands, prefix);
        if (refusal !== null) {
          body.resume();
          response.writeHead(200, { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" });
          return void response.end(report(commands, refusal));
        }
        body = Readable.from(chain(commands.bytes, body));
      }
    }
    const abort = new AbortController();
    response.on("close", () => abort.abort());
    const answer = await fetch(`${upstream}/${repository}.git/${asking ?? ""}${service}`, {
      method: request.method!,
      headers: {
        authorization,
        ...Object.fromEntries(FORWARDED.flatMap((key) => (typeof request.headers[key] === "string" ? [[key, request.headers[key]]] : []))),
      },
      ...(body && { body: Readable.toWeb(body) as BodyInit, duplex: "half" }),
      // 名前の変わったリポジトリへ、許したかを確かめずに移らない。
      redirect: "error",
      signal: abort.signal,
    });
    response.writeHead(answer.status, {
      "content-type": answer.headers.get("content-type") ?? "application/octet-stream", "cache-control": "no-cache",
    });
    if (answer.body) await pipeline(Readable.fromWeb(answer.body as ReadableStream), response);
    else response.end();
  };
}

/** 合言葉から、その会話が push してよいブランチの名前の初めを決める。合わなければ null。 */
function prefixFor(header: string | string[] | undefined, branchPrefix: string, secret: string): string | null {
  const [threadId, pass] = typeof header === "string" ? header.split(" ") : [];
  return threadId && pass && checkPass(secret, threadId, pass) ? `${branchPrefix}${shortName(threadId)}/` : null;
}

function plain(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(`${text}\n`);
}

async function* chain(first: Buffer, rest: Readable) {
  yield first;
  yield* rest;
}

type Commands = { updates: { from: string; to: string; ref: string }[]; capabilities: string[]; malformed: boolean; bytes: Buffer };

/** push の初めの、「どの名前を、どこからどこへ動かすか」の並びを読む。読んだ分は bytes に残す。 */
async function readCommands(stream: Readable): Promise<Commands> {
  const result: Commands = { updates: [], capabilities: [], malformed: false, bytes: Buffer.alloc(0) };
  let at = 0;
  const fill = async (length: number) => {
    while (result.bytes.length < length) {
      const chunk = (stream.read() as Buffer | null) ?? (await next(stream));
      if (chunk === null) return false;
      result.bytes = Buffer.concat([result.bytes, chunk]);
    }
    return true;
  };
  for (;;) {
    if (!(await fill(at + 4))) return { ...result, malformed: true };
    const size = Number.parseInt(result.bytes.toString("latin1", at, at + 4), 16);
    if (size === 0) return result;
    if (!(size > 4) || at + size > MAX_COMMANDS_BYTES || !(await fill(at + size))) return { ...result, malformed: true };
    const [line, capabilities] = result.bytes.toString("utf8", at + 4, at + size).replace(/\n$/, "").split("\0") as [string, string?];
    if (capabilities !== undefined) result.capabilities = capabilities.trim().split(" ");
    at += size;
    if (/^shallow [0-9a-f]+$/.test(line)) continue;
    const command = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (.+)$/.exec(line);
    // 署名付きの push など、知らない形は通さない。
    if (!command) return { ...result, malformed: true };
    result.updates.push({ from: command[1]!, to: command[2]!, ref: command[3]! });
  }
}

/** 次に届く分を待つ。終わりまで読んでいたら null。 */
function next(stream: Readable): Promise<Buffer | null> {
  if (stream.readableEnded) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const done = (settle: () => void) => {
      stream.off("readable", onReadable).off("end", onEnd).off("error", onError);
      settle();
    };
    const onReadable = () => {
      const chunk = stream.read() as Buffer | null;
      if (chunk !== null) done(() => resolve(chunk));
    };
    const onEnd = () => done(() => resolve(null));
    const onError = (error: Error) => done(() => reject(error));
    stream.on("readable", onReadable).on("end", onEnd).on("error", onError);
  });
}

function refuse({ updates, malformed }: Commands, branchPrefix: string): string | null {
  if (malformed) return "push の中身を読めませんでした。";
  for (const { to, ref } of updates) {
    if (!ref.startsWith(`refs/heads/${branchPrefix}`) || ref === `refs/heads/${branchPrefix}`) {
      return `push できるのは、${branchPrefix} で始まるブランチだけです。git push origin HEAD:${branchPrefix}名前 のようにしてください。`;
    }
    if (ZERO.test(to)) return "ブランチは消せません。";
  }
  return null;
}

const packet = (content: Buffer) => Buffer.concat([Buffer.from((content.length + 4).toString(16).padStart(4, "0")), content]);
const FLUSH = Buffer.from("0000");

/** git push が利用者に理由を見せられる形で、断ったことを返す。 */
function report({ updates, capabilities }: Commands, reason: string): Buffer {
  const lines = [Buffer.from("unpack ok\n"), ...updates.map(({ ref }) => Buffer.from(`ng ${ref} du-et-yourself の中継が断りました\n`))];
  const status = Buffer.concat([...lines.map(packet), FLUSH]);
  if (!capabilities.includes("side-band-64k")) return status;
  const band = (number: number, content: Buffer) => packet(Buffer.concat([Buffer.from([number]), content]));
  return Buffer.concat([band(2, Buffer.from(`${reason}\n`)), band(1, status), FLUSH]);
}
