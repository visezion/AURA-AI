"""In-process HTTP server that speaks Ollama's real wire format on 127.0.0.1.

It is a protocol fixture, not a model: it validates every request body against what Ollama
accepts (field names and types, installed models, chat vs embedding models) and answers
``/api/tags``, ``/api/chat`` (non-streaming JSON and streaming NDJSON), ``/api/generate`` and
``/api/embed`` with the documented response shapes. Replies are chosen from the agent system
prompt so the AURA pipeline can run deterministically end to end with a real TCP/HTTP hop.
"""

import asyncio
import json
import re
from dataclasses import dataclass, field
from typing import Any

from app.gateway.connectors.fake import _hashed_vector

CHAT_FIELDS = {"model", "messages", "stream", "options", "format", "keep_alive", "tools", "think"}
GENERATE_FIELDS = {"model", "prompt", "system", "stream", "options", "format", "keep_alive"}
EMBED_FIELDS = {"model", "input", "truncate", "options", "keep_alive", "dimensions"}
OPTION_FIELDS = {"temperature", "num_predict", "num_ctx", "top_p", "top_k", "seed", "stop"}
CHUNK_ID = re.compile(r"chunk_id=([0-9a-fA-F-]{36})")
EMBED_DIMENSIONS = 768


@dataclass
class Recorded:
    path: str
    body: dict[str, Any]


@dataclass
class FakeOllama:
    chat_model: str = "llama3.2:3b"
    embed_model: str = "nomic-embed-text:latest"
    # Per-model "<arch>.context_length" served by /api/show (the connector caps it at 16K).
    context_lengths: dict[str, int] = field(default_factory=dict)
    requests: list[Recorded] = field(default_factory=list)
    schemas_seen: list[dict] = field(default_factory=list)
    _server: asyncio.AbstractServer | None = None
    base_url: str = ""

    async def start(self) -> str:
        self._server = await asyncio.start_server(self._handle, "127.0.0.1", 0)
        port = self._server.sockets[0].getsockname()[1]
        self.base_url = f"http://127.0.0.1:{port}"
        return self.base_url

    async def stop(self) -> None:
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()

    # ------------------------------------------------------------------ HTTP plumbing
    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            head = await reader.readuntil(b"\r\n\r\n")
            lines = head.decode("latin-1").split("\r\n")
            method, path, _ = lines[0].split(" ", 2)
            headers = {
                k.lower(): v.strip()
                for k, v in (line.split(":", 1) for line in lines[1:] if ":" in line)
            }
            body = await reader.readexactly(int(headers.get("content-length", "0")))
            status, payload, stream = self._dispatch(method, path.split("?")[0], body)
            if stream:
                writer.write(
                    f"HTTP/1.1 {status} OK\r\nContent-Type: application/x-ndjson\r\n"
                    "Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n".encode()
                )
                for line in payload:
                    data = (json.dumps(line) + "\n").encode()
                    writer.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")
                    await writer.drain()
                writer.write(b"0\r\n\r\n")
            else:
                data = json.dumps(payload).encode()
                writer.write(
                    f"HTTP/1.1 {status} X\r\nContent-Type: application/json\r\n"
                    f"Content-Length: {len(data)}\r\nConnection: close\r\n\r\n".encode()
                    + data
                )
            await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            writer.close()

    def _dispatch(self, method: str, path: str, raw: bytes) -> tuple[int, Any, bool]:
        if path == "/api/tags" and method == "GET":
            return 200, {"models": [self._tag(self.chat_model), self._tag(self.embed_model)]}, False
        if method != "POST":
            return 405, {"error": "method not allowed"}, False
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            return 400, {"error": "invalid JSON"}, False
        if not isinstance(body, dict):
            return 400, {"error": "invalid JSON"}, False
        self.requests.append(Recorded(path, body))
        handler = {
            "/api/chat": self._chat,
            "/api/generate": self._generate,
            "/api/embed": self._embed,
            "/api/show": self._show,
        }.get(path)
        if handler is None:
            return 404, {"error": "404 page not found"}, False
        return handler(body)

    @staticmethod
    def _tag(name: str) -> dict[str, Any]:
        return {
            "name": name,
            "model": name,
            "modified_at": "2026-01-01T00:00:00Z",
            "size": 1234567,
            "digest": "sha256:" + "0" * 64,
            "details": {"format": "gguf", "family": "llama", "parameter_size": "3B"},
        }

    # ------------------------------------------------------------------ validation
    def _check_model(self, body: dict[str, Any], *, embedding: bool) -> tuple[int, Any] | None:
        model = body.get("model")
        if not isinstance(model, str) or not model:
            return 400, {"error": "model is required"}
        if model not in (self.chat_model, self.embed_model):
            return 404, {"error": f'model "{model}" not found, try pulling it first'}
        if embedding != (model == self.embed_model):
            what = "embedding" if embedding else "chat"
            return 400, {"error": f'"{model}" does not support {what}'}
        options = body.get("options", {})
        if not isinstance(options, dict) or set(options) - OPTION_FIELDS:
            return 400, {"error": "invalid options"}
        if "stream" in body and not isinstance(body["stream"], bool):
            return 400, {"error": "invalid stream"}
        fmt = body.get("format")
        # Real Ollama accepts "json" or a JSON Schema object (structured outputs).
        if not (fmt in (None, "json") or (isinstance(fmt, dict) and fmt.get("type") == "object")):
            return 400, {"error": "invalid format"}
        if isinstance(fmt, dict):
            self.schemas_seen.append(fmt)
        return None

    # ------------------------------------------------------------------ endpoints
    def _chat(self, body: dict[str, Any]) -> tuple[int, Any, bool]:
        if set(body) - CHAT_FIELDS:
            return 400, {"error": "unknown field"}, False
        if (failure := self._check_model(body, embedding=False)) is not None:
            return (*failure, False)
        messages = body.get("messages")
        if not isinstance(messages, list) or not messages:
            return 400, {"error": "messages must be a non-empty list"}, False
        for message in messages:
            if (
                not isinstance(message, dict)
                or message.get("role") not in {"system", "user", "assistant"}
                or not isinstance(message.get("content"), str)
            ):
                return 400, {"error": "invalid message"}, False
        text = self._reply(messages, json_mode=body.get("format") is not None)
        prompt_tokens = sum(len(m["content"]) for m in messages) // 4 + 1
        done = {
            "model": body["model"],
            "created_at": "2026-01-01T00:00:00Z",
            "done": True,
            "done_reason": "stop",
            "total_duration": 1,
            "prompt_eval_count": prompt_tokens,
            "eval_count": max(1, len(text) // 4),
        }
        if body.get("stream", True):  # Ollama streams unless told otherwise
            words = text.split(" ")
            events: list[dict[str, Any]] = [
                {
                    "model": body["model"],
                    "created_at": "2026-01-01T00:00:00Z",
                    "message": {"role": "assistant", "content": word + " "},
                    "done": False,
                }
                for word in words[:-1]
            ]
            events.append({**done, "message": {"role": "assistant", "content": words[-1]}})
            return 200, events, True
        return 200, {**done, "message": {"role": "assistant", "content": text}}, False

    def _show(self, body: dict[str, Any]) -> tuple[int, Any, bool]:
        model = body.get("model")
        if model not in (self.chat_model, self.embed_model):
            return 404, {"error": f'model "{model}" not found'}, False
        length = self.context_lengths.get(model)
        info = {"general.architecture": "llama"}
        if length is not None:
            info["llama.context_length"] = length
        return 200, {"model_info": info, "details": {"family": "llama"}}, False

    def _generate(self, body: dict[str, Any]) -> tuple[int, Any, bool]:
        if set(body) - GENERATE_FIELDS:
            return 400, {"error": "unknown field"}, False
        if (failure := self._check_model(body, embedding=False)) is not None:
            return (*failure, False)
        if not isinstance(body.get("prompt"), str):
            return 400, {"error": "prompt must be a string"}, False
        text = self._reply(
            [{"role": "user", "content": body["prompt"]}], json_mode=body.get("format") == "json"
        )
        done = {
            "model": body["model"],
            "created_at": "2026-01-01T00:00:00Z",
            "done": True,
            "done_reason": "stop",
            "prompt_eval_count": len(body["prompt"]) // 4 + 1,
            "eval_count": max(1, len(text) // 4),
        }
        if body.get("stream", True):
            return 200, [{**done, "done": False, "response": text}, {**done, "response": ""}], True
        return 200, {**done, "response": text}, False

    def _embed(self, body: dict[str, Any]) -> tuple[int, Any, bool]:
        if set(body) - EMBED_FIELDS:
            return 400, {"error": "unknown field"}, False
        if (failure := self._check_model(body, embedding=True)) is not None:
            return (*failure, False)
        value = body.get("input")
        inputs = [value] if isinstance(value, str) else value
        if (
            not isinstance(inputs, list)
            or not inputs
            or not all(isinstance(i, str) for i in inputs)
        ):
            return 400, {"error": "input must be a string or list of strings"}, False
        return (
            200,
            {
                "model": body["model"],
                "embeddings": [list(_hashed_vector(item)) for item in inputs],
                "total_duration": 1,
                "load_duration": 1,
                "prompt_eval_count": sum(len(i) for i in inputs) // 4 + 1,
            },
            False,
        )

    # ------------------------------------------------------------------ content
    def _reply(self, messages: list[dict[str, str]], *, json_mode: bool) -> str:
        system = next((m["content"] for m in messages if m["role"] == "system"), "")
        user = "\n".join(m["content"] for m in messages if m["role"] == "user")
        if "AURA Content Agent" in system:
            ids = list(dict.fromkeys(CHUNK_ID.findall(user)))[:2]
            goal = re.search(r"Goal: (.*)", user)
            lead = (goal.group(1)[:100] + ": ") if goal else ""
            return json.dumps(
                {
                    "items": [
                        {
                            "title": "Plan once, publish everywhere",
                            "body": lead
                            + (
                                "AURA Scheduler keeps every channel in sync from a single "
                                "calendar, so launches never slip. Plan it once and let the "
                                "team approve before anything goes out. #marketing"
                            ),
                            "claims": [
                                {
                                    "text": "AURA Scheduler keeps every channel in sync "
                                    "from a single calendar",
                                    "evidence_chunk_ids": ids,
                                }
                            ],
                        }
                    ]
                }
            )
        if "AURA Marketing Director" in system:
            return json.dumps(
                {
                    "key_messages": ["One calendar for every channel", "Human approval first"],
                    "themes": [
                        {"name": "Product basics", "rationale": "Explain the single calendar"},
                        {"name": "Trust", "rationale": "Show the approval step"},
                    ],
                    "cadence": {"mastodon": 3},
                    "data_assessment": {"sufficient": False, "notes": "No metrics yet."},
                }
            )
        if "review a marketing draft" in system:
            return json.dumps({"concerns": []})
        return json.dumps({"ok": True}) if json_mode else "ok"
