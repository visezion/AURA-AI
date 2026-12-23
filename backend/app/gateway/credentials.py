"""Credential broker: resolves opaque `credential_ref` values at call time (ADR-007)."""

import os
import re
from collections.abc import Mapping

from app.gateway.contracts import ErrorKind, GatewayError

_ENV_REF = re.compile(r"^env:([A-Z][A-Z0-9_]{1,63})$")
DEFAULT_ALLOWED_PREFIXES = ("AURA_AI_KEY_",)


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
        try:
            name = validate_credential_ref(ref, self._prefixes)
        except CredentialReferenceError as exc:
            raise GatewayError(ErrorKind.AUTH, "credential_reference_invalid") from exc
        value = self._environ.get(name)
        if not value:
            raise GatewayError(ErrorKind.AUTH, "credential_unavailable")
        return value
