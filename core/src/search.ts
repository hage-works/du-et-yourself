/**
 * 言葉で探す。モデルが書く言葉は、発言に出てくる言葉とぴったりは合わない（「プリンターの置き場所」で、
 * 「プリンターは廊下の棚に置く」を探す）。全部の言葉が入っているものがなければ、一部が入っているものを、珍しい言葉ほど重く見て並べる。
 */

/** 全角と半角、大文字と小文字の違いをなくす。 */
export const normal = (text: string): string => text.normalize("NFKC").toLowerCase();

/** カタカナ、漢字、3 文字以上のひらがな、英数字（間の . _ - もつなげる）の続き。 */
const WORD = /[\p{Script=Katakana}ー]+|[\p{Script=Han}々]+|\p{Script=Hiragana}{3,}|[\p{Script=Latin}\p{N}]+(?:[._-][\p{Script=Latin}\p{N}]+)*/gu;

/**
 * 探す文を、字の種類の変わり目で言葉に分ける。「置き場所」は「置」と「場所」になり、「置く」にも合う。
 * 辞書で分けないのは、人や物の名前（ハールート、ルーター）が、辞書にないところで切れてしまうため。
 * 2 文字までのひらがな（助詞や送りがな）と、終わりの長音は除く。
 */
export function termsOf(query: string): string[] {
  const text = normal(query);
  const words = text.match(WORD) ?? text.split(/\s+/).filter((word) => word !== "");
  return [...new Set(words.map((word) => word.replace(/(?<=^[\p{Script=Katakana}ー]{3,})ー$/u, "")))];
}

/** 一部だけが合うものを覚えておく数。 */
const MAX_NEAR = 500;
/** 一番よく合うものの、この割合に届かないものは返さない。 */
const NEAR_SHARE = 0.5;

/** 新しいものから順に add する。 */
export class Search<T> {
  private readonly terms: readonly string[];
  private readonly limit: number;
  private readonly all: T[] = [];
  private near: { item: T; found: string[] }[] = [];
  private readonly counts = new Map<string, number>();
  private total = 0;

  constructor(terms: readonly string[], limit: number) {
    this.terms = terms;
    this.limit = limit;
  }

  /** 全部の言葉が入っているものが十分にそろい、もう足さなくてよければ true。 */
  add(text: string, item: T): boolean {
    const plain = normal(text);
    const found = this.terms.filter((term) => plain.includes(term));
    this.total += 1;
    for (const term of found) this.counts.set(term, (this.counts.get(term) ?? 0) + 1);
    if (found.length === this.terms.length) this.all.push(item);
    else if (found.length > 0 && this.all.length === 0) this.near.push({ item, found });
    if (this.near.length > 2 * MAX_NEAR) this.near = this.near.toSorted((a, b) => b.found.length - a.found.length).slice(0, MAX_NEAR);
    return this.all.length >= this.limit;
  }

  /** partial が真なら、全部の言葉が入っているものはなく、近いものを返している。 */
  results(): { items: T[]; partial: boolean } {
    if (this.all.length > 0 || this.near.length === 0) return { items: this.all, partial: false };
    const weigh = (found: string[]) => found.reduce((sum, term) => sum + Math.log(1 + this.total / this.counts.get(term)!), 0);
    const scored = this.near.map(({ item, found }) => ({ item, score: weigh(found) })).toSorted((a, b) => b.score - a.score);
    return { items: scored.filter(({ score }) => score >= scored[0]!.score * NEAR_SHARE).slice(0, this.limit).map(({ item }) => item), partial: true };
  }
}
