"use client";

import { safeRandomUUID } from "@tanstack/react-db";
import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import type { FileRef } from "@du-et-yourself/core/records";
import type { FileLimitsView } from "@du-et-yourself/core/views";
import { api, reasonOf } from "../lib/api.ts";
import { pastedName, upload, warningsOf, type Attachment, type Reader } from "../lib/files.ts";
import { Tray } from "./attachments.tsx";

type Send = (text: string, files: FileRef[]) => void;

type Props = {
  label: string;
  disabled?: boolean;
  onSend: Send;
  /** 送信とは別の送り方。 */
  another?: { label: string; onSend: Send };
  /** 送る相手。付けたものを見られるかを、送る前に伝える。 */
  reader: Reader | null;
  children?: ReactNode;
};

export function Composer({ label, disabled = false, onSend, another, reader, children }: Props) {
  const [text, setText] = useState("");
  const { items, dragging, problem, add, remove, clear } = useAttachments();
  const files = items.flatMap(({ file }) => file ?? []);
  const ready = !disabled && (text.trim() !== "" || items.length > 0) && files.length === items.length;
  const submit = (deliver = onSend) => {
    if (!ready) return;
    deliver(text, files);
    setText("");
    clear();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // 変換を確定する Enter では送らない。Safari は確定の後に keyCode 229 の Enter を送ってくる。
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submit();
  };
  const onPaste = (event: ClipboardEvent) => {
    const { files: pasted } = event.clipboardData;
    // 表計算や文書から写した文字には、同じものの画像も付いてくる。文字があれば、文字として貼る。
    if (pasted.length === 0 || event.clipboardData.getData("text/plain") !== "") return;
    event.preventDefault();
    add([...pasted], true);
  };
  const picker = useRef<HTMLInputElement>(null);
  return (
    <form onSubmit={(event) => { event.preventDefault(); submit(); }}>
      {items.length > 0 && <Tray items={items} onRemove={remove} />}
      {reader && warningsOf(files, reader).map((warning) => <p key={warning} className="warning" role="status">{warning}</p>)}
      {problem !== null && <p className="warning" role="status">{problem}</p>}
      <div className={`composer${dragging ? " dropping" : ""}`}>
        <input ref={picker} type="file" multiple hidden onChange={({ target }) => { add([...(target.files ?? [])]); target.value = ""; }} />
        <button type="button" className="attach" aria-label="ファイルを付ける" title="ファイルを付ける（貼り付けと、画面へのドラッグでも付きます）" onClick={() => picker.current!.click()}>＋</button>
        <textarea
          aria-label={label}
          placeholder={dragging ? "ここに離すと付きます" : label}
          rows={1}
          maxLength={100_000}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          // 狭い画面では、開いただけでキーボードが出て、一覧や答えが隠れてしまう。
          autoFocus={!matchMedia("(max-width: 720px)").matches}
        />
        {another && <button type="button" disabled={!ready} onClick={() => submit(another.onSend)}>{another.label}</button>}
        <button type="submit" disabled={!ready}>送信</button>
      </div>
      {children}
      <p className="meta hint">Enter で送信、Shift + Enter で改行。画像は、貼り付けと、画面へのドラッグでも付きます</p>
    </form>
  );
}

/** 選んだらすぐ置き場所に送り始め、指示を送るときは ID だけを渡す。送らずに残ったものは、1 日で消える。 */
function useAttachments() {
  const [items, setItems] = useState<Attachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const limits = useRef<FileLimitsView | null>(null);
  const count = useRef(0);
  count.current = items.length;
  useEffect(() => void api.fileLimits().then((value) => { limits.current = value; }, () => {}), []);

  const add = (files: File[], pasted = false) => {
    const room = (limits.current?.maxFiles ?? 10) - count.current;
    setProblem(files.length > room ? `1 度に付けられるのは ${limits.current?.maxFiles ?? 10} 個までです` : null);
    const added = files.slice(0, Math.max(0, room)).map((file) => ({ id: safeRandomUUID(), file, name: pasted ? pastedName(file.name, new Date()) : file.name }));
    count.current += added.length;
    setItems((before) => [...before, ...added.map(({ id, name }) => ({ id, name, file: null, error: null }))]);
    for (const { id, file, name } of added) {
      const settle = (change: Partial<Attachment>) => setItems((before) => before.map((item) => (item.id === id ? { ...item, ...change } : item)));
      upload(id, file, name, limits.current).then((sent) => settle({ file: sent, name: sent.name }), (error) => settle({ error: reasonOf(error) }));
    }
  };
  const addRef = useRef(add);
  addRef.current = add;

  // どこに落としても付く。受け取らないと、ブラウザがそのファイルを開いて、画面が消えてしまう。
  useEffect(() => {
    const holds = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
    const over = (event: DragEvent) => {
      if (!holds(event)) return;
      event.preventDefault();
      setDragging(true);
    };
    // relatedTarget がなければ、窓の外へ出た。
    const leave = (event: DragEvent) => { if (event.relatedTarget === null) setDragging(false); };
    const drop = (event: DragEvent) => {
      if (!holds(event)) return;
      event.preventDefault();
      setDragging(false);
      addRef.current([...event.dataTransfer!.files]);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, []);

  return {
    items, dragging, problem, add,
    remove: (id: string) => {
      if (items.find((item) => item.id === id)?.file) api.removeFile(id).catch(() => {});
      setItems((before) => before.filter((item) => item.id !== id));
      setProblem(null);
    },
    clear: () => { setItems([]); setProblem(null); },
  };
}
