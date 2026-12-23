"""Job handlers: ``email.send_campaign`` and ``email.send_confirmations``."""

from uuid import UUID

from app.core.config import get_settings
from app.core.jobs import JobContext, JobPermanentError, register_handler
from app.email.errors import EmailError
from app.email.sending import run_campaign, send_confirmations
from app.models import StopCapability


@register_handler("email.send_campaign", capability=StopCapability.PUBLISHING)
async def send_campaign_job(context: JobContext) -> None:
    try:
        campaign_id = UUID(str(context.payload["campaign_id"]))
        await run_campaign(
            context.session_factory,
            get_settings(),
            context.tenant_id,
            context.workspace_id,
            campaign_id,
        )
    except (KeyError, ValueError) as exc:
        raise JobPermanentError("invalid_payload") from exc
    except EmailError as exc:
        raise JobPermanentError(exc.code) from exc


@register_handler("email.send_confirmations", capability=StopCapability.PUBLISHING)
async def send_confirmations_job(context: JobContext) -> None:
    if not ({"consent_id", "import_id"} & set(context.payload)):
        raise JobPermanentError("invalid_payload")
    try:
        await send_confirmations(
            context.session_factory,
            get_settings(),
            context.tenant_id,
            context.workspace_id,
            context.payload,
        )
    except EmailError as exc:
        raise JobPermanentError(exc.code) from exc
