import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const components: Components = {
  a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
  // 画像を読みに行くと、答えに書かれた URL へ勝手に通信してしまう。リンクとして見せ、開くかどうかは人が決める。
  img: ({ src, alt }) => (typeof src === "string" ? <a href={src} target="_blank" rel="noreferrer">{alt || src}</a> : null),
  table: ({ children }) => <div className="table"><table>{children}</table></div>,
};

/** モデルの答え。書かれた HTML は解釈せず、文字のまま扱う。 */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>{text}</ReactMarkdown>
    </div>
  );
}
