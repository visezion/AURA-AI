"""Job handler registrations. Domain features register their handlers by importing here."""

import app.publishing.handlers  # noqa: F401 - registers publish.* handlers
from app.core.jobs import JobContext, register_handler


@register_handler("system.noop")
async def noop(context: JobContext) -> None:
    """Smoke-test handler used by operations to verify the queue end to end."""
