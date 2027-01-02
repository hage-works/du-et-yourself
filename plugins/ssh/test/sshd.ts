import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { Place, RemoteOptions } from "../src/remote.ts";

/** このプラグインと、これを使うほかのパッケージのテストで使う、作業環境の代わり。 */

export const keygen = (file: string) => execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", file]);

/** 本物の sshd を、自分の権限で、空いているポートに立てる。folder の下の work が、作業フォルダーの置き場所になる。 */
export async function startSshd(environment: Record<string, string> = {}): Promise<{ folder: string; place: Place; options: RemoteOptions; stop: () => Promise<void> }> {
  const folder = await mkdtemp(join(tmpdir(), "dey-sshd-"));
  const at = (name: string) => join(folder, name);
  keygen(at("host"));
  keygen(at("user"));
  await writeFile(at("authorized"), await readFile(at("user.pub")));
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await writeFile(at("config"), [
    "ListenAddress 127.0.0.1", `Port ${port}`, `HostKey ${at("host")}`, `AuthorizedKeysFile ${at("authorized")}`, `PidFile ${at("pid")}`,
    "StrictModes no", "PasswordAuthentication no", "UsePAM no",
  ].join("\n"));
  const sshd = execFileSync("sh", ["-c", "PATH=$PATH:/usr/sbin command -v sshd"]).toString().trim();
  const server = spawn(sshd, ["-D", "-e", "-f", at("config")]);
  await new Promise<void>((resolve, reject) => {
    let log = "";
    server.stderr.on("data", (data) => { log += data; if (/listening/.test(log)) resolve(); });
    server.on("exit", () => reject(new Error(log)));
  });
  const place = { host: "127.0.0.1", port };
  return {
    folder,
    place,
    options: {
      locate: async () => place, user: userInfo().username, hostKey: (await readFile(at("host.pub"), "utf8")).trim(),
      privateKey: await readFile(at("user"), "utf8"), workspace: at("work"), environment: () => environment,
    },
    async stop() {
      server.kill();
      // 使い回すために残した接続が切れるのを待たない。
      server.stderr.destroy();
      await rm(folder, { recursive: true, force: true });
    },
  };
}
