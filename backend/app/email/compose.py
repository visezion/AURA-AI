"""Message composition: footer, sender identity and RFC 8058 unsubscribe headers."""

import html
import re
from dataclasses import dataclass
from email.message import EmailMessage
from email.utils import formataddr, make_msgid

_URL = re.compile(r"(https?://[^\s<>\"']+)")
_CRLF = re.compile(r"[\r\n]+")


@dataclass(frozen=True)
class Sender:
    name: str
    email: str
    reply_to: str | None
    postal_address: str


def clean_header(value: str, limit: int = 250) -> str:
    return _CRLF.sub(" ", value).strip()[:limit]


def _html_body(text: str) -> str:
    paragraphs = []
    for block in re.split(r"\n{2,}", text.strip()):
        escaped = html.escape(block).replace("\n", "<br>")
        escaped = _URL.sub(lambda m: f'<a href="{m.group(1)}">{m.group(1)}</a>', escaped)
        paragraphs.append(f"<p>{escaped}</p>")
    return "".join(paragraphs)


def build_message(
    *,
    sender: Sender,
    to_email: str,
    subject: str,
    preheader: str | None,
    body_text: str,
    unsubscribe_url: str | None,
    unsubscribe_mailto: str | None = None,
) -> EmailMessage:
    """Plain body is escaped before HTML rendering; user text never becomes raw HTML.

    ``unsubscribe_url`` is None only for transactional double opt-in / test messages.
    """
    message = EmailMessage()
    message["From"] = formataddr((clean_header(sender.name, 100), sender.email))
    message["To"] = to_email
    if sender.reply_to:
        message["Reply-To"] = sender.reply_to
    message["Subject"] = clean_header(subject, 200)
    message["Message-ID"] = make_msgid(domain=sender.email.rsplit("@", 1)[1])
    if unsubscribe_url:
        targets = [f"<{unsubscribe_url}>"]
        if unsubscribe_mailto:
            targets.append(f"<{unsubscribe_mailto}>")
        message["List-Unsubscribe"] = ", ".join(targets)
        message["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"
        message["Precedence"] = "bulk"
    footer_lines = [sender.postal_address.strip()]
    if unsubscribe_url:
        footer_lines.append(f"Unsubscribe: {unsubscribe_url}")
    text_body = f"{body_text.strip()}\n\n--\n" + "\n".join(footer_lines) + "\n"
    message.set_content(text_body)
    hidden = (
        f'<div style="display:none;max-height:0;overflow:hidden">{html.escape(preheader)}</div>'
        if preheader
        else ""
    )
    footer_html = html.escape(sender.postal_address.strip()).replace("\n", "<br>")
    if unsubscribe_url:
        footer_html += f'<br><a href="{html.escape(unsubscribe_url, quote=True)}">Unsubscribe</a>'
    message.add_alternative(
        f"<!doctype html><html><body>{hidden}{_html_body(body_text)}"
        f'<hr><p style="font-size:12px;color:#555">{footer_html}</p></body></html>',
        subtype="html",
    )
    return message
