#!/usr/bin/env bash
# Run the backend live test suite inside a deployed AURA stack's Docker network.
#
# Uses a separate throwaway database (aura_test) on the stack's PostgreSQL, the stack's Valkey
# (logical DB 15) and, when present, the stack's Ollama for the real-model AI pipeline test.
# Production data is never touched: tests create and use only aura_test and role aura_test_app.
#
# Usage (from the repository root on the Docker host, as a user who can run docker):
#   scripts/ops/run-live-tests-docker.sh                      # full suite
#   scripts/ops/run-live-tests-docker.sh tests/integration/test_ai_pipeline_live.py -x
# Env: AURA_TEST_OLLAMA_MODEL (default qwen2.5:3b), AURA_TEST_OLLAMA_EMBED_MODEL
#      (default nomic-embed-text), ENV_FILE (default .env), COMPOSE_PROJECT (default aura-ai).
set -euo pipefail

ENV_FILE="${ENV_FILE:-.env}"
PROJECT="${COMPOSE_PROJECT:-aura-ai}"
[[ -f "$ENV_FILE" ]] || { echo "missing $ENV_FILE" >&2; exit 2; }
env_get() { grep -E "^$1=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- || true; }

pg_user="$(env_get POSTGRES_USER)"; pg_user="${pg_user:-aura}"
pg_pass="$(env_get POSTGRES_PASSWORD)"
[[ -n "$pg_pass" ]] || { echo "POSTGRES_PASSWORD missing from $ENV_FILE" >&2; exit 2; }
image="$(docker inspect "${PROJECT}-backend-1" --format '{{.Config.Image}}')"
network="${PROJECT}_aura-internal"

echo "==> Recreating the throwaway aura_test database"
docker exec -e PGPASSWORD="$pg_pass" "${PROJECT}-db-1" psql -v ON_ERROR_STOP=1 -q -U "$pg_user" -d postgres \
  -c "DROP DATABASE IF EXISTS aura_test WITH (FORCE)" -c "CREATE DATABASE aura_test OWNER \"$pg_user\""

ollama_env=()
if docker inspect "${PROJECT}-ollama-1" >/dev/null 2>&1; then
  ollama_env=(-e AURA_TEST_OLLAMA_URL=http://ollama:11434
    -e "AURA_TEST_OLLAMA_MODEL=${AURA_TEST_OLLAMA_MODEL:-qwen2.5:3b}"
    -e "AURA_TEST_OLLAMA_EMBED_MODEL=${AURA_TEST_OLLAMA_EMBED_MODEL:-nomic-embed-text}")
fi

echo "==> Running pytest in $image on $network"
# The password reaches the container through the environment only (never on the command line).
export AURA_TEST_PG_PASS="$pg_pass"
docker run --rm --network "$network" --user root \
  -v "$PWD/backend:/src:ro" -w /src \
  -e AURA_TEST_PG_PASS \
  -e "AURA_TEST_PG_USER=$pg_user" \
  -e AURA_VALKEY_URL=redis://valkey:6379/15 \
  -e AURA_ENVIRONMENT=test \
  -e PYTHONDONTWRITEBYTECODE=1 \
  "${ollama_env[@]}" \
  "$image" sh -c '
    set -e
    pip install -q --disable-pip-version-check -r requirements-dev.txt >/dev/null
    base="postgresql+asyncpg://${AURA_TEST_PG_USER}:${AURA_TEST_PG_PASS}@db:5432/aura_test"
    export AURA_TEST_ADMIN_DATABASE_URL="$base"
    export AURA_TEST_APP_DATABASE_URL="postgresql+asyncpg://aura_test_app:aura-test@db:5432/aura_test"
    unset AURA_TEST_PG_PASS
    exec python -m pytest -q -p no:cacheprovider -rs "$@"
  ' pytest "$@"
