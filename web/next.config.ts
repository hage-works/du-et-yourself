import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 画面は HTML と JavaScript のファイルとして書き出し、Orchestrator が配信する。
  output: "export",
  reactCompiler: true,
  // 依存はリポジトリのルートにまとめて入る（pnpm workspaces）。
  turbopack: { root: `${import.meta.dirname}/..` },
};

export default nextConfig;
