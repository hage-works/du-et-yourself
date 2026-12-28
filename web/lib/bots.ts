import { useEffect, useState } from "react";
import type { BotView } from "@du-et-yourself/core/views";
import { api } from "./api.ts";

let cache: Promise<BotView[]> | undefined;

/** Bot は config.yaml で決まり、Orchestrator が動いている間は変わらないので、一度だけ取る。 */
function loadBots(): Promise<BotView[]> {
  cache ??= api.bots().catch((error) => {
    cache = undefined;
    throw error;
  });
  return cache;
}

export function useBots() {
  const [bots, setBots] = useState<BotView[]>([]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      loadBots().then(setBots, () => { timer = setTimeout(load, 3000); });
    };
    load();
    return () => clearTimeout(timer);
  }, []);
  // 設定から外した Bot の会話には、ID を出す。
  const nameOf = (id: string) => (bots.length === 0 ? "" : (bots.find((bot) => bot.id === id)?.name ?? id));
  return { bots, nameOf };
}
