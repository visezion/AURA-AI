# syntax=docker/dockerfile:1.7
# Pin bases by digest for releases (see backend/Dockerfile for the resolve command).
ARG NODE_IMAGE=node:24.12.0-alpine
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.29.4-alpine

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.app.json vite.config.ts index.html ./
COPY src ./src
COPY public ./public
RUN npm run build

# Unprivileged nginx: runs as uid 101 and listens on 8080 (no root, no privileged ports).
FROM ${NGINX_IMAGE}
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build --chown=101:101 /app/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=5 \
    CMD ["wget", "-q", "--spider", "http://127.0.0.1:8080/healthz"]
