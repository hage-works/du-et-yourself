import type { ModelSpec, SharedState } from "@du-et-yourself/core/ports";
import { EFFORTS } from "@du-et-yourself/core/records";

/**
 * 選べる Claude のモデル。名前は https://platform.claude.com/docs/en/models/overview 、
 * 段階と初めの段階は https://code.claude.com/docs/en/model-config （2027-01-02 に確かめた）。
 * SDK の supportedModels() は、種類ごとに一番新しい版しか返さず、前の版を選べないので使わない。
 */
export const MODELS: readonly ModelSpec[] = [
  { id: "claude-opus-5-6", name: "Opus 5.6", note: "難しい作業と、普段の作業", efforts: EFFORTS, effort: "medium" },
  { id: "claude-opus-5-5", name: "Opus 5.5", note: "1 つ前の Opus", efforts: EFFORTS, effort: "medium" },
  { id: "claude-sonnet-5-6", name: "Sonnet 5.6", note: "簡単な作業を、枠を抑えて", efforts: EFFORTS, effort: "medium" },
  { id: "claude-sonnet-5-5", name: "Sonnet 5.5", note: "1 つ前の Sonnet", efforts: EFFORTS, effort: "medium" },
  { id: "claude-haiku-5-5", name: "Haiku 5.5", note: "すぐ返る、短い答え", efforts: EFFORTS, effort: "medium" },
  // 契約によっては、枠ではなくクレジットから引かれる。この呼び方では、Claude Code は尋ねずに引く。
  { id: "claude-fable-5-2", name: "Fable 5.2", note: "一番難しい作業。クレジットから引かれることがある", efforts: EFFORTS, effort: "medium", byName: true },
];

const KEY = "claude-pro:refused";
/** 契約が変われば使えるようになるので、この後にもう一度選べるようにする。 */
const TTL_SECONDS = 24 * 60 * 60;

export async function refusedModels(shared: Pick<SharedState, "get">): Promise<Record<string, string>> {
  const found = await Promise.all(MODELS.map(async ({ id }) => [id, await shared.get(`${KEY}:${id}`)] as const));
  return Object.fromEntries(found.filter((entry): entry is [string, string] => entry[1] !== null));
}

export const refuse = (shared: Pick<SharedState, "set">, model: string) => shared.set(`${KEY}:${model}`, "この契約では使えません", TTL_SECONDS);
