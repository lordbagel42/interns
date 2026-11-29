FROM node:24-bookworm-slim AS web
WORKDIR /web
RUN corepack enable
COPY web/package.json web/pnpm-lock.yaml ./
RUN CI=true pnpm install --frozen-lockfile
COPY web ./
RUN pnpm build

FROM node:24-bookworm-slim AS openui
WORKDIR /openui
RUN corepack enable
COPY sprite/openui/package.json sprite/openui/pnpm-lock.yaml ./
RUN CI=true pnpm install --frozen-lockfile
COPY sprite/openui ./
RUN pnpm build

FROM node:24-bookworm-slim
ADD https://github.com/benbjohnson/litestream/releases/download/v0.5.17/litestream-0.5.17-linux-x86_64.deb /tmp/litestream.deb
RUN dpkg -i /tmp/litestream.deb && rm /tmp/litestream.deb
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
COPY patches ./patches
RUN CI=true pnpm install --frozen-lockfile --prod
COPY src ./src
COPY sprite ./sprite
COPY litestream.yml /etc/litestream.yml
COPY --from=web /web/dist ./web/dist
COPY --from=openui /openui/dist ./sprite/openui/dist
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
# Litestream runs the front desk (litestream.yml) and backs its databases up to R2. Without R2 credentials the front desk
# runs on its own and the volume is the only copy.
CMD ["sh", "-c", "if [ -n \"$LITESTREAM_ACCESS_KEY_ID\" ]; then exec litestream replicate; else exec node src/main.ts; fi"]
