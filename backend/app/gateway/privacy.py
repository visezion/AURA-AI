"""Pre-egress secret/PII redaction. Applied to every remote (non-local) call."""

import re
from collections import Counter
from collections.abc import Callable

from app.gateway.contracts import GatewayRequest, Message

_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "private_key",
        re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----", re.S),
    ),
    ("bearer_token", re.compile(r"(?i)\bbearer\s+[A-Za-z0-9\-._~+/]{8,}=*")),
    ("jwt", re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")),
    ("api_key", re.compile(r"\bsk-[A-Za-z0-9_\-]{16,}")),
    ("api_key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("api_key", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}\b")),
    ("api_key", re.compile(r"\bAIza[0-9A-Za-z_\-]{30,}\b")),
    ("api_key", re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}\b")),
    (
        "credential_assignment",
        re.compile(
            r"(?i)\b(api[_-]?key|secret|token|password|passwd|client[_-]?secret)"
            r"(\s*[:=]\s*)(['\"]?)[^\s'\",;]{6,}\3"
        ),
    ),
)
_EMAIL = re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b")


def redact_text(text: str, *, redact_emails: bool = False) -> tuple[str, Counter[str]]:
    counts: Counter[str] = Counter()

    def replacer(label: str) -> Callable[[re.Match[str]], str]:
        def _sub(match: re.Match[str]) -> str:
            counts[label] += 1
            if label == "credential_assignment":
                return f"{match.group(1)}{match.group(2)}[REDACTED:{label}]"
            return f"[REDACTED:{label}]"

        return _sub

    for label, pattern in _PATTERNS:
        text = pattern.sub(replacer(label), text)
    if redact_emails:
        text = _EMAIL.sub(replacer("email"), text)
    return text, counts


def redact_messages(
    messages: tuple[Message, ...], *, redact_emails: bool = False
) -> tuple[tuple[Message, ...], dict[str, int]]:
    total: Counter[str] = Counter()
    out: list[Message] = []
    for message in messages:
        content, counts = redact_text(message.content, redact_emails=redact_emails)
        total.update(counts)
        out.append(Message(role=message.role, content=content))
    return tuple(out), dict(total)


def estimate_input_tokens(request: GatewayRequest) -> int:
    """Conservative (over-)estimate: 1 token per 3 characters plus per-message overhead."""
    return sum(len(m.content) // 3 + 4 for m in request.messages)
