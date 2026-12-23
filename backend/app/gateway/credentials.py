"""Credential broker: resolves opaque `credential_ref` values at call time (ADR-007)."""

import os
import re
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from uuid import UUID

from app.gateway.contracts import ErrorKind, GatewayError

_ENV_REF = re.compile(r"^env:([A-Z][A-Z0-9_]{1,63})$")
_SECRET_REF = re.compile(r"^secret:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$")
DEFAULT_ALLOWED_PREFIXES = ("AURA_AI_KEY_",)
SECRET_REF_PREFIX = "secret:"  # noqa: S105 - scheme label, not a credential
# Purpose bound into the AES-GCM AAD of every stored provider key.
AI_KEY_PURPOSE = "ai_provider_api_key"

# Plaintext keys resolved by the service layer inside the caller's tenant transaction, visible
# only to the current async context (one gateway call). The broker never touches the database.
_RESOLVED: ContextVar[Mapping[str, str] | None] = ContextVar(
    "aura_resolved_credentials", default=None
)


def is_secret_ref(ref: str | None) -> bool:
    return bool(ref) and ref.startswith(SECRET_REF_PREFIX)


def make_secret_ref(secret_id: UUID) -> str:
    return f"{SECRET_REF_PREFIX}{secret_id}"


def parse_secret_ref(ref: str) -> UUID:
    match = _SECRET_REF.match(ref)
    if match is None:
        raise CredentialReferenceError("credential_ref must use the secret:<uuid> scheme")
    return UUID(match.group(1))


@contextmanager
def credential_scope(resolved: Mapping[str, str]) -> Iterator[None]:
    """Expose already-resolved ``secret:`` values to connectors for the enclosed calls only."""
    token = _RESOLVED.set(dict(resolved))
    try:
        yield
    finally:
        _RESOLVED.reset(token)


class CredentialReferenceError(ValueError):
    pass


def validate_credential_ref(ref: str, allowed_prefixes: tuple[str, ...]) -> str:
    """Return the environment variable name for a valid reference or raise.

    Only an allow-listed namespace is resolvable so that a tenant administrator cannot point a
    provider at platform secrets (database, OIDC, ...) and exfiltrate them to a chosen host.
    """
    match = _ENV_REF.match(ref)
    if match is None:
        raise CredentialReferenceError("credential_ref must use the env:VAR_NAME scheme")
    name = match.group(1)
    if not any(name.startswith(prefix) for prefix in allowed_prefixes):
        raise CredentialReferenceError("credential_ref variable is not in an allowed namespace")
    return name


class CredentialBroker:
    """Resolves secrets only for the connector making the call; never logs or returns refs."""

    def __init__(
        self,
        allowed_prefixes: tuple[str, ...] = DEFAULT_ALLOWED_PREFIXES,
        environ: Mapping[str, str] | None = None,
    ) -> None:
        self._prefixes = allowed_prefixes
        self._environ = environ if environ is not None else os.environ

    def resolve(self, ref: str | None) -> str:
        if not ref:
            raise GatewayError(ErrorKind.AUTH, "credential_not_configured")
        if ref.startswith(SECRET_REF_PREFIX):
            try:
                parse_secret_ref(ref)
            except CredentialReferenceError as exc:
                raise GatewayError(ErrorKind.AUTH, "credential_reference_invalid") from exc
            value = (_RESOLVED.get() or {}).get(ref)
            if not value:
                raise GatewayError(ErrorKind.AUTH, "credential_unavailable")
            return value
        try:
            name = validate_credential_ref(ref, self._prefixes)
        except CredentialReferenceError as exc:
            raise GatewayError(ErrorKind.AUTH, "credential_reference_invalid") from exc
        value = self._environ.get(name)
        if not value:
            raise GatewayError(ErrorKind.AUTH, "credential_unavailable")
        return value
