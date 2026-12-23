"""Email normalization, keyed hashing, masking, signed tokens and secret sealing.

Keys derive from ``AURA_EMAIL_SECRET_KEY`` with domain separation; an unset key fails closed
(``email_not_configured``) so nothing is hashed or sealed with a guessable default.
"""

import base64
import hashlib
import hmac
import ipaddress
import re
import secrets
import time
from dataclasses import dataclass
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from app.core.config import Settings
from app.email.errors import EmailError

_EMAIL = re.compile(r"^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$")
TOKEN_PREFIX = "v1"  # noqa: S105 - token format version, not a credential


def normalize_email(value: str) -> str | None:
    """Lower-case and validate; returns None for anything that is not a plain address."""
    candidate = (value or "").strip().lower()
    if len(candidate) > 254 or any(ch in candidate for ch in '\r\n\0 <>,;"\\'):
        return None
    if not _EMAIL.fullmatch(candidate):
        return None
    domain = candidate.rsplit("@", 1)[1]
    if "." not in domain or ".." in domain:
        return None
    return candidate


def mask_email(value: str | None) -> str | None:
    if not value or "@" not in value:
        return None
    local, domain = value.rsplit("@", 1)
    return f"{local[:1]}***@{domain}"


def log_ref(value: str) -> str:
    """Short non-reversible reference for logs; never log an address."""
    return hashlib.sha256(value.encode()).hexdigest()[:12]


def ip_prefix(address: str | None) -> str | None:
    """/24 for IPv4 and /48 for IPv6; the full address is never stored."""
    if not address:
        return None
    try:
        ip = ipaddress.ip_address(address.strip())
    except ValueError:
        return None
    prefix = 24 if ip.version == 4 else 48
    return str(ipaddress.ip_network(f"{ip}/{prefix}", strict=False))


def digest(value: str | None) -> str | None:
    return hashlib.sha256(value.encode()).hexdigest() if value else None


def token_digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


@dataclass(frozen=True)
class EmailKeys:
    """Derived sub-keys. Construct with :func:`email_keys`."""

    hmac_key: bytes
    seal_key: bytes
    token_key: bytes

    def email_hash(self, tenant_id: UUID, email: str) -> str:
        message = f"{tenant_id}|{email}".encode()
        return hmac.new(self.hmac_key, message, hashlib.sha256).hexdigest()

    # --- signed, expiring tokens -----------------------------------------------------
    def mint_token(self, purpose: str, ttl_seconds: int, *, now: float | None = None) -> str:
        expires = int((now if now is not None else time.time()) + ttl_seconds)
        nonce = secrets.token_urlsafe(24)
        body = f"{TOKEN_PREFIX}.{purpose[:1]}.{expires}.{nonce}"
        sig = hmac.new(self.token_key, body.encode(), hashlib.sha256).hexdigest()[:32]
        return f"{body}.{sig}"

    def verify_token(self, token: str, purpose: str, *, now: float | None = None) -> bool:
        """Signature and expiry only; single-use state is checked against the stored hash."""
        parts = (token or "").split(".")
        if len(parts) != 5 or len(token) > 200 or parts[0] != TOKEN_PREFIX:
            return False
        body = ".".join(parts[:4])
        expected = hmac.new(self.token_key, body.encode(), hashlib.sha256).hexdigest()[:32]
        if not hmac.compare_digest(expected, parts[4]) or parts[1] != purpose[:1]:
            return False
        try:
            return int(parts[2]) > (now if now is not None else time.time())
        except ValueError:
            return False

    # --- sealing (AES-256-GCM, AAD binds tenant/workspace/purpose) --------------------
    def seal(self, plaintext: str, aad: str) -> str:
        nonce = secrets.token_bytes(12)
        blob = AESGCM(self.seal_key).encrypt(nonce, plaintext.encode(), aad.encode())
        return base64.urlsafe_b64encode(nonce + blob).decode()

    def unseal(self, sealed: str, aad: str) -> str:
        try:
            raw = base64.urlsafe_b64decode(sealed.encode())
            return AESGCM(self.seal_key).decrypt(raw[:12], raw[12:], aad.encode()).decode()
        except (InvalidTag, ValueError) as exc:
            raise EmailError("secret_unavailable", 409) from exc


def email_keys(settings: Settings) -> EmailKeys:
    secret = settings.email_secret_key.get_secret_value() if settings.email_secret_key else ""
    if len(secret) < 32:
        raise EmailError("email_not_configured", 503)
    root = secret.encode()

    def derive(label: str) -> bytes:
        return hmac.new(root, f"aura-email:{label}".encode(), hashlib.sha256).digest()

    return EmailKeys(derive("hash"), derive("seal"), derive("token"))


def seal_aad(tenant_id: UUID, workspace_id: UUID, purpose: str) -> str:
    return f"aura-email:v1|{tenant_id}|{workspace_id}|{purpose}"
