"use client";

import { useState, type KeyboardEvent, type ReactNode } from "react";

type Props = { label: string; disabled?: boolean; onSend: (text: string) => void; children?: ReactNode };

export function Composer({ label, disabled = false, onSend, children }: Props) {
  const [text, setText] = useState("");
  const ready = !disabled && text.trim() !== "";
  const submit = () => {
    if (!ready) return;
    onSend(text);
    setText("");
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // 変換を確定する Enter では送らない。Safari は確定の後に keyCode 229 の Enter を送ってくる。
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submit();
  };
  return (
    <form onSubmit={(event) => { event.preventDefault(); submit(); }}>
      <div className="composer">
        <textarea
          aria-label={label}
          placeholder={label}
          rows={1}
          maxLength={100_000}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          autoFocus
        />
        <button type="submit" disabled={!ready}>送信</button>
      </div>
      {children}
      <p className="meta hint">Enter で送信、Shift + Enter で改行</p>
    </form>
  );
}
