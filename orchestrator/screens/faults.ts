/**
 * 画像を見ても見落としやすい崩れを、画面の中で測る。文字列にして Chrome に渡すので、外の物は使わない。
 * 文字の色の差（4.5 倍、大きな文字は 3 倍）と押す所の大きさ（24 px）は、WCAG 2.2 の AA の値。
 */
export function faults(): string[] {
  const found: string[] = [];
  // スマホでは、はみ出した部品に合わせて innerWidth が広がるので、画面の幅にはならない。
  const width = document.documentElement.clientWidth;
  const canvas = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true })!;
  /** 色の書き方はいろいろあるので、1 点塗って読む。 */
  const paint = (colors: string[]): number[] => {
    canvas.clearRect(0, 0, 1, 1);
    for (const color of colors) { canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); }
    return [...canvas.getImageData(0, 0, 1, 1).data];
  };
  const light = (colors: string[]): number => {
    const [r, g, b] = paint(colors).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ancestors = (element: Element): Element[] => {
    const list: Element[] = [];
    for (let at: Element | null = element; at; at = at.parentElement) list.push(at);
    return list;
  };

  for (const element of document.querySelectorAll<HTMLElement>("body *")) {
    const box = element.getBoundingClientRect();
    if (box.width < 2 || box.height < 2 || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const style = getComputedStyle(element);
    const above = ancestors(element);
    const own = [...element.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent!.trim()).join("");
    const tell = (what: string) => found.push(`${what}: ${element.tagName.toLowerCase()}${element.className ? `.${String(element.className).replaceAll(" ", ".")}` : ""}「${(own || element.textContent!).trim().slice(0, 24)}」`);
    /** 中だけが動く枠の、見えている範囲に入っているか。 */
    const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
    const shown = x >= 0 && y >= 0 && x < width && y < innerHeight && above.slice(1).every((parent) => {
      if (getComputedStyle(parent).overflowY === "visible") return true;
      const frame = parent.getBoundingClientRect();
      return x >= frame.left && x <= frame.right && y >= frame.top && y <= frame.bottom;
    });

    if (box.right > width + 1 && above.slice(1).every((parent) => getComputedStyle(parent).overflowX === "visible")) tell("横にはみ出しています");
    // 中だけが動く枠の外にあっても、横に動かして読むもの（コード、表）のほかは、読めないのと同じ。
    const frame = above.slice(1).find((parent) => getComputedStyle(parent).overflowX !== "visible");
    if (frame && (own !== "" || element.matches("a, button")) && !frame.matches("pre, .table") && getComputedStyle(frame).textOverflow !== "ellipsis"
      && box.right > frame.getBoundingClientRect().right + 1) tell("枠の右に隠れています");
    if (own !== "") {
      const size = Number.parseFloat(style.fontSize);
      if (size < 11) tell(`文字が小さすぎます（${size} px）`);
      if (style.overflowX === "hidden" && style.textOverflow !== "ellipsis" && element.scrollWidth > element.clientWidth + 1) tell("文字が右で切れています");
      if (style.overflowY === "hidden" && element.scrollHeight > element.clientHeight + 3) tell("文字が下で切れています");
      if (!element.closest(":disabled")) {
        const back = ["canvas", ...above.map((parent) => getComputedStyle(parent).backgroundColor).toReversed()];
        const [one, two] = [light(back), light([...back, style.color])];
        const ratio = (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
        const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
        if (ratio < (large ? 3 : 4.5)) tell(`文字の色が背景に近すぎます（${ratio.toFixed(1)} 倍）`);
      }
    }
    if (element.matches("a, button, select, textarea, summary, input") && shown) {
      if (style.display !== "inline" && Math.min(box.width, box.height) < 24 && !element.closest("label")) tell(`押す所が小さすぎます（${Math.round(box.width)}×${Math.round(box.height)} px）`);
      const top = document.elementFromPoint(x, y);
      if (top && !element.contains(top) && !top.contains(element)) tell(`ほかの部品（${top.tagName.toLowerCase()}.${String(top.className)}）に隠れています`);
    }
  }
  return [...new Set(found)];
}
