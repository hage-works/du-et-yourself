"use client";

import { useEffect, useState } from "react";
import type { FileRef } from "@du-et-yourself/core/records";
import { api, reasonOf } from "../lib/api.ts";
import { sizeText, type Attachment } from "../lib/files.ts";

const urlOf = (id: string) => `/api/files/${id}`;

/** 発言に付いたファイル。画像は小さく見せ、押すと元のものを開く。ほかは保存する。 */
export function FileList({ files }: { files: readonly FileRef[] }) {
  return (
    <ul className="files" aria-label="付いているファイル">
      {files.map((file) => <FileItem key={file.id} file={file} />)}
    </ul>
  );
}

function FileItem({ file: { id, name, kind, size } }: { file: FileRef }) {
  const [gone, setGone] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // 画像でないものは、消えたかどうかが見た目で分からないので、確かめる。
    if (kind !== "image") api.hasFile(id).then((found) => setGone(!found), () => {});
  }, [id, kind]);
  const remove = () => {
    setError(null);
    api.removeFile(id).then(() => setGone(true), (reason) => setError(reasonOf(reason)));
  };
  if (gone) return <li className="file gone"><span className="file-name">{name}</span><span className="meta">もうありません</span></li>;
  return (
    <li className={kind === "image" ? "file shown" : "file"}>
      {kind === "image" ? (
        <a className="picture" href={urlOf(id)} target="_blank" rel="noreferrer">
          <img src={`${urlOf(id)}/view`} alt={name} loading="lazy" onError={() => setGone(true)} />
        </a>
      ) : <a className="file-name" href={urlOf(id)} download={name}>{name}</a>}
      <span className="file-end">
        <span className="meta" title={name}>{kind === "image" ? name : sizeText(size)}</span>
        {asking ? (
          <>
            <button type="button" onClick={remove}>消す</button>
            <button type="button" onClick={() => setAsking(false)}>やめる</button>
          </>
        ) : <button type="button" className="quiet" aria-label={`${name} を消す`} onClick={() => setAsking(true)}>消す</button>}
      </span>
      {asking && <span className="meta">だれからも見えなくなり、元に戻せません</span>}
      {error && <span className="error">消せませんでした。{error}</span>}
    </li>
  );
}

/** 送る前のファイル。 */
export function Tray({ items, onRemove }: { items: Attachment[]; onRemove: (id: string) => void }) {
  return (
    <ul className="files tray" aria-label="これから送るファイル">
      {items.map(({ id, name, file, error }) => (
        <li key={id} className={`file${error === null ? "" : " failed"}`}>
          {file?.kind === "image" && <span className="picture"><img src={`${urlOf(id)}/view`} alt="" /></span>}
          <span className="file-name">{name}</span>
          <span className="file-end">
            {error !== null ? <span className="error">{error}</span> : <span className="meta" role="status">{file ? sizeText(file.size) : "読み込み中"}</span>}
            <button type="button" className="quiet" aria-label={`${name} を外す`} onClick={() => onRemove(id)}>外す</button>
          </span>
        </li>
      ))}
    </ul>
  );
}
