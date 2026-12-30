# syntax=docker/dockerfile:1
# Targets: runtime (web) and worker. Build: AURA_IMAGE_TAG=1.2.0 AURA_VERSION=1.2.0 docker compose build
FROM node:26-alpine AS base
RUN npm i -g pnpm@9.15.9
WORKDIR /app
# onnxruntime (the news Shorts' voice) would otherwise download its large GPU libraries on Linux; Aura runs it on the CPU.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip

FROM base AS deps
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile

FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build

# Worker dependencies, installed on Debian (glibc): the Kokoro voice runs on onnxruntime, which has no Alpine (musl)
# build. Production packages only; the binaries for other operating systems are removed.
FROM node:26-bookworm-slim AS worker-deps
RUN npm i -g pnpm@9.15.9
WORKDIR /app
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm-glibc,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile --prod \
  && rm -rf node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v3/darwin \
            node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v3/win32

# Background worker: runs agents, schedules, autopilot and publishing with nobody signed in.
FROM node:26-bookworm-slim AS worker
ARG AURA_VERSION=dev
# ffmpeg renders generated videos; tini forwards SIGTERM so jobs finish cleanly; procps gives the health check pgrep.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg tini procps ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data/assets && chown -R node:node /data
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 AURA_DATA_DIR=/data AURA_VERSION=$AURA_VERSION
COPY --from=worker-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json /app/tsconfig.json ./
COPY --from=build --chown=node:node /app/src ./src
COPY --from=build --chown=node:node /app/drizzle ./drizzle
COPY --chown=node:node scripts/docker-entrypoint.sh /usr/local/bin/aura-entrypoint
RUN chmod +x /usr/local/bin/aura-entrypoint
USER node
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD pgrep -f src/worker/main.ts >/dev/null || exit 1
ENTRYPOINT ["/usr/bin/tini","--","aura-entrypoint"]
CMD ["node_modules/.bin/tsx", "src/worker/main.ts"]

# Web server (Next.js standalone output).
FROM node:26-alpine AS runtime
ARG AURA_VERSION=dev
RUN apk add --no-cache ffmpeg tini && mkdir -p /data/assets && chown -R node:node /data
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1 AURA_DATA_DIR=/data AURA_VERSION=$AURA_VERSION
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/drizzle ./drizzle
COPY --chown=node:node scripts/docker-entrypoint.sh /usr/local/bin/aura-entrypoint
RUN chmod +x /usr/local/bin/aura-entrypoint
USER node
VOLUME ["/data"]
EXPOSE 3000
# ?live=1: database + migrations only, so web never waits on the worker (which waits on web).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:3000/api/health?live=1" >/dev/null || exit 1
ENTRYPOINT ["/sbin/tini","--","aura-entrypoint"]
CMD ["node","server.js"]
