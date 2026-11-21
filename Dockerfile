# syntax=docker/dockerfile:1

# ---- deps: production dependencies only, from the lockfile ----------------------------
FROM oven/bun:1.3.14-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# ---- runtime ---------------------------------------------------------------------------
# Bun runs TypeScript directly, so there is no build step: the image ships the sources.
FROM oven/bun:1.3.14-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json tsconfig.json ./
COPY --chown=bun:bun drizzle ./drizzle
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun scripts ./scripts

USER bun
EXPOSE 3000

HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=5 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

# Bun is PID 1, so it receives SIGTERM and shuts down gracefully.
# Migrations + seed run once, in the one-shot `migrate` service (see docker-compose.yml),
# so several API replicas never race to migrate the same database.
CMD ["bun", "src/index.ts"]
