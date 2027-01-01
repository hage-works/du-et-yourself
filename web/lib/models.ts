import { useEffect, useState } from "react";
import type { ModelView } from "@du-et-yourself/core/views";
import { api } from "./api.ts";

const INTERVAL_MS = 15_000;

/** モデルを選ぶための材料。見えている間だけ取り直す。refreshKey が変わったときも取り直す。 */
export function useModels(refreshKey?: string): ModelView[] {
  const [models, setModels] = useState<ModelView[]>([]);
  useEffect(() => {
    let active = true;
    const update = () => {
      if (document.visibilityState === "hidden") return;
      // 取れない間は、最後に取れたものを見せる。つながっていないことは、画面の上に出している。
      api.models().then((next) => { if (active) setModels(next); }, () => {});
    };
    update();
    const timer = setInterval(update, INTERVAL_MS);
    document.addEventListener("visibilitychange", update);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [refreshKey]);
  return models;
}
