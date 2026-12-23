"""Request bodies for the email API (responses are plain JSON documents, see docs/EMAIL.md)."""

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

Purpose = Literal["newsletter", "product_updates"]
Stage = Literal["new", "qualified", "contacted", "won", "lost"]
Text = Annotated[str, Field(min_length=1, max_length=200)]


class Strict(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")


class SmtpSettings(Strict):
    host: str = Field(min_length=1, max_length=253)
    port: int = Field(ge=1, le=65535)
    security: Literal["starttls", "ssl", "none"] = "starttls"
    username: str | None = Field(default=None, max_length=200)
    password: str | None = Field(default=None, min_length=1, max_length=500)


class EmailSettingsUpdate(Strict):
    sender_name: str = Field(min_length=1, max_length=100)
    sender_email: str = Field(min_length=3, max_length=254)
    reply_to: str | None = Field(default=None, max_length=254)
    postal_address: str = Field(min_length=10, max_length=500)
    smtp: SmtpSettings
    tracking_enabled: bool = False


class TestSend(Strict):
    to_email: str = Field(min_length=3, max_length=254)


class ListCreate(Strict):
    name: str = Field(min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=500)
    purpose: Purpose = "newsletter"


class ListUpdate(Strict):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=500)


class MemberChange(Strict):
    contact_ids: list[UUID] = Field(min_length=1, max_length=500)


class FormCreate(Strict):
    name: str = Field(min_length=1, max_length=120)
    list_id: UUID
    product_id: UUID | None = None
    purpose: Purpose = "newsletter"
    consent_texts: dict[Annotated[str, Field(min_length=1, max_length=40)], str] = Field(
        min_length=1, max_length=20
    )
    current_consent_version: str = Field(min_length=1, max_length=40)
    allowed_origins: list[Annotated[str, Field(max_length=300)]] = Field(
        default_factory=list, max_length=20
    )

    @field_validator("consent_texts")
    @classmethod
    def texts_not_empty(cls, value: dict[str, str]) -> dict[str, str]:
        if any(not text.strip() or len(text) > 2000 for text in value.values()):
            raise ValueError("consent texts must be 1-2000 characters")
        return value


class FormUpdate(Strict):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    consent_texts: dict[str, str] | None = Field(default=None, max_length=20)
    current_consent_version: str | None = Field(default=None, max_length=40)
    allowed_origins: list[Annotated[str, Field(max_length=300)]] | None = Field(
        default=None, max_length=20
    )
    status: Literal["active", "disabled"] | None = None


class ImportCreate(Strict):
    list_id: UUID
    purpose: Purpose = "newsletter"
    csv_text: str = Field(min_length=3, max_length=2_000_000)
    attested: bool
    attestation_text: str = Field(min_length=40, max_length=2000)
    require_double_opt_in: bool = True


class CampaignCreate(Strict):
    name: str = Field(min_length=1, max_length=160)
    subject: str = Field(min_length=1, max_length=200)
    preheader: str | None = Field(default=None, max_length=200)
    list_id: UUID
    body_text: str | None = Field(default=None, min_length=1, max_length=100_000)
    content_asset_id: UUID | None = None


class CampaignUpdate(Strict):
    version: int = Field(ge=1)
    name: str | None = Field(default=None, min_length=1, max_length=160)
    subject: str | None = Field(default=None, min_length=1, max_length=200)
    preheader: str | None = Field(default=None, max_length=200)
    list_id: UUID | None = None
    body_text: str | None = Field(default=None, min_length=1, max_length=100_000)


class CampaignSchedule(Strict):
    version: int = Field(ge=1)
    scheduled_at: datetime | None = None


class LeadCreate(Strict):
    contact_id: UUID
    product_id: UUID | None = None
    notes: str | None = Field(default=None, max_length=5000)
    owner_user_id: UUID | None = None


class LeadUpdate(Strict):
    version: int = Field(ge=1)
    notes: str | None = Field(default=None, max_length=5000)
    owner_user_id: UUID | None = None


class LeadStage(Strict):
    version: int = Field(ge=1)
    stage: Stage


class SubscribeRequest(Strict):
    email: str = Field(min_length=3, max_length=254)
    name: str | None = Field(default=None, max_length=200)
    consent_text_version: str = Field(min_length=1, max_length=40)


class WebhookEvent(BaseModel):
    type: Literal["delivered", "bounce", "complaint", "open", "click"]
    provider_message_id: str = Field(min_length=1, max_length=300)
    occurred_at: datetime | None = None


class WebhookBatch(BaseModel):
    events: list[WebhookEvent] = Field(min_length=1, max_length=100)
