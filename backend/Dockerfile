# syntax=docker/dockerfile:1.7
# Base image: pin by digest for releases. Resolve with
#   docker buildx imagetools inspect python:3.14.2-slim --format '{{.Manifest.Digest}}'
# and pass --build-arg PYTHON_IMAGE=python:3.14.2-slim@sha256:<digest>.
ARG PYTHON_IMAGE=python:3.14.2-slim

# ---- builder: compilers live here only ----
FROM ${PYTHON_IMAGE} AS builder
ENV PYTHONDONTWRITEBYTECODE=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential libpq-dev \
    && rm -rf /var/lib/apt/lists/*
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
WORKDIR /build
COPY requirements.txt ./requirements.txt
RUN python -m pip install -r requirements.txt

# ---- runtime: no build tools, non-root ----
FROM ${PYTHON_IMAGE} AS runtime
# FORWARDED_ALLOW_IPS is read by uvicorn: comma-separated IPs/CIDRs of trusted reverse proxies.
# Override it in production (docker-compose.prod.yml sets the proxy network).
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH" \
    TMPDIR=/tmp \
    FORWARDED_ALLOW_IPS=127.0.0.1
RUN apt-get update \
    && apt-get install -y --no-install-recommends libpq5 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 aura \
    && useradd --system --uid 10001 --gid aura --home-dir /app --shell /usr/sbin/nologin aura
COPY --from=builder /opt/venv /opt/venv
WORKDIR /app
COPY --chown=aura:aura alembic.ini ./alembic.ini
COPY --chown=aura:aura alembic ./alembic
COPY --chown=aura:aura app ./app
# Writable locations for a read-only root filesystem: mount tmpfs on /tmp, a volume on objects.
RUN mkdir -p /var/lib/aura/objects \
    && chown -R aura:aura /var/lib/aura \
    && chmod 1777 /tmp
USER 10001:10001
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/v1/health/live', timeout=4)"]
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]
