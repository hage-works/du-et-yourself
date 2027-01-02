/** データソースの列。Notion の API の形のうち、使うところだけ。 */
export type Schema = Record<string, {
  type: string;
  select?: { options: { name: string }[] };
  multi_select?: { options: { name: string }[] };
  status?: { options: { name: string }[] };
}>;

/** モデルが書く形。1 つの列に、値を文字で並べる。 */
export type Values = { name: string; values: string[] }[];

const WRITABLE = ["rich_text", "select", "multi_select", "status", "date", "checkbox", "number", "url"];

/** 列の一覧を、モデルが読む文にする。題名の列は、title で受け取るので省く。 */
export function describeSchema(schema: Schema): string {
  return Object.entries(schema).filter(([, { type }]) => WRITABLE.includes(type)).map(([name, column]) => {
    const options = optionsOf(column);
    return `- ${name}（${column.type}）${options ? `: ${options.join("、")}` : ""}`;
  }).join("\n");
}

function optionsOf(column: Schema[string]): string[] | null {
  const options = column.select ?? column.multi_select ?? column.status;
  return options ? options.options.map(({ name }) => name) : null;
}

/** モデルが書いた値を、API に送る形にする。合わなければ、その理由の文を返す。選択肢は増やさない。 */
export function toProperties(values: Values, schema: Schema): Record<string, object> | string {
  const properties: Record<string, object> = {};
  for (const { name, values: given } of values) {
    const column = schema[name];
    if (!column || !WRITABLE.includes(column.type)) return `${name} という列には書けません。書けるのは次の列です。\n${describeSchema(schema)}`;
    const wrong = optionsOf(column) && given.find((value) => !optionsOf(column)!.includes(value));
    if (wrong) return `${name} に ${wrong} は選べません。選べるのは ${optionsOf(column)!.join("、")} です。`;
    const [first = ""] = given;
    if (given.length > 1 && column.type !== "multi_select") return `${name} に書ける値は 1 つだけです。`;
    const number = Number(first);
    switch (column.type) {
      case "rich_text": properties[name] = { rich_text: [{ text: { content: first } }] }; break;
      case "select": case "status": properties[name] = { [column.type]: first === "" ? null : { name: first } }; break;
      case "multi_select": properties[name] = { multi_select: given.map((value) => ({ name: value })) }; break;
      case "date": properties[name] = { date: first === "" ? null : { start: first } }; break;
      case "checkbox": properties[name] = { checkbox: first === "true" }; break;
      case "url": properties[name] = { url: first === "" ? null : first }; break;
      case "number":
        if (first === "" || Number.isNaN(number)) return `${name} には数を書いてください。`;
        properties[name] = { number };
    }
  }
  return properties;
}

type Property = { type: string; [type: string]: any };

/** ページの列の値を、読む文にする。空の列と、文にできない種類は null。 */
export function textOf(property: Property): string | null {
  const value = property[property.type];
  switch (property.type) {
    case "title": case "rich_text": return plain(value) || null;
    case "select": case "status": return value?.name ?? null;
    case "multi_select": return value.map(({ name }: { name: string }) => name).join("、") || null;
    case "date": return value ? [value.start, value.end].filter(Boolean).join(" 〜 ") : null;
    case "checkbox": return value ? "はい" : "いいえ";
    case "number": case "url": case "email": case "phone_number": case "created_time": case "last_edited_time": return value === null ? null : String(value);
    default: return null;
  }
}

export const plain = (items: { plain_text: string }[] = []): string => items.map(({ plain_text }) => plain_text).join("");

export function titleOf(item: { object: string; title?: { plain_text: string }[]; properties?: Record<string, Property> }): string {
  if (item.object === "data_source") return plain(item.title) || "（名前なし）";
  const title = Object.values(item.properties ?? {}).find(({ type }) => type === "title");
  return (title && textOf(title)) || "（題名なし）";
}
