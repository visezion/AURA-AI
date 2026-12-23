"""Versioned agent profiles. A profile is code: changing behaviour means a new version."""

from dataclasses import dataclass

from app.gateway.contracts import Capability, DataClassification, QualityTarget


@dataclass(frozen=True)
class AgentProfile:
    key: str
    version: int
    purpose: str
    allowed_tools: frozenset[str]
    task_class: str
    capabilities: tuple[Capability, ...]
    data_classification: DataClassification
    max_output_tokens: int
    step_timeout_seconds: float
    max_steps: int
    quality_target: QualityTarget = QualityTarget.STANDARD
    temperature: float = 0.4


PROFILES: dict[str, AgentProfile] = {
    profile.key: profile
    for profile in (
        AgentProfile(
            key="content.writer",
            version=1,
            purpose="Draft grounded marketing content for one product and channel.",
            allowed_tools=frozenset({"product.profile", "knowledge.retrieve"}),
            task_class="content_generation",
            capabilities=(Capability.TEXT, Capability.JSON_OUTPUT),
            data_classification=DataClassification.INTERNAL,
            max_output_tokens=3000,
            step_timeout_seconds=180.0,
            max_steps=12,
        ),
        AgentProfile(
            key="marketing.director",
            version=1,
            purpose="Propose a campaign strategy (messages, themes, cadence) from grounded data.",
            allowed_tools=frozenset(
                {"product.profile", "knowledge.retrieve", "campaign.performance"}
            ),
            task_class="campaign_strategy",
            capabilities=(Capability.TEXT, Capability.JSON_OUTPUT),
            data_classification=DataClassification.INTERNAL,
            max_output_tokens=2000,
            step_timeout_seconds=180.0,
            max_steps=10,
            temperature=0.3,
        ),
        AgentProfile(
            key="content.reviewer",
            version=1,
            purpose="Advisory review of a draft; can only add warnings.",
            allowed_tools=frozenset(),
            task_class="content_review",
            capabilities=(Capability.TEXT, Capability.JSON_OUTPUT),
            data_classification=DataClassification.INTERNAL,
            max_output_tokens=600,
            step_timeout_seconds=120.0,
            max_steps=2,
            quality_target=QualityTarget.ECONOMY,
            temperature=0.0,
        ),
        *(
            AgentProfile(
                key=f"research.{kind}",
                version=1,
                purpose=f"Evidence-linked {kind} research for one product.",
                allowed_tools=frozenset(
                    {"product.profile", "knowledge.retrieve", "research.search"}
                    | (
                        {"research.fetch_competitor", "research.competitors"}
                        if competitor
                        else set()
                    )
                ),
                task_class="research",
                capabilities=(Capability.TEXT, Capability.JSON_OUTPUT),
                data_classification=DataClassification.INTERNAL,
                max_output_tokens=4000,
                step_timeout_seconds=120.0,
                max_steps=16 if competitor else 9,
                temperature=0.2,
            )
            for kind, competitor in (
                ("market", False),
                ("audience", False),
                ("competitor", True),
                ("seo", False),
            )
        ),
    )
}


def get_profile(key: str) -> AgentProfile | None:
    return PROFILES.get(key)
