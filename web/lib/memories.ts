import type { MemoryView } from "@du-et-yourself/core/views";

export type MemoryGroup = { title: string; note: string; memories: MemoryView[] };

/** いつも守る決まりを先頭に、あとは場面や話題ごとに並べる。 */
export function groupsOf(memories: MemoryView[]): MemoryGroup[] {
  const always = memories.filter(({ topic }) => topic === undefined).toSorted((a, b) => a.createdAt - b.createdAt);
  const topics = Map.groupBy(memories.filter(({ topic }) => topic !== undefined), ({ topic }) => topic!);
  return [
    ...(always.length > 0 ? [{ title: "いつも守る決まり", note: "毎回、全文をモデルに渡します", memories: always }] : []),
    ...[...topics].map(([title, memories]) => ({ title, note: "この場面や話題になったら、Bot が開いて読みます", memories })),
  ];
}

/** 1 行に 1 つ書いた文を分ける。箇条書きの記号は要らない。 */
export const linesOf = (text: string): string[] => text.split("\n").map((line) => line.replace(/^\s*(?:[-*・]|\d+[.)])\s+|^\s*・/, "").trim()).filter((line) => line !== "");
