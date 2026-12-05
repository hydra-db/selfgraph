from __future__ import annotations

from collections.abc import Mapping
from typing import TypedDict

from ..errors import ValidationError, needs_llm
from ..protocols import LLMClient
from ..tiers import clamp
from .base import EmbedderArg, LLMArg, resolve_llm

__all__ = ["LLMTasks", "LLMTask", "EmbeddingTask"]

PASSES = ("entities", "relations", "preferences", "decisions")


class LLMTask(TypedDict, total=False):
    enabled: bool
    model: LLMArg | None


class EmbeddingTask(TypedDict, total=False):
    enabled: bool
    model: EmbedderArg | None


class LLMTasks(TypedDict, total=False):
    entities: LLMTask
    relations: LLMTask
    preferences: LLMTask
    decisions: LLMTask
    resolution: LLMTask
    contradiction: LLMTask
    seeds: EmbeddingTask
    rerank: EmbeddingTask


def check_llm_tasks(tasks: LLMTasks | None) -> LLMTasks:
    """Validate task names and option shapes.

    @param tasks (LLMTasks | None): task settings.
    @return (LLMTasks): the checked settings.
    """
    if tasks is None:
        return {}
    if not isinstance(tasks, Mapping):
        raise ValidationError("llm_tasks must be an object", code="invalid_setting", field="llm_tasks")
    for name, task in tasks.items():
        if name not in LLMTasks.__annotations__:
            raise ValidationError("llm_tasks contains an unknown task", code="invalid_setting", field="llm_tasks")
        if (
            not isinstance(task, Mapping)
            or task.keys() - {"enabled", "model"}
            or ("enabled" in task and type(task["enabled"]) is not bool)
        ):
            raise ValidationError(
                f"llm_tasks.{name} must be an object with optional enabled (boolean) and model fields",
                code="invalid_setting",
                field=f"llm_tasks.{name}",
            )
    return tasks


def task_tier(name: str, requested: str, enabled: bool | None, cap: str) -> str:
    """Apply the graph and task ceilings.

    @param name (str): the tier ladder.
    @param requested (str): the requested tier.
    @param enabled (bool | None): the task switch.
    @param cap (str): the graph ceiling.
    @return (str): the effective tier.
    """
    if enabled is False and cap == "max":
        cap = "balanced"
    return clamp(name, requested, cap)


def extraction_models(tasks: LLMTasks, fallback: LLMClient | None) -> dict[str, LLMClient | None]:
    """Resolve enabled extraction passes.

    @param tasks (LLMTasks): the task settings.
    @param fallback (LLMClient | None): the graph LLM.
    @return (dict): each pass model, or None for a disabled pass.
    """
    models = {}
    for name in PASSES:
        task = tasks.get(name, {})
        model = None
        if task.get("enabled") is not False:
            override = resolve_llm(task.get("model"))
            model = fallback if override is None else override
            if model is None:
                raise needs_llm("extraction 'llm'")
        models[name] = model
    return models


def resolved_passes(tasks: LLMTasks, fallback: LLMClient | None) -> LLMTasks:
    return {
        name: {"enabled": model is not None, "model": model}
        for name, model in extraction_models(tasks, fallback).items()
    }
