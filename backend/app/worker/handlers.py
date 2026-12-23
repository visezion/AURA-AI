"""Job handler registrations. Domain features register their handlers by importing here."""

from app.core.jobs import JobContext, register_handler


@register_handler("system.noop")
async def noop(context: JobContext) -> None:
    """Smoke-test handler used by operations to verify the queue end to end."""

import app.email.handlers  # noqa: E402,F401 - registers email.* job handlers
