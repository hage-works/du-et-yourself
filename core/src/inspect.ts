import type { FileKind } from "./records.ts";

/** 中身を見て分かったこと。名前や、送ってきた側の言う種類は信じない。 */
export type Inspected = {
  kind: FileKind;
  /** 画面に返すときの種類。画像のほかは、開かせずに保存させる。 */
  type: string;
  /** 画像の大きさ（px）。読めなければ 0。 */
  width: number;
  height: number;
};

export function inspect(bytes: Uint8Array): Inspected {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const image = imageOf(data);
  if (image) return { kind: "image", ...image };
  const plain = { width: 0, height: 0 };
  if (data.subarray(0, 5).toString("latin1") === "%PDF-") return { kind: "pdf", type: "application/pdf", ...plain };
  return { kind: textOf(data) === null ? "other" : "text", type: "application/octet-stream", ...plain };
}

function imageOf(data: Buffer): Omit<Inspected, "kind"> | null {
  const at = (from: number, to: number) => data.subarray(from, to).toString("latin1");
  if (data.length >= 24 && at(0, 8) === "\x89PNG\r\n\x1a\n") return { type: "image/png", width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  if (data.length >= 10 && /^GIF8[79]a$/.test(at(0, 6))) return { type: "image/gif", width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  if (data.length >= 30 && at(0, 4) === "RIFF" && at(8, 12) === "WEBP") return { type: "image/webp", ...webpSize(data) };
  if (at(0, 3) === "\xff\xd8\xff") return { type: "image/jpeg", ...jpegSize(data) };
  return null;
}

function webpSize(data: Buffer): { width: number; height: number } {
  switch (data.subarray(12, 16).toString("latin1")) {
    case "VP8X": return { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 };
    case "VP8L": {
      const bits = data.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    default: return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
  }
}

/** 大きさは、SOF で始まるまとまりに書いてある。 */
function jpegSize(data: Buffer): { width: number; height: number } {
  for (let at = 2; at + 9 < data.length && data[at] === 0xff;) {
    const marker = data[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: data.readUInt16BE(at + 7), height: data.readUInt16BE(at + 5) };
    at += marker === 0xff ? 1 : 2 + data.readUInt16BE(at + 2);
  }
  return { width: 0, height: 0 };
}

/** 文字のファイルなら、その中身。表計算が書き出す CSV に多い Shift_JIS も読む。 */
export function textOf(bytes: Uint8Array): string | null {
  const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : null;
  for (const encoding of bom ? [bom] : ["utf-8", "shift_jis"]) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      if (!/[\0-\x08\x0e-\x1a\x1c-\x1f]/.test(text)) return text;
    } catch { /* 次の読み方を試す */ }
  }
  return null;
}
