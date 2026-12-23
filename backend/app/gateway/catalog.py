"""Versioned provider preset catalog ("pick, paste key, test, done").

Static data only: presets never carry credentials and the router never trusts them. They
prefill the console's add-provider form and supply model limits for discovered model ids.
Model ids, context windows and output limits are suggestions taken from public provider
documentation at the time of ``CATALOG_VERSION``; "Discover models" is authoritative for ids.
A preset with ``verified=False`` has a request shape inferred from documentation that has not
been exercised against the live service by the maintainers; the console labels it.
"""

from collections.abc import Sequence
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.gateway.contracts import BillingMode, Capability, Locality, ModelSpec

CATALOG_VERSION = "2026.12-1"

AuthStyle = Literal["bearer", "x-api-key", "api-key", "none"]

# Connector settings the application accepts per provider (non-secret, short strings).
ALLOWED_SETTINGS: dict[str, frozenset[str] | None] = {
    "auth_style": frozenset({"bearer", "api-key", "none"}),
    "url_style": frozenset({"standard", "azure_deployments"}),
    "api_version": None,
    "max_tokens_param": frozenset({"max_tokens", "max_completion_tokens"}),
    "no_temperature_prefixes": None,
    "health_mode": frozenset({"models", "chat_probe"}),
    "probe_model": None,
    "anthropic_version": None,
}
MAX_SETTING_VALUE = 120

_T = Capability.TEXT
_S = Capability.STREAMING
_J = Capability.JSON_OUTPUT
_TL = Capability.TOOLS
_E = Capability.EMBEDDINGS
CHAT = (_T, _S, _J)
CHAT_TOOLS = (_T, _S, _J, _TL)


class PresetModel(BaseModel):
    model_config = ConfigDict(frozen=True)

    id: str
    display_name: str
    context_tokens: int
    max_output_tokens: int | None = None
    capabilities: tuple[Capability, ...] = CHAT
    vision: bool = False

    def to_spec(self) -> ModelSpec:
        return ModelSpec(
            id=self.id,
            context_tokens=self.context_tokens,
            max_output_tokens=self.max_output_tokens,
            capabilities=self.capabilities,
        )


class UrlParam(BaseModel):
    model_config = ConfigDict(frozen=True)

    key: str
    label: str
    placeholder: str = ""


class ProviderPreset(BaseModel):
    model_config = ConfigDict(frozen=True)

    key: str = Field(pattern=r"^[a-z0-9_]+$", max_length=40)
    display_name: str
    description: str
    category: Literal["cloud", "local", "custom"]
    connector_type: str
    base_url: str
    base_url_template: str | None = None
    url_params: tuple[UrlParam, ...] = ()
    base_url_editable: bool = False
    auth_style: AuthStyle = "bearer"
    requires_api_key: bool = True
    key_hint: str = ""
    billing_mode: BillingMode = BillingMode.PAY_AS_YOU_GO
    locality: Locality = Locality.REMOTE
    billing_configurable: bool = True
    locality_configurable: bool = False
    settings: dict[str, str] = Field(default_factory=dict)
    models: tuple[PresetModel, ...] = ()
    models_editable: bool = False
    supports_discovery: bool = True
    docs_url: str = ""
    verified: bool = True
    notes: str = ""
    available: bool = True
    unavailable_reason: str | None = None


class ProviderCatalog(BaseModel):
    version: str
    presets: tuple[ProviderPreset, ...]


def _p(**kwargs) -> ProviderPreset:
    return ProviderPreset(**kwargs)


_OPENAI_NO_TEMP = "o1,o3,o4,gpt-5"

PRESETS: tuple[ProviderPreset, ...] = (
    _p(
        key="anthropic",
        display_name="Anthropic Claude",
        description="Claude models through the native Messages API (API key billing).",
        category="cloud",
        connector_type="anthropic",
        base_url="https://api.anthropic.com",
        auth_style="x-api-key",
        key_hint="sk-ant-...",
        docs_url="https://docs.anthropic.com/en/api/messages",
        notes="Uses an Anthropic API key. A Claude.ai subscription is not an API key.",
        models=(
            PresetModel(
                id="claude-sonnet-4-5",
                display_name="Claude Sonnet 4.5",
                context_tokens=200_000,
                max_output_tokens=64_000,
                capabilities=CHAT_TOOLS,
                vision=True,
            ),
            PresetModel(
                id="claude-haiku-4-5",
                display_name="Claude Haiku 4.5",
                context_tokens=200_000,
                max_output_tokens=64_000,
                capabilities=CHAT_TOOLS,
                vision=True,
            ),
            PresetModel(
                id="claude-opus-4-1",
                display_name="Claude Opus 4.1",
                context_tokens=200_000,
                max_output_tokens=32_000,
                capabilities=CHAT_TOOLS,
                vision=True,
            ),
        ),
    ),
    _p(
        key="openai",
        display_name="OpenAI",
        description="GPT models and embeddings through the OpenAI API.",
        category="cloud",
        connector_type="openai_compatible",
        base_url="https://api.openai.com/v1",
        key_hint="sk-...",
        docs_url="https://platform.openai.com/docs/api-reference/chat",
        settings={
            "max_tokens_param": "max_completion_tokens",
            "no_temperature_prefixes": _OPENAI_NO_TEMP,
        },
        models=(
            PresetModel(
                id="gpt-4.1",
                display_name="GPT-4.1",
                context_tokens=1_047_576,
                max_output_tokens=32_768,
                capabilities=CHAT_TOOLS,
                vision=True,
            ),
            PresetModel(
                id="gpt-4.1-mini",
                display_name="GPT-4.1 mini",
                context_tokens=1_047_576,
                max_output_tokens=32_768,
                capabilities=CHAT_TOOLS,
                vision=True,
            ),
            PresetModel(
                id="gpt-4o",
                display_name="GPT-4o",
                context_tokens=128_000,
                max_output_tokens=16_384,
                capabilities=CHAT_TOOLS,
                vision=True,
            ),
            PresetModel(
                id="gpt-4o-mini",
                display_name="GPT-4o mini",
                context_tokens=128_000,
                max_output_tokens=16_384,
                capabilities=CHAT_TOOLS,
                vision=True,
            ),
            PresetModel(
                id="text-embedding-3-small",
                display_name="Embedding 3 small",
                context_tokens=8_191,
                capabilities=(_E,),
            ),
            PresetModel(
                id="text-embedding-3-large",
                display_name="Embedding 3 large",
                context_tokens=8_191,
                capabilities=(_E,),
            ),
        ),
    ),
    _p(
        key="gemini",
        display_name="Google Gemini",
        description="Gemini through Google's OpenAI-compatible endpoint (Google AI Studio key).",
        category="cloud",
        connector_type="openai_compatible",
        base_url="https://generativelanguage.googleapis.com/v1beta/openai",
        key_hint="AIza...",
        docs_url="https://ai.google.dev/gemini-api/docs/openai",
        models=(
            PresetModel(
                id="gemini-2.5-pro",
                display_name="Gemini 2.5 Pro",
                context_tokens=1_048_576,
                max_output_tokens=65_536,
                capabilities=CHAT_TOOLS,
                vision=True,
            ),
            PresetModel(
                id="gemini-2.5-flash",
                display_name="Gemini 2.5 Flash",
                context_tokens=1_048_576,
                max_output_tokens=65_536,
                capabilities=CHAT_TOOLS,
                vision=True,
            ),
            PresetModel(
                id="gemini-2.5-flash-lite",
                display_name="Gemini 2.5 Flash-Lite",
                context_tokens=1_048_576,
                max_output_tokens=65_536,
                capabilities=CHAT_TOOLS,
                vision=True,
            ),
            PresetModel(
                id="gemini-embedding-001",
                display_name="Gemini embedding",
                context_tokens=2_048,
                capabilities=(_E,),
            ),
        ),
    ),
    _p(
        key="mistral",
        display_name="Mistral AI",
        description="Mistral models through the La Plateforme API.",
        category="cloud",
        connector_type="openai_compatible",
        base_url="https://api.mistral.ai/v1",
        docs_url="https://docs.mistral.ai/api/",
        models=(
            PresetModel(
                id="mistral-large-latest",
                display_name="Mistral Large",
                context_tokens=128_000,
                capabilities=CHAT_TOOLS,
            ),
            PresetModel(
                id="mistral-small-latest",
                display_name="Mistral Small",
                context_tokens=128_000,
                capabilities=CHAT_TOOLS,
            ),
            PresetModel(
                id="mistral-embed",
                display_name="Mistral embed",
                context_tokens=8_192,
                capabilities=(_E,),
            ),
        ),
    ),
    _p(
        key="groq",
        display_name="Groq",
        description="Fast open-weight models on Groq's inference cloud.",
        category="cloud",
        connector_type="openai_compatible",
        base_url="https://api.groq.com/openai/v1",
        key_hint="gsk_...",
        docs_url="https://console.groq.com/docs/openai",
        models=(
            PresetModel(
                id="llama-3.3-70b-versatile",
                display_name="Llama 3.3 70B",
                context_tokens=131_072,
                max_output_tokens=32_768,
                capabilities=CHAT_TOOLS,
            ),
            PresetModel(
                id="llama-3.1-8b-instant",
                display_name="Llama 3.1 8B",
                context_tokens=131_072,
                max_output_tokens=131_072,
                capabilities=CHAT_TOOLS,
            ),
        ),
    ),
    _p(
        key="deepseek",
        display_name="DeepSeek",
        description="DeepSeek chat and reasoning models.",
        category="cloud",
        connector_type="openai_compatible",
        base_url="https://api.deepseek.com/v1",
        key_hint="sk-...",
        docs_url="https://api-docs.deepseek.com/",
        models=(
            PresetModel(
                id="deepseek-chat",
                display_name="DeepSeek Chat",
                context_tokens=128_000,
                max_output_tokens=8_192,
                capabilities=CHAT_TOOLS,
            ),
            PresetModel(
                id="deepseek-reasoner",
                display_name="DeepSeek Reasoner",
                context_tokens=128_000,
                max_output_tokens=64_000,
                capabilities=CHAT,
            ),
        ),
    ),
    _p(
        key="xai",
        display_name="xAI Grok",
        description="Grok models through the xAI API.",
        category="cloud",
        connector_type="openai_compatible",
        base_url="https://api.x.ai/v1",
        key_hint="xai-...",
        docs_url="https://docs.x.ai/docs",
        verified=False,
        notes="Model limits are unconfirmed; run Discover models and review the limits.",
        models=(
            PresetModel(
                id="grok-4",
                display_name="Grok 4",
                context_tokens=256_000,
                capabilities=CHAT_TOOLS,
                vision=True,
            ),
            PresetModel(
                id="grok-3-mini",
                display_name="Grok 3 mini",
                context_tokens=131_072,
                capabilities=CHAT_TOOLS,
            ),
        ),
    ),
    _p(
        key="openrouter",
        display_name="OpenRouter",
        description="One key for many hosted models. Discovery returns limits and prices.",
        category="cloud",
        connector_type="openai_compatible",
        base_url="https://openrouter.ai/api/v1",
        key_hint="sk-or-...",
        docs_url="https://openrouter.ai/docs/api-reference/overview",
        notes="Free-tier ':free' models are still treated as paid for zero-cost mode.",
        models=(),
    ),
    _p(
        key="together",
        display_name="Together AI",
        description="Open-weight models on Together's inference cloud.",
        category="cloud",
        connector_type="openai_compatible",
        base_url="https://api.together.xyz/v1",
        docs_url="https://docs.together.ai/docs/openai-api-compatibility",
        models=(
            PresetModel(
                id="meta-llama/Llama-3.3-70B-Instruct-Turbo",
                display_name="Llama 3.3 70B Turbo",
                context_tokens=131_072,
                capabilities=CHAT_TOOLS,
            ),
            PresetModel(
                id="Qwen/Qwen2.5-72B-Instruct-Turbo",
                display_name="Qwen 2.5 72B Turbo",
                context_tokens=32_768,
                capabilities=CHAT_TOOLS,
            ),
        ),
    ),
    _p(
        key="fireworks",
        display_name="Fireworks AI",
        description="Open-weight models on Fireworks' inference cloud.",
        category="cloud",
        connector_type="openai_compatible",
        base_url="https://api.fireworks.ai/inference/v1",
        key_hint="fw_...",
        docs_url="https://docs.fireworks.ai/tools-sdks/openai-compatibility",
        models=(
            PresetModel(
                id="accounts/fireworks/models/llama-v3p3-70b-instruct",
                display_name="Llama 3.3 70B Instruct",
                context_tokens=131_072,
                capabilities=CHAT_TOOLS,
            ),
        ),
    ),
    _p(
        key="perplexity",
        display_name="Perplexity",
        description="Search-grounded Sonar models.",
        category="cloud",
        connector_type="openai_compatible",
        base_url="https://api.perplexity.ai",
        key_hint="pplx-...",
        docs_url="https://docs.perplexity.ai/api-reference/chat-completions",
        settings={"health_mode": "chat_probe", "probe_model": "sonar"},
        supports_discovery=False,
        verified=False,
        notes=(
            "Perplexity has no models endpoint, so Test connection sends a one-token request "
            "(a fraction of a cent). JSON mode is not advertised."
        ),
        models=(
            PresetModel(
                id="sonar", display_name="Sonar", context_tokens=128_000, capabilities=(_T, _S)
            ),
            PresetModel(
                id="sonar-pro",
                display_name="Sonar Pro",
                context_tokens=200_000,
                capabilities=(_T, _S),
            ),
        ),
    ),
    _p(
        key="azure_openai",
        display_name="Azure OpenAI",
        description="OpenAI models deployed in your Azure resource (api-key auth, deployments).",
        category="cloud",
        connector_type="openai_compatible",
        base_url="",
        base_url_template="https://{resource}.openai.azure.com/openai",
        url_params=(UrlParam(key="resource", label="Azure resource name", placeholder="my-aoai"),),
        auth_style="api-key",
        docs_url="https://learn.microsoft.com/azure/ai-services/openai/reference",
        settings={
            "auth_style": "api-key",
            "url_style": "azure_deployments",
            "api_version": "2024-10-21",
            "max_tokens_param": "max_completion_tokens",
            "no_temperature_prefixes": _OPENAI_NO_TEMP,
        },
        models_editable=True,
        supports_discovery=False,
        verified=False,
        notes=(
            "Add each deployment name as a model (the deployment name is the model id). "
            "Request shape follows the documented api-version 2024-10-21 and has not been "
            "exercised against a live Azure resource."
        ),
        models=(
            PresetModel(
                id="gpt-4o",
                display_name="Deployment named gpt-4o",
                context_tokens=128_000,
                max_output_tokens=16_384,
                capabilities=CHAT_TOOLS,
            ),
        ),
    ),
    _p(
        key="ollama",
        display_name="Ollama",
        description="Run open models on your own hardware. No per-token cost.",
        category="local",
        connector_type="ollama",
        base_url="http://localhost:11434",
        base_url_editable=True,
        auth_style="none",
        requires_api_key=False,
        billing_mode=BillingMode.LOCAL_NO_INCREMENTAL_COST,
        locality=Locality.LOCAL,
        billing_configurable=False,
        docs_url="https://github.com/ollama/ollama/blob/main/docs/api.md",
        notes="Use the compose service name (for example http://ollama:11434) inside Docker.",
        models=(),
    ),
    _p(
        key="lm_studio",
        display_name="LM Studio",
        description="LM Studio's local OpenAI-compatible server.",
        category="local",
        connector_type="openai_compatible",
        base_url="http://localhost:1234/v1",
        base_url_editable=True,
        auth_style="none",
        requires_api_key=False,
        billing_mode=BillingMode.LOCAL_NO_INCREMENTAL_COST,
        locality=Locality.LOCAL,
        billing_configurable=False,
        settings={"auth_style": "none"},
        docs_url="https://lmstudio.ai/docs/app/api/endpoints/openai",
        verified=False,
        models_editable=True,
    ),
    _p(
        key="vllm",
        display_name="vLLM",
        description="Self-hosted vLLM OpenAI-compatible server.",
        category="local",
        connector_type="openai_compatible",
        base_url="http://localhost:8000/v1",
        base_url_editable=True,
        requires_api_key=False,
        key_hint="optional --api-key value",
        billing_mode=BillingMode.LOCAL_NO_INCREMENTAL_COST,
        locality=Locality.LOCAL,
        billing_configurable=False,
        docs_url="https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html",
        verified=False,
        models_editable=True,
    ),
    _p(
        key="custom_openai",
        display_name="Any OpenAI-compatible URL",
        description="Any server that implements /chat/completions (and optionally /models).",
        category="custom",
        connector_type="openai_compatible",
        base_url="https://",
        base_url_editable=True,
        requires_api_key=False,
        key_hint="optional",
        billing_mode=BillingMode.UNKNOWN,
        locality_configurable=True,
        docs_url="https://platform.openai.com/docs/api-reference/chat",
        notes=(
            "Billing defaults to unknown, which strict zero-cost mode blocks. Set it to what "
            "you actually pay."
        ),
        models_editable=True,
    ),
)

_BY_KEY = {p.key: p for p in PRESETS}


def get_preset(key: str | None) -> ProviderPreset | None:
    return _BY_KEY.get(key) if key else None


# Compose service names whose presets should point at the bundled container instead of localhost.
_BUNDLED_LOCAL_URLS = {"ollama": "http://ollama:11434"}


def build_catalog(
    *, private_hosts_allowed: bool, internal_hosts: Sequence[str] = ()
) -> ProviderCatalog:
    """Return the catalog with deployment-dependent availability resolved.

    When the deployment bundles a local runtime (its service name is an allowed internal
    host, as in the self-hosted compose overlay), that preset defaults to the container URL:
    "localhost" inside the backend container is the backend itself, not the runtime.
    """
    presets = []
    for preset in PRESETS:
        bundled = _BUNDLED_LOCAL_URLS.get(preset.key)
        if bundled and preset.key in internal_hosts:
            preset = preset.model_copy(update={"base_url": bundled})
        if preset.category in {"local"} and not private_hosts_allowed:
            preset = preset.model_copy(
                update={
                    "available": False,
                    "unavailable_reason": (
                        "Private and loopback hosts are disabled in this deployment."
                    ),
                }
            )
        presets.append(preset)
    return ProviderCatalog(version=CATALOG_VERSION, presets=tuple(presets))


def preset_model_for(preset_key: str | None, model_id: str) -> PresetModel | None:
    """Best preset model for a discovered id: exact match, else longest id prefix match."""
    preset = get_preset(preset_key)
    if preset is None:
        return None
    exact = next((m for m in preset.models if m.id == model_id), None)
    if exact is not None:
        return exact
    prefixed = [m for m in preset.models if model_id.startswith(m.id) or m.id.startswith(model_id)]
    return max(prefixed, key=lambda m: len(m.id), default=None)


def validate_settings(settings: dict[str, str]) -> dict[str, str]:
    """Allow-list connector settings so a tenant cannot smuggle arbitrary request options."""
    cleaned: dict[str, str] = {}
    for key, value in settings.items():
        if key not in ALLOWED_SETTINGS:
            raise ValueError(f"unknown_setting:{key}")
        allowed = ALLOWED_SETTINGS[key]
        text = str(value).strip()
        if not text or len(text) > MAX_SETTING_VALUE or any(ord(c) < 32 for c in text):
            raise ValueError(f"invalid_setting_value:{key}")
        if allowed is not None and text not in allowed:
            raise ValueError(f"invalid_setting_value:{key}")
        cleaned[key] = text
    return cleaned
