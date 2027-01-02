"use client";

import { useState, type KeyboardEvent, type ReactNode } from "react";

type Props = {
  label: string;
  disabled?: boolean;
  onSend: (text: string) => void;
  /** 送信とは別の送り方。 */
  another?: { label: string; onSend: (text: string) => void };
  children?: ReactNode;
};

export function Composer({ label, disabled = false, onSend, another, children }: Props) {
  const [text, setText] = useState("");
  const ready = !disabled && text.trim() !== "";
  const submit = (deliver = onSend) => {
    if (!ready) return;
    deliver(text);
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
          // 狭い画面では、開いただけでキーボードが出て、一覧や答えが隠れてしまう。
          autoFocus={!matchMedia("(max-width: 720px)").matches}
        />
        {another && <button type="button" disabled={!ready} onClick={() => submit(another.onSend)}>{another.label}</button>}
        <button type="submit" disabled={!ready}>送信</button>
      </div>
      {children}
      <p className="meta hint">Enter で送信、Shift + Enter で改行</p>
    </form>
  );
}
