"""Live end-to-end AI pipeline against a REAL Ollama and a live PostgreSQL.

Skipped unless AURA_TEST_ADMIN_DATABASE_URL, AURA_TEST_APP_DATABASE_URL, AURA_TEST_OLLAMA_URL
and AURA_TEST_OLLAMA_MODEL are set. Optional: AURA_TEST_OLLAMA_EMBED_MODEL (768-dimension
embedding model, e.g. nomic-embed-text) and AURA_TEST_SEARXNG_URL (enables the research step).

Run it on the deployment host (or any machine that can reach Ollama) to prove that the
gateway, agents, knowledge, content workflow and campaign cycle work with a real model.
Small CPU models are slow: allow several minutes. Assertions are on structure and on the
security/audit/metering guarantees, never on exact wording.
"""

import os

import pytest
from ai_pipeline_support import ADMIN_DATABASE_URL, APP_DATABASE_URL, Endpoint, run_pipeline

OLLAMA_URL = os.getenv("AURA_TEST_OLLAMA_URL")
OLLAMA_MODEL = os.getenv("AURA_TEST_OLLAMA_MODEL")

pytestmark = pytest.mark.skipif(
    not (ADMIN_DATABASE_URL and APP_DATABASE_URL and OLLAMA_URL and OLLAMA_MODEL),
    reason="needs AURA_TEST_*_DATABASE_URL, AURA_TEST_OLLAMA_URL and AURA_TEST_OLLAMA_MODEL",
)


@pytest.mark.asyncio
async def test_real_ollama_drives_the_whole_agent_pipeline(monkeypatch: pytest.MonkeyPatch) -> None:
    assert OLLAMA_URL and OLLAMA_MODEL
    await run_pipeline(
        Endpoint(
            url=OLLAMA_URL.rstrip("/"),
            chat_model=OLLAMA_MODEL,
            embed_model=os.getenv("AURA_TEST_OLLAMA_EMBED_MODEL") or None,
            searxng_url=os.getenv("AURA_TEST_SEARXNG_URL") or None,
        ),
        monkeypatch,
    )
