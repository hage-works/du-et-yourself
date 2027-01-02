# syntax=docker/dockerfile:1
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS node

FROM node AS build
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
COPY . .
RUN npm install --global "$(node --print 'require("./package.json").packageManager')"
RUN pnpm install --frozen-lockfile && pnpm run build

# 実行に要る依存だけを入れ直す。
# Node.js は node_modules の中の .ts を実行できないので、パッケージを写す `pnpm deploy` は使わない。
# ワークスペースのリンクなら、core/ や plugins/ の実体が node_modules の外に残る。
FROM build AS dependencies
RUN rm -rf node_modules */node_modules plugins/*/node_modules \
  && pnpm install --frozen-lockfile --prod --filter "@du-et-yourself/orchestrator..." --filter "@du-et-yourself/relay..."

FROM node
# 道具の ssh プラグインが、作業環境につなぐのに使う。
RUN apt-get update && apt-get install --yes --no-install-recommends openssh-client && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production SITE_DIR=/app/web/out
WORKDIR /app/orchestrator
COPY --from=dependencies /app/node_modules /app/node_modules
COPY --from=dependencies /app/core /app/core
COPY --from=dependencies /app/plugins /app/plugins
COPY --from=dependencies /app/orchestrator /app/orchestrator
# 作業環境から外へ出る口。同じイメージを、WORKDIR とコマンドを替えて別の Pod で動かす。
COPY --from=dependencies /app/relay /app/relay
COPY --from=build /app/web/out /app/web/out
USER 1000:1000
EXPOSE 8080
CMD ["node", "src/main.ts"]
