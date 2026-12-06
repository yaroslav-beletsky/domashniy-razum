FROM node:20-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
USER node
EXPOSE 4120
CMD ["node", "src/server.mjs"]
