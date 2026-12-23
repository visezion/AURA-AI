# Releases

No production release has been published. The workflow below is implemented but has not run.

## Versioning

Semantic versioning with a `v` prefix tag: `vMAJOR.MINOR.PATCH` (pre-releases `vX.Y.Z-rc.1`). Increment MAJOR for incompatible API or configuration changes, MINOR for backward-compatible features and additive migrations, PATCH for fixes. Every tag must carry migration compatibility notes. Database migrations are forward-only; a release that needs a destructive migration is MINOR at least and must state the rollback path (restore from backup).

## Release process

1. Merge to `main` with the CI workflow (`.github/workflows/ci.yml`) green: lint/format, backend tests against PostgreSQL and Valkey, frontend checks, `pip-audit`, `npm audit`, gitleaks, identity and e2e proofs, container build + SBOM + Trivy (CRITICAL fails).
2. Update `CHANGELOG.md`: add a section whose heading contains the version (for example `## [1.2.0] - 2026-01-15`), or `## Unreleased`. The release workflow uses the matching section as the GitHub Release notes.
3. Tag the commit on `main` and push the tag: `git tag -s v1.2.0 -m "v1.2.0" && git push origin v1.2.0`.
4. `.github/workflows/release.yml` verifies the tag is semver and reachable from `main`, then builds `linux/amd64` and `linux/arm64` images, pushes `ghcr.io/<owner>/<repo>/backend` and `/frontend` with tags `X.Y.Z`, `X.Y`, `X` (not for pre-releases) and the long commit SHA, attaches BuildKit SBOM and max-detail provenance, records a GitHub build-provenance attestation, and creates the GitHub Release with the image digests appended. It uses only `GITHUB_TOKEN`.
5. Promote through staging first: deploy the tag with `docker-compose.staging.yml`, run `scripts/ops/smoke-test.sh`, then production (`DEPLOYMENT.md`). Production promotion requires an approver, a verified backup and a smoke test.

Digest pinning: resolve base image digests (`docker buildx imagetools inspect <image> --format '{{.Manifest.Digest}}'`) and pass them as the `PYTHON_IMAGE`, `NODE_IMAGE` and `NGINX_IMAGE` build args when cutting a release; deploy images by digest from the release notes. Verify attestations with `gh attestation verify oci://<image>@<digest> --repo <owner>/<repo>`.

## Rollback

- No schema change in the release: redeploy the previous tag (`git checkout vX.Y.(Z-1) && $COMPOSE up -d`) and smoke-test.
- Additive migration only: the previous version generally still runs against the new schema; redeploy it and leave the schema.
- Destructive or incompatible migration: restore the pre-upgrade backup into a fresh database, redeploy the previous tag, reconcile external provider events, and write the incident note. Never run ad hoc downgrades on production.
- Bad image but good schema: re-tag is not allowed (tags are immutable); ship a new PATCH.

## Unverified items

The release workflow, multi-arch builds, attestation and Trivy gate have not been executed. The first tag should be a pre-release (`v0.1.0-rc.1`) to prove the pipeline. Pinned third-party action SHAs were resolved from the upstream repositories on 2026-12-23; re-verify their provenance when upgrading.

| Version | Date | Environment | Status | Evidence |
|---|---|---|---|---|
| — | — | — | No releases | Foundation remains pre-release |
