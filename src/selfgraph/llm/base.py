from __future__ import annotations

import logging
import re
from collections.abc import Iterator, Mapping
from typing import TypeVar

from ..errors import (
    _DANGLING,
    KEY_SOURCES,
    ExtractionError,
    SetupError,
    ValidationError,
    error_reason,
    mask_uri,
    redact_uri,
    setting_hint,
)
from ..ids import type_name
from ..models import _KNOWN_PROVIDERS, LLMConfig, as_input, did_you_mean, suggest_key
from ..protocols import Embedder, LLMClient, Provider, Reranker

__all__ = ["build_embedder", "build_llm_client", "build_provider", "resolve_llm", "summarize_error"]

LLMArg = LLMConfig | Mapping | LLMClient | str
EmbedderArg = LLMConfig | Mapping | Embedder | str

T = TypeVar("T")

_ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_JSON_MODE_PROVIDERS = frozenset({"gemini", "vertex_ai"})
_KEY_HINT = f"check the API key, set by {KEY_SOURCES}"
_KEY_VAR = re.compile(r"\b(?!SELFGRAPH_)[A-Z][A-Z0-9_]*_API_KEY\b")
_MISSING_KEY = re.compile(r"missing .*api key|api_key client option must be set|missing credentials", re.IGNORECASE)
_KEY_ENV = {"gemini": "GEMINI_API_KEY or GOOGLE_API_KEY", "google": "GEMINI_API_KEY or GOOGLE_API_KEY"}
_RERAISED = ("API call failed on attempt", "Max retries exceeded")
_SUMMARY_LIMIT = 300


def _drop_reraised(record: logging.LogRecord) -> bool:
    """Drop instructor's error logs for failures SelfGraph re-raises or reports as warnings.

    @param record (logging.LogRecord): the log record.
    @return (bool): False to drop the record.
    """
    return not str(record.msg).startswith(_RERAISED)


def _sends_temperature(model: str) -> bool:
    """Report whether to send a temperature; Gemini models get none, as their sampling parameters are deprecated.

    @param model (str): the litellm model id.
    @return (bool): False for any Gemini model.
    """
    return "gemini" not in model.lower()


def _causes(exc: BaseException) -> Iterator[BaseException]:
    """Yield an error, the last attempt of a retry wrapper, and its cause chain.

    @param exc (BaseException): the raised error.
    @return (Iterator[BaseException]): the error and the errors behind it.
    """
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        yield current
        attempts = getattr(current, "failed_attempts", None) or []
        last = getattr(attempts[-1], "exception", None) if attempts else None
        current = last if isinstance(last, BaseException) else current.__cause__


def summarize_error(exc: BaseException, base_url: str | None = None) -> str:
    """Summarize an error as ``ErrorType: first line``, unwrapping retries, masking a base_url, and capping the length.

    @param exc (BaseException): the error.
    @param base_url (str | None): the LLM base_url, whose credentials are masked wherever the provider quotes it.
    @return (str): the one-line summary.
    """
    err = exc
    for err in _causes(exc):
        if not getattr(err, "failed_attempts", None):
            break
    line = next((line.strip() for line in _ANSI.sub("", str(err)).splitlines() if line.strip()), "")
    if not line or _DANGLING.search(line):
        line = _ANSI.sub("", error_reason(err))
    text = redact_uri(f"{type(err).__name__}: {line}", base_url)
    return text if len(text) <= _SUMMARY_LIMIT else text[: _SUMMARY_LIMIT - 3] + "..."


def _fatal(exc: BaseException, config: LLMConfig, model: str) -> ExtractionError | None:
    """Map an error no retry can fix (missing or bad key, denied access, unknown model, no structured output).

    @param exc (BaseException): the raised error.
    @param config (LLMConfig): the LLM settings, for the message.
    @param model (str): the litellm model id, for the message.
    @return (ExtractionError | None): the error to raise, or None when the call may succeed on retry or another chunk.
    """
    provider = config.provider
    for err in _causes(exc):
        name = type(err).__name__
        status = getattr(err, "status_code", None)
        text = str(err)
        if _MISSING_KEY.search(text):
            var = _KEY_ENV.get(provider.lower()) or (found.group(0) if (found := _KEY_VAR.search(text)) else None)
            own = f"the provider's {var} variable" if var else "the provider's own key variable"
            return ExtractionError(
                f"no API key for LLM provider {provider}: pass {KEY_SOURCES}, or set {own}", code="llm_auth_failed"
            )
        if name == "AuthenticationError" or status == 401:
            return ExtractionError(
                f"LLM authentication failed for provider {provider}: {_KEY_HINT}", code="llm_auth_failed"
            )
        if name == "PermissionDeniedError" or status == 403:
            return ExtractionError(
                f"LLM access denied for provider {provider} and model {config.model!r}: {_KEY_HINT}",
                code="llm_auth_failed",
            )
        if name == "NotFoundError" or status == 404 or "LLM Provider NOT provided" in text:
            where = f" at {mask_uri(config.base_url)}" if config.base_url else ""
            return ExtractionError(
                f"LLM model {config.model!r} was not found for provider {provider}{where}: "
                f"check {setting_hint('llm_model')} and the provider",
                code="llm_model_not_found",
            )
        if "MALFORMED_FUNCTION_CALL" in text or "No tool calls or function call found" in text:
            return ExtractionError(
                f"LLM model {model!r} did not return structured output; try another model for extraction",
                code="invalid_llm_output",
            )
    return None


def _require_provider(provider: str, known: list[str]) -> None:
    """Reject a provider litellm does not route to, suggesting the closest known one.

    @param provider (str): the configured provider.
    @param known (list[str]): the litellm provider names.
    @return (None): nothing; raises ValidationError on an unknown provider.
    """
    name = provider.lower()
    if name in known:
        return
    hint = did_you_mean(suggest_key(name, sorted(known), 1 if len(name) < 5 else 2))
    raise ValidationError(
        f"unknown LLM provider {provider!r}: use a supported provider{hint}",
        code="invalid_setting",
        field="provider",
    )


def check_llm_config(config: LLMConfig) -> None:
    """Validate the configured provider before building a client.

    @param config (LLMConfig): the LLM settings.
    @return (None): nothing; raises ValidationError on an unknown provider.
    """
    if config.base_url:
        return
    try:
        import litellm
    except ImportError:
        _require_provider(config.provider, sorted(_KNOWN_PROVIDERS))
    else:
        _require_provider(config.provider, [str(getattr(p, "value", p)) for p in litellm.provider_list])


class _UnifiedLLMClient:
    def __init__(self, config: LLMConfig) -> None:
        try:
            import instructor
            import litellm
            from litellm import acompletion
        except ImportError as exc:  # pragma: no cover
            raise SetupError(
                "an LLM needs the 'instructor' and 'litellm' packages; pip install \"selfgraph[llm]\"",
                code="missing_package",
            ) from exc
        check_llm_config(config)
        litellm.suppress_debug_info = True
        litellm.set_verbose = False
        retry_logger = logging.getLogger("instructor.v2.retry")
        if _drop_reraised not in retry_logger.filters:
            retry_logger.addFilter(_drop_reraised)
        self._config = config
        self.concurrency = config.concurrency
        self.base_url = config.base_url
        prefixed = config.model.lower().startswith(f"{config.provider.lower()}/")
        self._model = config.model if prefixed else f"{config.provider}/{config.model}"
        family = self._model.split("/", 1)[0].lower()
        mode = instructor.Mode.JSON if family in _JSON_MODE_PROVIDERS else instructor.Mode.TOOLS
        self._client = instructor.from_litellm(acompletion, mode=mode)

    async def generate(self, *, system: str, user: str, output: type[T]) -> T:
        """Call the model and parse its reply into the requested type.

        @param system (str): the system prompt.
        @param user (str): the user prompt.
        @param output (type[T]): the pydantic type to parse the reply into.
        @return (T): the parsed structured output.
        """
        messages = []
        if system:
            messages.append({"role": "system", "content": system})
        messages.append({"role": "user", "content": user})
        kwargs = {"max_retries": self._config.max_retries, "drop_params": True}
        if _sends_temperature(self._model):
            kwargs["temperature"] = self._config.temperature
        if self._config.api_key is not None:
            kwargs["api_key"] = self._config.api_key
        if self._config.base_url is not None:
            kwargs["api_base"] = self._config.base_url
        if self._config.timeout is not None:
            kwargs["timeout"] = self._config.timeout
        try:
            return await self._client.chat.completions.create(
                model=self._model, messages=messages, response_model=output, **kwargs
            )
        except Exception as exc:
            fatal = _fatal(exc, self._config, self._model)
            if fatal is not None:
                raise fatal from exc
            raise


def model_shorthand(value: str) -> LLMConfig:
    """Parse a provider/model shorthand.

    @param value (str): the shorthand.
    @return (LLMConfig): the provider and model settings.
    """
    provider, _, model = value.partition("/")
    if not provider or not model or any(c.isspace() for c in value) or "://" in value:
        raise ValidationError("model shorthand must look like provider/model", code="invalid_setting", field="model")
    return LLMConfig(provider=provider, model=value)


class _LibraryEmbedder:
    def __init__(self, config: LLMConfig) -> None:
        self._config = config

    async def embed(self, texts: list[str]) -> list[list[float]]:
        """Embed a batch of texts.

        @param texts (list[str]): the input texts.
        @return (list[list[float]]): the vectors in input order.
        """
        try:
            from litellm import aembedding
        except ImportError as exc:
            raise ExtractionError(
                'embeddings need the optional LLM dependencies; pip install "selfgraph[llm]"',
                code="missing_package",
            ) from exc
        config = self._config
        prefix = f"{config.provider}/"
        model = config.model if config.model.lower().startswith(prefix.lower()) else f"{prefix}{config.model}"
        try:
            response = await aembedding(
                model=model, input=texts, api_key=config.api_key, api_base=config.base_url, timeout=config.timeout
            )
            return [item["embedding"] for item in sorted(response.data, key=lambda item: item["index"])]
        except Exception as exc:  # noqa: BLE001
            raise _fatal(exc, config, model) or ExtractionError(
                f"embedding failed: {summarize_error(exc, config.base_url)}"
            ) from None


def build_embedder(model: EmbedderArg) -> Embedder:
    """Build an embedder using the optional LLM library.

    @param model (EmbedderArg): an embedder, configuration, or shorthand.
    @return (Embedder): the resolved embedder.
    """
    if callable(getattr(model, "embed", None)):
        return model
    if isinstance(model, str):
        model = model_shorthand(model)
    elif not isinstance(model, LLMConfig) and (
        not isinstance(model, Mapping) or not ("provider" in model or "model" in model)
    ):
        raise ValidationError(f"embedder must have an embed method, got {type_name(model)}")
    config = as_input(LLMConfig, model, "llm config")
    if config is None:
        raise ValidationError("embedder needs a model", code="invalid_setting", field="model")
    check_llm_config(config)
    return _LibraryEmbedder(config)


def build_llm_client(config: LLMConfig | str) -> LLMClient:
    """Build a unified LLM client that routes to any provider through litellm.

    @param config (LLMConfig | str): the provider, model, and connection settings.
    @return (LLMClient): the client.
    """
    return _UnifiedLLMClient(model_shorthand(config) if isinstance(config, str) else config)


class _ProviderAdapter:
    def __init__(self, llm: LLMClient, embedder: Embedder, reranker: Reranker) -> None:
        self.generate = llm.generate
        self.embed = embedder.embed
        self.rerank = reranker.score
        self.base_url = getattr(llm, "base_url", None)
        self.concurrency = getattr(llm, "concurrency", None)


def build_provider(llm: LLMConfig | LLMClient, embedder: Embedder, reranker: Reranker) -> Provider:
    """Adapt a configured generation client and existing retrieval clients into one provider.

    @param llm (LLMConfig | LLMClient): the generation settings or client.
    @param embedder (Embedder): the embedding client.
    @param reranker (Reranker): the relevance scorer.
    @return (Provider): the provider that delegates each capability.
    """
    client = build_llm_client(llm) if isinstance(llm, LLMConfig) else llm
    return _ProviderAdapter(client, embedder, reranker)


def resolve_llm(llm: LLMArg | None) -> LLMClient | None:
    """Normalise the llm argument to an LLMClient or None.

    @param llm (LLMArg | None): a model shorthand, an LLMConfig, a mapping of its fields, or an object with
        an async ``generate(system=, user=, output=)`` method.
    @return (LLMClient | None): the resolved client, or None.
    """
    if llm is None:
        return None
    if isinstance(llm, (LLMConfig, str)):
        return build_llm_client(llm)
    if callable(getattr(llm, "generate", None)):
        return llm
    if isinstance(llm, Mapping) and ("provider" in llm or "model" in llm):
        return build_llm_client(as_input(LLMConfig, llm, "llm config"))
    raise ValidationError(
        "llm must be an LLMConfig (provider, model, api_key, base_url, timeout), a mapping of those fields, or an "
        f"LLMClient with an async generate(system=, user=, output=) method; got {type_name(llm)}"
    )
