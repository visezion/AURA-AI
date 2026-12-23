#!/bin/sh
# Object storage backup. Two modes:
#   local (default): archive the object-data volume used by the local filesystem adapter.
#   s3: mirror the bucket to a directory with the AWS CLI against any S3-compatible endpoint.
# Usage: infrastructure/backup/objects_backup.sh [output-directory]
# S3 mode needs AURA_S3_ENDPOINT_URL, AURA_S3_BUCKET, AURA_S3_ACCESS_KEY_ID and
# AURA_S3_SECRET_ACCESS_KEY in the environment. Encrypt and copy the result off-host.
set -eu

OUT_DIR="$(cd "${1:-./backups}" 2>/dev/null && pwd || (mkdir -p "${1:-./backups}" && cd "${1:-./backups}" && pwd))"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
PROJECT="${COMPOSE_PROJECT_NAME:-aura-ai}"
umask 077

if [ "${AURA_STORAGE_BACKEND:-local}" = "s3" ]; then
  : "${AURA_S3_BUCKET:?}" "${AURA_S3_ENDPOINT_URL:?}" "${AURA_S3_ACCESS_KEY_ID:?}" "${AURA_S3_SECRET_ACCESS_KEY:?}"
  TARGET="$OUT_DIR/aura-objects-$STAMP"
  mkdir -p "$TARGET"
  docker run --rm \
    -e AWS_ACCESS_KEY_ID="$AURA_S3_ACCESS_KEY_ID" \
    -e AWS_SECRET_ACCESS_KEY="$AURA_S3_SECRET_ACCESS_KEY" \
    -e AWS_DEFAULT_REGION="${AURA_S3_REGION:-us-east-1}" \
    -v "$TARGET:/backup" \
    "${AURA_AWSCLI_IMAGE:-amazon/aws-cli:2.44.7}" \
    s3 sync "s3://$AURA_S3_BUCKET" /backup --endpoint-url "$AURA_S3_ENDPOINT_URL"
  (cd "$TARGET" && find . -type f -exec sha256sum {} + >"../aura-objects-$STAMP.sha256")
  echo "object backup written: $TARGET"
else
  ARCHIVE="aura-objects-$STAMP.tar.gz"
  docker run --rm -v "${PROJECT}_object-data:/data:ro" -v "$OUT_DIR:/backup" \
    alpine:3.22 sh -c "tar -czf /backup/$ARCHIVE -C /data . && cd /backup && sha256sum $ARCHIVE > $ARCHIVE.sha256"
  echo "object backup written: $OUT_DIR/$ARCHIVE"
fi
