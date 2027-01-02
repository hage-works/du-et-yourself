import { enum as choice, object } from "zod";
import { passOf, shortName } from "@du-et-yourself/core/pass";
import { defineTool, type PluginTool, type ToolPlugin } from "@du-et-yourself/core/ports";
import { desk } from "@du-et-yourself/plugin-ssh/desk";
import { Remote, type RemoteOptions } from "@du-et-yourself/plugin-ssh/remote";
import type { Places } from "./places.ts";

export type Kind = { name: string; pool: string; description: string };

export type SandboxOptions = {
  places: Places;
  kinds: Kind[];
  login: Omit<RemoteOptions, "locate" | "environment">;
  /** 値の中の {thread} は会話の短い名前、{threadId} は ID、{pass} は中継に見せる合言葉に置き換える。 */
  environment: Record<string, string>;
  /** 合言葉のもと。environment で {pass} を使わなければ null。 */
  secret: string | null;
  /** 合言葉に入れる、中継の設定の範囲の名前。分けていなければ空の文字。 */
  scope: string;
  guide: string;
};

const KEEP = `- 機械は、この会話だけのもの。しばらく使わないと返し、次に使うときに新しい機械を借りる。git のリポジトリの中の変更は、push していなくても戻る。.gitignore の対象、リポジトリの外のファイル、入れた道具、動かしていたサーバーは消える。`;

/** 会話ごとに Kubernetes から Pod を 1 つ借りる作業環境。借りるのは、道具を初めて使うとき。 */
export function agentSandbox({ places, kinds, login, environment, secret, scope, guide }: SandboxOptions): ToolPlugin {
  const remote = new Remote({
    ...login,
    locate: (threadId, signal) => places.locate(threadId, signal),
    environment: (threadId) => Object.fromEntries(Object.entries(environment).map(([name, value]) => [name, value
      .replaceAll("{threadId}", threadId)
      .replaceAll("{thread}", shortName(threadId))
      .replaceAll("{pass}", () => passOf(secret!, threadId, scope))])),
  });
  places.remote = remote;
  const { tools, guide: how } = desk(remote, [KEEP, ...(kinds.length > 1 ? [choices(kinds)] : []), guide].filter((text) => text !== "").join("\n"));
  return {
    name: "agent-sandbox",
    placesFiles: true,
    guide: how,
    tools: kinds.length > 1 ? [...tools, chooser(places, kinds)] : tools,
    settle: (threadId) => places.settle(threadId),
    start: () => places.start(),
  };
}

const choices = (kinds: Kind[]) => `- 機械には種類がある。選ばなければ ${kinds[0]!.name}。別の種類が要るなら、初めに choose_workspace で選ぶ。\n${
  kinds.map(({ name, description }) => `  - ${name}: ${description}`).join("\n")}`;

function chooser(places: Places, kinds: Kind[]): PluginTool {
  return defineTool({
    name: "choose_workspace",
    description: "作業環境の機械の種類を選ぶ。もう使っていれば、別の機械に替わる。git のリポジトリの中の変更は引き継ぐ。",
    input: object({ kind: choice(kinds.map(({ name }) => name) as [string, ...string[]]) }),
    approval: "run",
    async run({ kind }, { threadId }) {
      const problem = await places.choose(threadId, kind);
      return problem === null ? { ok: true, text: `次に使うときから、${kind} の機械になります。` } : { ok: false, text: `替えていません。${problem}` };
    },
  });
}
