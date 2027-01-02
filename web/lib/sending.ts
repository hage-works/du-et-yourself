import { useState } from "react";
import { reasonOf } from "./api.ts";

/** 送っている間はボタンを押せなくし、断られたら理由を出す。 */
export function useSending(failed: string) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (work: Promise<unknown>) => {
    setSending(true);
    setError(null);
    work.catch((reason) => setError(`${failed}。${reasonOf(reason)}`)).finally(() => setSending(false));
  };
  return { sending, error, run };
}
