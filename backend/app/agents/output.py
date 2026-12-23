"""Conform model JSON to an agent's strict output model before validation.

Small local models follow the requested shape most of the time but drift in harmless ways:
extra keys (``"hashtags"``), or a nested list hoisted to the top level. Validation stays strict
(types, lengths, counts, evidence ids are all still checked); this only removes keys the model
does not define, recursively, so a cosmetic slip does not discard an otherwise valid draft.
Nothing is invented: missing required fields still fail validation.
"""

from __future__ import annotations

import types
import typing
from typing import Any

from pydantic import BaseModel


def _model_of(annotation: Any) -> type[BaseModel] | None:
    """The BaseModel inside ``Model``, ``list[Model]`` or ``Model | None`` annotations."""
    if isinstance(annotation, type) and issubclass(annotation, BaseModel):
        return annotation
    origin = typing.get_origin(annotation)
    if origin in (list, tuple, typing.Union, types.UnionType):
        for arg in typing.get_args(annotation):
            found = _model_of(arg)
            if found is not None:
                return found
    return None


def conform(raw: Any, model: type[BaseModel]) -> Any:
    """Recursively drop keys ``model`` does not declare; leave everything else untouched."""
    if not isinstance(raw, dict):
        return raw
    out: dict[str, Any] = {}
    for name, field in model.model_fields.items():
        key = field.alias or name
        if key not in raw:
            continue
        value = raw[key]
        inner = _model_of(field.annotation)
        if inner is not None:
            if isinstance(value, list):
                value = [conform(item, inner) for item in value]
            elif isinstance(value, dict):
                value = conform(value, inner)
        out[key] = value
    return out


def schema_for(model: type[BaseModel]) -> dict[str, Any]:
    """JSON Schema for constrained decoding (Ollama ``format``)."""
    return model.model_json_schema()
