"""Job handler registrations. Domain features register their handlers by importing here."""

import app.billing.processor  # noqa: F401 - registers billing.process_event
import app.agents.jobs  # noqa: E402,F401 - registers agent.run
import app.publishing.handlers  # noqa: F401 - registers publish.* handlers
import app.research.jobs  # noqa: F401 - registers research.run
from app.core.jobs import JobContext, register_handler


@register_handler("system.noop")
async def noop(context: JobContext) -> None:
    """Smoke-test handler used by operations to verify the queue end to end."""


import app.knowledge.ingest  # noqa: E402,F401 - registers knowledge.ingest
