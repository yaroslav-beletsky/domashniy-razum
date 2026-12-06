ARG NODE_IMAGE=node:22-bookworm
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc -p tsconfig.json

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
# adb-клиент (Debian arm64, протокол 1.0.41) для glagol/yandex-iot моста:
# adb-сервер живёт на хосте (ADB_SERVER_SOCKET=tcp:host.docker.internal:5037
# в compose). Без этой строки музыку/громкость исполнять некому — регрессия
# lanes/mcp-этапов, когда Dockerfile заменили на версию без apt (27.11.2026).
# Протокол клиента 29.0.6 совместим с host-сервером 37.x (проверено живьём).
RUN apt-get update \
 && apt-get install -y --no-install-recommends adb \
 && rm -rf /var/lib/apt/lists/* \
 && adb version | grep -q "1.0.41"
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
# Персона (config/persona.home.yaml) — редактируемый владельцем источник
# слоёв личности для станций с brain='openclaw'.
COPY config ./config
COPY --from=build /app/dist ./dist
EXPOSE 4100 4101 4110
CMD ["node", "dist/index.js"]
