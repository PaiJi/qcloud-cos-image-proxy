FROM node:24-alpine AS base

FROM base AS deps

WORKDIR /app

COPY package.json .yarnrc.yml yarn.lock ./

RUN corepack enable && \
    YARN_ENABLE_IMMUTABLE_INSTALLS=true yarn workspaces focus --production

FROM base AS runner

WORKDIR /app

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 hono && \
    mkdir -p /data/cache && \
    chown -R hono:nodejs /data/cache

COPY --from=deps --chown=hono:nodejs /app/node_modules ./node_modules
COPY --chown=hono:nodejs package.json ./
COPY --chown=hono:nodejs src ./src

ENV NODE_ENV=production
ENV DEFAULT_FORMAT=webp
ENV DEFAULT_QUALITY=85

USER hono
EXPOSE 3000

CMD ["node", "--import", "./src/instrument.ts", "src/index.ts"]
