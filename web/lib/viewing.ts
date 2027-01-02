import { useEffect } from "react";
import { api } from "./api.ts";

/** Orchestrator は、合図が 45 秒届かなければ、見ていないとみなす。 */
const TELL_MS = 20_000;
/** これだけの間、画面に触れていなければ、開いたまま離れたとみなす。 */
const AWAY_MS = 2 * 60_000;
const TOUCHES = ["pointerdown", "pointermove", "keydown", "wheel", "touchmove"] as const;

/** この会話を見ている間、そのことを Orchestrator に伝える。見ている人には知らせを送らない。 */
export function useViewing(threadId: string): void {
  useEffect(() => {
    let told = false;
    let touchedAt = Date.now();
    const tell = (on: boolean) => {
      if (!on && !told) return;
      told = on;
      // 伝わらなければ、見ていても知らせが届くだけ。
      api.viewing(threadId, on).catch(() => {});
    };
    const isHere = () => document.visibilityState === "visible" && Date.now() - touchedAt < AWAY_MS;
    const onTouch = () => {
      touchedAt = Date.now();
      if (!told) tell(isHere());
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") touchedAt = Date.now();
      tell(isHere());
    };
    tell(isHere());
    const timer = setInterval(() => tell(isHere()), TELL_MS);
    for (const touch of TOUCHES) addEventListener(touch, onTouch, { passive: true });
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      for (const touch of TOUCHES) removeEventListener(touch, onTouch);
      document.removeEventListener("visibilitychange", onVisibility);
      tell(false);
    };
  }, [threadId]);
}
