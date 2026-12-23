"""Opaque keyset cursors shared by the list endpoints.

A cursor encodes the sort key of the last row of a page (never a tenant or workspace id), so it
confers no access: every page query re-applies tenant and workspace scoping and row-level
security. Cursors are not signed because a forged cursor can only move the window within rows the
caller can already read.
"""

import base64
import binascii
import json
from datetime import datetime
from typing import Any
from uuid import UUID

NEXT_CURSOR_HEADER = "X-Next-Cursor"


class InvalidCursorError(ValueError):
    """The cursor is malformed or does not match the endpoint's sort key."""


class Page(list[Any]):
    """A list of rows that also carries the cursor of the following page (None on the last)."""

    next_cursor: str | None = None


def encode_cursor(*parts: datetime | UUID | str | int | float) -> str:
    raw = json.dumps(
        [p.isoformat() if isinstance(p, datetime) else str(p) for p in parts],
        separators=(",", ":"),
    ).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_cursor(cursor: str, arity: int) -> list[str]:
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
        parts = json.loads(raw)
    except (ValueError, TypeError, binascii.Error) as exc:
        raise InvalidCursorError("invalid_cursor") from exc
    if (
        not isinstance(parts, list)
        or len(parts) != arity
        or not all(isinstance(p, str) for p in parts)
    ):
        raise InvalidCursorError("invalid_cursor")
    return parts


def cursor_datetime(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError as exc:
        raise InvalidCursorError("invalid_cursor") from exc
    if parsed.tzinfo is None:
        raise InvalidCursorError("invalid_cursor")
    return parsed


def cursor_uuid(value: str) -> UUID:
    try:
        return UUID(value)
    except ValueError as exc:
        raise InvalidCursorError("invalid_cursor") from exc


def cursor_int(value: str) -> int:
    try:
        return int(value)
    except ValueError as exc:
        raise InvalidCursorError("invalid_cursor") from exc


def decode_time_id(cursor: str | None) -> tuple[datetime, UUID] | None:
    """Decode a ``(timestamp, id)`` cursor; None when no cursor was supplied."""
    if not cursor:
        return None
    ts, ident = decode_cursor(cursor, 2)
    return cursor_datetime(ts), cursor_uuid(ident)


def set_next_cursor(response: Any, page: Page) -> None:
    """Expose the next cursor of a bare-list endpoint without changing its body shape."""
    if page.next_cursor:
        response.headers[NEXT_CURSOR_HEADER] = page.next_cursor


def make_page(rows: list[Any], limit: int, views: list[Any], key: Any) -> Page:
    """Build a page from ``limit + 1`` fetched rows; ``key(row)`` yields the cursor parts."""
    page = Page(views[:limit])
    if len(rows) > limit:
        page.next_cursor = encode_cursor(*key(rows[limit - 1]))
    return page
