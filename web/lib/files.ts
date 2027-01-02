import type { FileRef, ModelChoice } from "@du-et-yourself/core/records";
import type { FileLimitsView, ModelView } from "@du-et-yourself/core/views";
import { api } from "./api.ts";

/** 送る前のもの。file は、置き場所に届いたら入る。 */
export type Attachment = { id: string; name: string; file: FileRef | null; error: string | null };

/** Claude が縮めずに見る大きさ。これより大きいと、モデルに渡るときに縮むので、先に縮めて通信も減らす。 */
const MAX_EDGE = 2_576;
const MAX_VIEW_BYTES = 2 * 1024 * 1024;

export const sizeText = (bytes: number): string => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** スマホの写真（HEIC）などは、読めるモデルが少ないので、別の形にしたものも送る。 */
export function needsView(type: string, bytes: number, width: number, height: number): boolean {
  return !["image/png", "image/jpeg"].includes(type) || bytes > MAX_VIEW_BYTES || Math.max(width, height) > MAX_EDGE;
}

export function fitted(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** 貼り付けた画像は、どれも image.png という名前で届く。会話の中で呼び分けられる名前にする。 */
export function pastedName(name: string, at: Date): string {
  if (!/^image\.\w+$/.test(name)) return name;
  const part = (value: number) => String(value).padStart(2, "0");
  return `貼り付けた画像 ${part(at.getHours())}${part(at.getMinutes())}${part(at.getSeconds())}${name.slice(5)}`;
}

/** 縮めたか、形を替えた画像。このブラウザが読めない画像なら null。 */
async function viewOf(file: File): Promise<Blob | null> {
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return null;
  try {
    if (!needsView(file.type, file.size, bitmap.width, bitmap.height)) return null;
    const { width, height } = fitted(bitmap.width, bitmap.height);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d")!;
    context.drawImage(bitmap, 0, 0, width, height);
    // 画面の写しは、字がにじまない形で送る。大きくなりすぎる写真は JPEG にする。
    const sharp = file.type === "image/png" ? await canvas.convertToBlob({ type: "image/png" }) : null;
    if (sharp && sharp.size <= MAX_VIEW_BYTES) return sharp;
    // JPEG は透けないので、透けた所が黒くならないようにする。
    context.globalCompositeOperation = "destination-over";
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    return await canvas.convertToBlob({ type: "image/jpeg", quality: 0.88 });
  } finally {
    bitmap.close();
  }
}

/** 置き場所に送る。まだどの会話にも付かない。上限を超える写真は、縮めたものだけを送る。 */
export async function upload(id: string, file: File, name: string, limits: FileLimitsView | null): Promise<FileRef> {
  const view = /^image\//.test(file.type) || /\.hei[cf]$/i.test(name) ? await viewOf(file) : null;
  if (view && limits && file.size > limits.maxFileBytes) return api.putFile(id, view.type === "image/png" ? name : name.replace(/(\.\w+)?$/, ".jpg"), view);
  const sent = await api.putFile(id, name, file);
  return view ? api.putView(id, view) : sent;
}

/** 付けたものを開ける相手か。 */
export type Reader = { bot: string; placesFiles: boolean; choice: ModelChoice; models: ModelView[] };

/** 送っても中身を見てもらえないものについて、送る前に出す文。 */
export function warningsOf(files: readonly FileRef[], { bot, placesFiles, choice, models }: Reader): string[] {
  if (models.length === 0) return [];
  const candidates = choice.by === "ai" ? models : models.filter(({ name }) => name === choice.llm);
  const reads = new Set(candidates.flatMap(({ reads }) => reads));
  const others = models.filter((model) => !candidates.includes(model));
  return (["image", "pdf", "other"] as const).flatMap((kind) => {
    const names = files.filter((file) => file.kind === kind).map(({ name }) => `「${name}」`).join("");
    if (names === "" || (kind !== "other" && reads.has(kind))) return [];
    if (kind === "other") return placesFiles ? [] : [`${names}は、「${bot}」には開けない形です。`];
    const what = kind === "image" ? "画像" : "PDF";
    const instead = others.filter((model) => model.reads.includes(kind)).map(({ name }) => name);
    return [`いま選んでいるモデルは${what}を見られないので、${names}は${placesFiles ? "、作業環境の道具で開ける分しか伝わりません" : "伝わりません"}。${instead.length > 0 ? `${instead.join("か ")} を選ぶと見られます。` : ""}`];
  });
}
