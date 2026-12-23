"""Outbound mail port with an SMTP adapter and an in-memory fake for tests."""

import asyncio
import smtplib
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
            if config.security == "ssl":
                client: smtplib.SMTP = smtplib.SMTP_SSL(
                    config.host, config.port, timeout=config.timeout, context=context
                )
            else:
                client = smtplib.SMTP(config.host, config.port, timeout=config.timeout)
            with client:
                if config.security == "starttls":
                    client.starttls(context=context)
                if config.username and config.password:
                    client.login(config.username, config.password)
                refused = client.send_message(message)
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
