"""Authenticated email API: settings, contacts, lists, forms, campaigns, imports and leads."""

from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import IdempotencyKey, Identity
from app.core.config import get_settings
from app.core.database import get_database_session
from app.email import campaigns, leads, schemas, service

router = APIRouter(prefix="/tenants/{tenant_id}/workspaces/{workspace_id}", tags=["email"])
Session = Annotated[AsyncSession, Depends(get_database_session)]
Doc = dict[str, Any]


def _created(response: Response, created: bool) -> None:
    response.status_code = status.HTTP_201_CREATED if created else status.HTTP_200_OK


# ------------------------------------------------------------------ settings
@router.get("/email/settings")
async def get_email_settings(
    tenant_id: UUID, workspace_id: UUID, identity: Identity, session: Session
) -> Doc:
    return await service.get_email_settings(session, identity, tenant_id, workspace_id)


@router.put("/email/settings")
async def put_email_settings(
    tenant_id: UUID,
    workspace_id: UUID,
    body: schemas.EmailSettingsUpdate,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await service.put_email_settings(
        session, get_settings(), identity, tenant_id, workspace_id, body, key
    )


@router.post("/email/settings/test")
async def send_test_email(
    tenant_id: UUID,
    workspace_id: UUID,
    body: schemas.TestSend,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await service.send_test_email(
        session, get_settings(), identity, tenant_id, workspace_id, body, key
    )


@router.post("/email/settings/webhook")
async def rotate_webhook(
    tenant_id: UUID, workspace_id: UUID, identity: Identity, session: Session, key: IdempotencyKey
) -> Doc:
    return await service.rotate_webhook(
        session, get_settings(), identity, tenant_id, workspace_id, key
    )


# ------------------------------------------------------------------ contacts
@router.get("/contacts")
async def list_contacts(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: Session,
    q: Annotated[str | None, Query(max_length=100)] = None,
    status_filter: Annotated[
        str | None, Query(alias="status", pattern="^(active|suppressed)$")
    ] = None,
    list_id: UUID | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0, le=100000)] = 0,
) -> Doc:
    return await service.list_contacts(
        session, get_settings(), identity, tenant_id, workspace_id,
        q=q, status=status_filter, list_id=list_id, limit=limit, offset=offset,
    )  # fmt: skip


@router.get("/contacts/{contact_id}")
async def get_contact(
    tenant_id: UUID, workspace_id: UUID, contact_id: UUID, identity: Identity, session: Session
) -> Doc:
    return await service.get_contact(session, identity, tenant_id, workspace_id, contact_id)


@router.get("/contacts/{contact_id}/export")
async def export_contact(
    tenant_id: UUID, workspace_id: UUID, contact_id: UUID, identity: Identity, session: Session
) -> Doc:
    return await service.export_contact(session, identity, tenant_id, workspace_id, contact_id)


@router.post("/contacts/{contact_id}/erase")
async def erase_contact(
    tenant_id: UUID,
    workspace_id: UUID,
    contact_id: UUID,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await service.erase_contact(session, identity, tenant_id, workspace_id, contact_id, key)


# ------------------------------------------------------------------ lists
@router.post("/email/lists", status_code=201)
async def create_list(
    tenant_id: UUID,
    workspace_id: UUID,
    body: schemas.ListCreate,
    response: Response,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    data, created = await service.create_list(session, identity, tenant_id, workspace_id, body, key)
    _created(response, created)
    return data


@router.get("/email/lists")
async def list_lists(
    tenant_id: UUID, workspace_id: UUID, identity: Identity, session: Session
) -> list[Doc]:
    return await service.list_lists(session, identity, tenant_id, workspace_id)


@router.get("/email/lists/{list_id}")
async def get_list(
    tenant_id: UUID, workspace_id: UUID, list_id: UUID, identity: Identity, session: Session
) -> Doc:
    return await service.get_list(session, identity, tenant_id, workspace_id, list_id)


@router.patch("/email/lists/{list_id}")
async def update_list(
    tenant_id: UUID,
    workspace_id: UUID,
    list_id: UUID,
    body: schemas.ListUpdate,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await service.update_list(session, identity, tenant_id, workspace_id, list_id, body, key)


@router.delete("/email/lists/{list_id}", status_code=204)
async def delete_list(
    tenant_id: UUID,
    workspace_id: UUID,
    list_id: UUID,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Response:
    await service.delete_list(session, identity, tenant_id, workspace_id, list_id, key)
    return Response(status_code=204)


@router.post("/email/lists/{list_id}/members")
async def add_members(
    tenant_id: UUID,
    workspace_id: UUID,
    list_id: UUID,
    body: schemas.MemberChange,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await service.change_members(
        session, identity, tenant_id, workspace_id, list_id, body, key, add=True
    )


@router.post("/email/lists/{list_id}/members/remove")
async def remove_members(
    tenant_id: UUID,
    workspace_id: UUID,
    list_id: UUID,
    body: schemas.MemberChange,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await service.change_members(
        session, identity, tenant_id, workspace_id, list_id, body, key, add=False
    )


# ------------------------------------------------------------------ signup forms
@router.post("/email/forms", status_code=201)
async def create_form(
    tenant_id: UUID,
    workspace_id: UUID,
    body: schemas.FormCreate,
    response: Response,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    data, created = await service.create_form(session, identity, tenant_id, workspace_id, body, key)
    _created(response, created)
    return data


@router.get("/email/forms")
async def list_forms(
    tenant_id: UUID, workspace_id: UUID, identity: Identity, session: Session
) -> list[Doc]:
    return await service.list_forms(session, identity, tenant_id, workspace_id)


@router.get("/email/forms/{form_id}")
async def get_form(
    tenant_id: UUID, workspace_id: UUID, form_id: UUID, identity: Identity, session: Session
) -> Doc:
    return await service.get_form(session, identity, tenant_id, workspace_id, form_id)


@router.patch("/email/forms/{form_id}")
async def update_form(
    tenant_id: UUID,
    workspace_id: UUID,
    form_id: UUID,
    body: schemas.FormUpdate,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await service.update_form(session, identity, tenant_id, workspace_id, form_id, body, key)


@router.post("/email/forms/{form_id}/rotate-token")
async def rotate_form_token(
    tenant_id: UUID,
    workspace_id: UUID,
    form_id: UUID,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await service.update_form(
        session, identity, tenant_id, workspace_id, form_id,
        schemas.FormUpdate(), key, rotate_token=True,
    )  # fmt: skip


@router.delete("/email/forms/{form_id}", status_code=204)
async def disable_form(
    tenant_id: UUID,
    workspace_id: UUID,
    form_id: UUID,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Response:
    await service.update_form(
        session, identity, tenant_id, workspace_id, form_id,
        schemas.FormUpdate(status="disabled"), key,
    )  # fmt: skip
    return Response(status_code=204)


# ------------------------------------------------------------------ imports
@router.post("/email/imports", status_code=201)
async def create_import(
    tenant_id: UUID,
    workspace_id: UUID,
    body: schemas.ImportCreate,
    response: Response,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    data, created = await service.import_contacts(
        session, get_settings(), identity, tenant_id, workspace_id, body, key
    )
    _created(response, created)
    return data


@router.get("/email/imports")
async def list_imports(
    tenant_id: UUID, workspace_id: UUID, identity: Identity, session: Session
) -> list[Doc]:
    return await service.list_imports(session, identity, tenant_id, workspace_id)


@router.get("/email/imports/{import_id}")
async def get_import(
    tenant_id: UUID, workspace_id: UUID, import_id: UUID, identity: Identity, session: Session
) -> Doc:
    return await service.get_import(session, identity, tenant_id, workspace_id, import_id)


# ------------------------------------------------------------------ campaigns
@router.post("/email/campaigns", status_code=201)
async def create_campaign(
    tenant_id: UUID,
    workspace_id: UUID,
    body: schemas.CampaignCreate,
    response: Response,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    data, created = await campaigns.create_campaign(
        session, identity, tenant_id, workspace_id, body, key
    )
    _created(response, created)
    return data


@router.get("/email/campaigns")
async def list_campaigns(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: Session,
    status_filter: Annotated[
        str | None,
        Query(alias="status", pattern="^(draft|scheduled|sending|sent|cancelled|failed)$"),
    ] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0, le=100000)] = 0,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
) -> Doc:
    return await campaigns.list_campaigns(
        session, identity, tenant_id, workspace_id, status_filter, limit, offset, cursor
    )


@router.get("/email/campaigns/{campaign_id}")
async def get_campaign(
    tenant_id: UUID, workspace_id: UUID, campaign_id: UUID, identity: Identity, session: Session
) -> Doc:
    return await campaigns.get_campaign(session, identity, tenant_id, workspace_id, campaign_id)


@router.patch("/email/campaigns/{campaign_id}")
async def update_campaign(
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    body: schemas.CampaignUpdate,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await campaigns.update_campaign(
        session, identity, tenant_id, workspace_id, campaign_id, body, key
    )


@router.delete("/email/campaigns/{campaign_id}", status_code=204)
async def delete_campaign(
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Response:
    await campaigns.delete_campaign(session, identity, tenant_id, workspace_id, campaign_id, key)
    return Response(status_code=204)


@router.post("/email/campaigns/{campaign_id}/schedule")
async def schedule_campaign(
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    body: schemas.CampaignSchedule,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await campaigns.schedule_campaign(
        session, get_settings(), identity, tenant_id, workspace_id, campaign_id, body, key
    )


@router.post("/email/campaigns/{campaign_id}/cancel")
async def cancel_campaign(
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await campaigns.cancel_campaign(
        session, identity, tenant_id, workspace_id, campaign_id, key
    )


@router.get("/email/campaigns/{campaign_id}/stats")
async def campaign_stats(
    tenant_id: UUID, workspace_id: UUID, campaign_id: UUID, identity: Identity, session: Session
) -> Doc:
    return await campaigns.campaign_stats(session, identity, tenant_id, workspace_id, campaign_id)


# ------------------------------------------------------------------ leads
@router.post("/leads", status_code=201)
async def create_lead(
    tenant_id: UUID,
    workspace_id: UUID,
    body: schemas.LeadCreate,
    response: Response,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    data, created = await leads.create_lead(session, identity, tenant_id, workspace_id, body, key)
    _created(response, created)
    return data


@router.get("/leads")
async def list_leads(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: Session,
    stage: Annotated[str | None, Query(pattern="^(new|qualified|contacted|won|lost)$")] = None,
    product_id: UUID | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0, le=100000)] = 0,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
) -> Doc:
    return await leads.list_leads(
        session, identity, tenant_id, workspace_id,
        stage=stage, product_id=product_id, limit=limit, offset=offset, cursor=cursor,
    )  # fmt: skip


@router.get("/leads/{lead_id}")
async def get_lead(
    tenant_id: UUID, workspace_id: UUID, lead_id: UUID, identity: Identity, session: Session
) -> Doc:
    return await leads.get_lead(session, identity, tenant_id, workspace_id, lead_id)


@router.patch("/leads/{lead_id}")
async def update_lead(
    tenant_id: UUID,
    workspace_id: UUID,
    lead_id: UUID,
    body: schemas.LeadUpdate,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await leads.update_lead(session, identity, tenant_id, workspace_id, lead_id, body, key)


@router.post("/leads/{lead_id}/stage")
async def change_lead_stage(
    tenant_id: UUID,
    workspace_id: UUID,
    lead_id: UUID,
    body: schemas.LeadStage,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Doc:
    return await leads.update_lead(session, identity, tenant_id, workspace_id, lead_id, body, key)


@router.delete("/leads/{lead_id}", status_code=204)
async def delete_lead(
    tenant_id: UUID,
    workspace_id: UUID,
    lead_id: UUID,
    identity: Identity,
    session: Session,
    key: IdempotencyKey,
) -> Response:
    await leads.delete_lead(session, identity, tenant_id, workspace_id, lead_id, key)
    return Response(status_code=204)
