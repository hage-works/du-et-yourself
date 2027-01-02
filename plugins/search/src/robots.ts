/**
 * robots.txt が、この道具にそのページを読むことを認めているか。RFC 9309 の読み方に従う。
 * この道具の名前を書いた組があればそれだけを、なければ * の組を見て、いちばん長く当てはまる行に従う。
 */
export function allowedBy(robots: string, name: string, path: string): boolean {
  const groups: { agents: string[]; rules: { allow: boolean; pattern: string }[] }[] = [];
  let group: (typeof groups)[number] | undefined;
  for (const line of robots.split(/\r\n|\r|\n/)) {
    // 相手が書いた長い行で止まらないように、正規表現を使わずに分ける。
    const text = line.split("#", 1)[0]!;
    const colon = text.indexOf(":");
    if (colon < 0) continue;
    const key = text.slice(0, colon).trim().toLowerCase();
    const value = text.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (!group || group.rules.length > 0) groups.push((group = { agents: [], rules: [] }));
      group.agents.push(value.toLowerCase());
    } else if ((key === "allow" || key === "disallow") && group) {
      group.rules.push({ allow: key === "allow", pattern: value });
    }
  }
  const named = groups.filter(({ agents }) => agents.includes(name));
  const rules = (named.length > 0 ? named : groups.filter(({ agents }) => agents.includes("*"))).flatMap((found) => found.rules);
  const best = rules
    .filter(({ pattern }) => pattern !== "" && matches(pattern, path))
    .sort((a, b) => b.pattern.length - a.pattern.length || Number(b.allow) - Number(a.allow))[0];
  return best?.allow ?? true;
}

/** * は何にでも、終わりの $ は終わりに当てはまる。正規表現にすると、* を並べた行で止まるので、順に探す。 */
function matches(pattern: string, path: string): boolean {
  const toEnd = pattern.endsWith("$");
  const [first, ...rest] = (toEnd ? pattern.slice(0, -1) : pattern).split("*");
  if (!path.startsWith(first!)) return false;
  let at = first!.length;
  for (const [index, part] of rest.entries()) {
    if (toEnd && index === rest.length - 1) return path.length - part.length >= at && path.endsWith(part);
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return !toEnd || at === path.length;
}
