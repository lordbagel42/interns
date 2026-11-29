FROM node:24-bookworm-slim
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN CI=true pnpm install --frozen-lockfile --prod
COPY src ./src
COPY sprite ./sprite
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
CMD ["node", "src/main.ts"]
