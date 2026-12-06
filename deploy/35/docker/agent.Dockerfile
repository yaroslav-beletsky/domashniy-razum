# Сборка agent-service для staging. Контекст — каталог исходников БЕЗ secrets и node_modules.
# better-sqlite3 компилируется внутри образа под linux/amd64, с Mac не копируется.
# package-lock.json в образ обязателен: исходный Dockerfile его не копирует.

FROM node:22-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc -p tsconfig.json

FROM node:22-bookworm
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm cache clean --force
COPY --from=build /app/dist ./dist
RUN mkdir -p /app/secrets/agent && chown -R node:node /app
USER node
EXPOSE 4100
CMD ["node", "dist/index.js"]
