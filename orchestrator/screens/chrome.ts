import type { ChildProcessWithoutNullStreams } from "node:child_process";

/** Chrome を、DevTools の決まり（https://chromedevtools.github.io/devtools-protocol/）で動かす。撮るのに要る分だけ。 */
export class Chrome {
  private readonly process: ChildProcessWithoutNullStreams;
  private readonly socket: WebSocket;
  private readonly waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private session: string | undefined;
  private last = 0;

  private constructor(process: ChildProcessWithoutNullStreams, socket: WebSocket) {
    this.process = process;
    this.socket = socket;
    socket.addEventListener("message", ({ data }) => {
      const { id, result, error } = JSON.parse(String(data));
      const call = this.waiting.get(id);
      this.waiting.delete(id);
      if (error) call?.reject(new Error(error.message));
      else call?.resolve(result);
    });
  }

  static async start(process: ChildProcessWithoutNullStreams): Promise<Chrome> {
    const url = await new Promise<string>((resolve, reject) => {
      let log = "";
      process.stderr.on("data", (data) => {
        log += data;
        const found = /DevTools listening on (ws:\S+)/.exec(log)?.[1];
        if (found) resolve(found);
      });
      process.on("error", reject);
      process.on("exit", () => reject(new Error(`Chrome が終わりました\n${log}`)));
    });
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => { socket.addEventListener("open", resolve); socket.addEventListener("error", reject); });
    const chrome = new Chrome(process, socket);
    const { targetId } = await chrome.call("Target.createTarget", { url: "about:blank" });
    chrome.session = (await chrome.call("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    return chrome;
  }

  private call(method: string, params: object = {}): Promise<any> {
    const id = ++this.last;
    this.socket.send(JSON.stringify({ id, method, params, ...(this.session && { sessionId: this.session }) }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }

  async resize(width: number, height: number, scheme: "light" | "dark", mobile: boolean): Promise<void> {
    await this.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile });
    await this.call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
  }

  /** 開いて、selector に合うものが出るまで待つ。 */
  async open(url: string, selector: string): Promise<void> {
    await this.call("Page.navigate", { url });
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 100))) {
      if (await this.evaluate(`location.href === ${JSON.stringify(url)} && document.querySelector(${JSON.stringify(selector)}) !== null`)) return;
    }
    throw new Error(`${url} に ${selector} が出ません: ${await this.evaluate("document.body.innerText")}`);
  }

  async evaluate(expression: string): Promise<any> {
    const { result, exceptionDetails } = await this.call("Runtime.evaluate", { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  async capture(): Promise<Buffer> {
    return Buffer.from((await this.call("Page.captureScreenshot", { format: "png" })).data, "base64");
  }

  async stop(): Promise<void> {
    const gone = new Promise((resolve) => this.process.on("exit", resolve));
    this.process.kill();
    await gone;
  }
}
