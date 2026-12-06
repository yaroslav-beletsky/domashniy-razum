# Сборка panel для staging. Контекст — исходники панели.
# .dockerignore контекста отрезает .env, node_modules и .next.
# Образ остаётся node:20-alpine: у панели нет better-sqlite3, Next 15.5 это собирает.

FROM node:20-alpine AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

FROM node:20-alpine AS build
WORKDIR /app
RUN corepack enable
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build

FROM node:20-alpine AS run
# android-tools и openssh намеренно НЕ ставим: staging не ходит на колонки и по SSH.
RUN mkdir -p /tmp/empty-adb
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
COPY --chown=node:node server/panel-server.mjs ./server/panel-server.mjs
COPY --chown=node:node lib/servicePolicy.mjs ./lib/servicePolicy.mjs
ENV PANEL_BUILD_DIR=/app
USER node
EXPOSE 3000
CMD ["node", "server/panel-server.mjs"]
