# Build from the repository root so the changelog can be bundled:
#   docker build -f website/Dockerfile -t aura-website .
FROM node:24.12.0-alpine AS build
WORKDIR /app/website
COPY website/package.json website/package-lock.json ./
RUN npm ci --ignore-scripts
COPY website/tsconfig.json website/vite.config.ts website/index.html ./
COPY website/scripts ./scripts
COPY website/public ./public
COPY website/src ./src
COPY CHANGELOG.md /app/CHANGELOG.md
ARG VITE_SITE_URL
ARG VITE_CONSOLE_URL
ARG VITE_STATUS_URL
ARG VITE_DOCS_URL
ARG VITE_REPO_URL
ARG VITE_CONTACT_EMAIL
ARG VITE_AURA_API_BASE
ARG VITE_AURA_SITE_KEY
ARG VITE_NEWSLETTER_FORM_TOKEN
ARG VITE_NEWSLETTER_CONSENT_VERSION
ENV VITE_SITE_URL=$VITE_SITE_URL VITE_CONSOLE_URL=$VITE_CONSOLE_URL VITE_STATUS_URL=$VITE_STATUS_URL \
    VITE_DOCS_URL=$VITE_DOCS_URL VITE_REPO_URL=$VITE_REPO_URL VITE_CONTACT_EMAIL=$VITE_CONTACT_EMAIL \
    VITE_AURA_API_BASE=$VITE_AURA_API_BASE VITE_AURA_SITE_KEY=$VITE_AURA_SITE_KEY \
    VITE_NEWSLETTER_FORM_TOKEN=$VITE_NEWSLETTER_FORM_TOKEN VITE_NEWSLETTER_CONSENT_VERSION=$VITE_NEWSLETTER_CONSENT_VERSION
RUN npm run build

FROM nginx:1.29.4-alpine
COPY website/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/website/dist /usr/share/nginx/html
EXPOSE 80
