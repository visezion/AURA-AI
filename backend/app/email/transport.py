"""Outbound mail port with an SMTP adapter and an in-memory fake for tests."""

import asyncio
import ipaddress
import smtplib
import socket
import ssl
from dataclasses import dataclass, field
from email.message import EmailMessage
from typing import Protocol


class TransportError(Exception):
    """``permanent`` errors are never retried; ``code`` contains no address or credential."""

    def __init__(self, code: str, *, permanent: bool) -> None:
        self.code = code
        self.permanent = permanent
        super().__init__(code)


@dataclass(frozen=True)
class SmtpConfig:
    host: str
    port: int
    security: str  # starttls | ssl | none
    username: str | None
    password: str | None
    timeout: float = 20.0
    allow_private: bool = False


def _is_public(value: str) -> bool:
    try:
        address = ipaddress.ip_address(value.split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address):
        if address.ipv4_mapped is not None:
            address = address.ipv4_mapped
        elif address.sixtofour is not None:
            address = address.sixtofour
    return address.is_global and not address.is_multicast


def resolve_smtp_host(host: str, port: int, *, allow_private: bool) -> str:
    """Resolve once and return an address that is safe to connect to (SSRF guard).

    Hostnames are re-resolved on every delivery, so a name that was public at save time but
    now points at an internal service (or a numeric/octal/hex IPv4 spelling) is refused.
    The caller connects to the returned address, which pins the validated resolution.
    """
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise TransportError("smtp_unavailable", permanent=False) from exc
    addresses = sorted({str(info[4][0]) for info in infos})
    if not addresses or (not allow_private and not all(_is_public(a) for a in addresses)):
        raise TransportError("smtp_host_not_allowed", permanent=True)
    return addresses[0]


class EmailTransport(Protocol):
    async def send(self, message: EmailMessage) -> str:
        """Deliver ``message`` and return the provider message id."""
        ...


class SmtpTransport:
    def __init__(self, config: SmtpConfig) -> None:
        self._config = config

    async def send(self, message: EmailMessage) -> str:
        return await asyncio.to_thread(self._send_blocking, message)

    def _send_blocking(self, message: EmailMessage) -> str:
        config = self._config
        context = ssl.create_default_context()
        try:
            address = resolve_smtp_host(
                config.host, config.port, allow_private=config.allow_private
            )
            if config.security == "ssl":
                client: smtplib.SMTP = smtplib.SMTP_SSL(timeout=config.timeout, context=context)
                client._host = config.host  # TLS verifies the name, the socket uses the pin
                client.connect(address, config.port)
            else:
                client = smtplib.SMTP(address, config.port, timeout=config.timeout)
                client._host = config.host
            with client:
                if config.security == "starttls":
                    client.starttls(context=context)
                if config.username and config.password:
                    client.login(config.username, config.password)
                refused = client.send_message(message)
        except TransportError:
            raise
        except smtplib.SMTPRecipientsRefused as exc:
            raise TransportError("recipient_refused", permanent=True) from exc
        except smtplib.SMTPAuthenticationError as exc:
            raise TransportError("smtp_auth_failed", permanent=True) from exc
        except smtplib.SMTPResponseException as exc:
            raise TransportError(
                f"smtp_{exc.smtp_code}", permanent=500 <= exc.smtp_code < 600
            ) from exc
        except (smtplib.SMTPException, OSError, ssl.SSLError) as exc:
            raise TransportError("smtp_unavailable", permanent=False) from exc
        if refused:
            raise TransportError("recipient_refused", permanent=True)
        return str(message["Message-ID"] or "").strip("<>")


@dataclass
class FakeTransport:
    """Records messages; ``failures`` maps To-address to a TransportError to raise."""

    sent: list[EmailMessage] = field(default_factory=list)
    failures: dict[str, TransportError] = field(default_factory=dict)

    async def send(self, message: EmailMessage) -> str:
        recipient = str(message["To"])
        if recipient in self.failures:
            raise self.failures[recipient]
        self.sent.append(message)
        return str(message["Message-ID"] or f"fake-{len(self.sent)}").strip("<>")
