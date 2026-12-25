from __future__ import annotations

import asyncio
import email.utils
import importlib.util
import logging
import re
import sys
import time
from collections.abc import Awaitable, Callable, Iterator, Mapping
from typing import TypeVar
from urllib.parse import urlsplit

from pydantic import SecretStr

from .._tracing import add_usage
from ..errors import (
    _DANGLING,
    KEY_SOURCES,
    ExtractionError,
    SelfGraphError,
    SetupError,
    ValidationError,
    _connect_failure,
    error_reason,
    install_command,
    mask_uri,
    redact_uri,
    redact_urls,
    setting_hint,
)
from ..ids import type_name
from ..models import _KNOWN_PROVIDERS, LLM_MAX_TOKENS, LLMConfig, as_input, did_you_mean, suggest_key
from ..protocols import Embedder, LLMClient, Provider, Reranker

__all__ = ["build_embedder", "build_llm_client", "build_provider", "rate_limited", "resolve_llm", "summarize_error"]

LLMArg = LLMConfig | Mapping | LLMClient | str
EmbedderArg = LLMConfig | Mapping | Embedder | str

T = TypeVar("T")

_log = logging.getLogger("selfgraph")

_ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_JSON_MODE_PROVIDERS = frozenset({"gemini", "vertex_ai"})
_ROOT_URL_PROVIDERS = frozenset({"anthropic", "ollama"})
_BUSY = frozenset({429, 503, 529})
_KEY_HINT = f"check the API key, set by {KEY_SOURCES}"
_KEY_VAR = re.compile(r"\b(?!SELFGRAPH_)[A-Z][A-Z0-9_]*_API_KEY\b")
_MISSING_KEY = re.compile(r"missing .*api key|api_key client option must be set|missing credentials", re.IGNORECASE)
_KEY_ENV = {"gemini": "GEMINI_API_KEY or GOOGLE_API_KEY", "google": "GEMINI_API_KEY or GOOGLE_API_KEY"}
_RERAISED = ("API call failed on attempt", "Max retries exceeded")
_SUMMARY_LIMIT = 300
_RETRY_DELAY = 2.0
_RETRY_AFTER_LIMIT = 60.0
_ROUTED_PROVIDERS = _KNOWN_PROVIDERS - {"fireworks", "gateway", "google", "togetherai", "vertex"}
_MISSING_LLM_PACKAGE = "an LLM needs the 'instructor' and 'litellm' packages; {}"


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


def _rejects_forced_tools(model: str) -> bool:
    """Report whether the routed Anthropic model rejects a forced tool_choice.

    @param model (str): the litellm model id, with its provider prefix.
    @return (bool): True when Anthropic rejects forced tools; False for other providers or an unavailable flag.
    """
    try:
        import litellm
        from litellm.llms.anthropic.common_utils import AnthropicModelInfo

        name, provider, *_ = litellm.get_llm_provider(model)
        return provider == "anthropic" and AnthropicModelInfo.forced_tool_use_unsupported(name) is True
    except Exception as exc:  # noqa: BLE001
        _log.debug("could not tell whether %s rejects a forced tool_choice: %s", model, error_reason(exc))
        return False


def _auto_tool_choice(acompletion: Callable[..., Awaitable[T]]) -> Callable[..., Awaitable[T]]:
    """Wrap litellm's acompletion so that a forced tool_choice is sent as "auto".

    litellm makes the same change for these models when drop_params is set, but it logs a warning on each call.

    @param acompletion (Callable[..., Awaitable[T]]): litellm's acompletion function.
    @return (Callable[..., Awaitable[T]]): a function that sends tool_choice "auto" in place of a forced tool.
    """

    async def call(*args: object, **kwargs: object) -> T:
        if isinstance(kwargs.get("tool_choice"), Mapping):
            kwargs["tool_choice"] = "auto"
        return await acompletion(*args, **kwargs)

    return call


def _with_key(acompletion: Callable[..., Awaitable[T]], key: SecretStr) -> Callable[..., Awaitable[T]]:
    """Wrap litellm's acompletion so the API key is added per call, outside the kwargs instructor keeps on its errors.

    @param acompletion (Callable[..., Awaitable[T]]): litellm's acompletion function.
    @param key (SecretStr): the API key.
    @return (Callable[..., Awaitable[T]]): a function that sends the key with each call.
    """

    async def call(*args: object, **kwargs: object) -> T:
        return await acompletion(*args, api_key=key.get_secret_value(), **kwargs)

    return call


def _forget_key(exc: BaseException, key: SecretStr | None) -> None:
    """Mask the API key in the HTTP requests that an error, its retries, cause, and context keep.

    @param exc (BaseException): the raised error.
    @param key (SecretStr | None): the API key.
    @return (None): nothing; the requests are changed in place.
    """
    secret = None if key is None else key.get_secret_value()
    if not secret:
        return
    seen: set[int] = set()
    pending: list[object] = [exc]
    while pending:
        err = pending.pop()
        if not isinstance(err, BaseException) or id(err) in seen:
            continue
        seen.add(id(err))
        attempts = getattr(err, "failed_attempts", None) or []
        pending += [err.__cause__, err.__context__, *(getattr(a, "exception", None) for a in attempts)]
        held = vars(err)
        response = getattr(held.get("response"), "__dict__", {})
        for request in (held.get("request"), held.get("_request"), response.get("_request")):
            headers = getattr(request, "headers", None)
            if headers is None:
                continue
            for name, value in list(headers.items()):
                if secret in value:
                    headers[name] = "***"
            if secret in str(request.url):
                request.url = type(request.url)(str(request.url).replace(secret, "***"))


def _throttled(acompletion: Callable[..., Awaitable[T]], per_minute: int) -> Callable[..., Awaitable[T]]:
    """Wrap litellm's acompletion so that its requests start at most per_minute times a minute.

    @param acompletion (Callable[..., Awaitable[T]]): litellm's acompletion function.
    @param per_minute (int): the most requests to start in a minute.
    @return (Callable[..., Awaitable[T]]): a function that waits for its turn before each request.
    """
    gap = 60 / per_minute
    turn = [0.0]

    async def call(*args: object, **kwargs: object) -> T:
        now = time.monotonic()
        start = turn[0] = max(now, turn[0])
        turn[0] += gap
        if start > now:
            await asyncio.sleep(start - now)
        return await acompletion(*args, **kwargs)

    return call


def _api_base(provider: str, base_url: str | None) -> str | None:
    """The base_url litellm takes: the server root for Anthropic and Ollama, whose paths litellm adds after it.

    @param provider (str): the configured provider.
    @param base_url (str | None): the configured base_url.
    @return (str | None): the base_url without a trailing /v1 for those providers, else unchanged.
    """
    if base_url is None or provider.lower() not in _ROOT_URL_PROVIDERS:
        return base_url
    return base_url.rstrip("/").removesuffix("/v1")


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


def rate_limited(exc: BaseException) -> bool:
    """Report whether the provider rate limited the call or was overloaded: a 429, 503 or 529 reply.

    @param exc (BaseException): the raised error.
    @return (bool): True for such a reply anywhere in the error or the errors behind it.
    """
    return any(getattr(err, "status_code", None) in _BUSY for err in _causes(exc))


def _address(base_url: str | None) -> str:
    """The host and port a base_url connects to, such as 127.0.0.1:11434.

    @param base_url (str | None): the LLM base_url.
    @return (str): the host and port, the host alone when the scheme has no default port, or "" without a host.
    """
    try:
        parts = urlsplit(base_url or "")
        port = parts.port or {"http": 80, "https": 443}.get(parts.scheme.lower())
    except ValueError:
        return ""
    host = parts.hostname or ""
    return f"{host}:{port}" if host and port else host


def summarize_error(exc: BaseException, base_url: str | None = None) -> str:
    """Summarize an error as ``ErrorType: first line``, unwrapping retries, masking a base_url, and capping the length.

    A refused, reset, or unreachable connection is summarized as its root cause and the base_url's host and port.

    @param exc (BaseException): the error.
    @param base_url (str | None): the LLM base_url, whose credentials are masked wherever the provider quotes it.
    @return (str): the one-line summary.
    """
    err = exc
    for err in _causes(exc):
        if not getattr(err, "failed_attempts", None):
            break
    failure = "" if isinstance(err, SelfGraphError) else _connect_failure(err, set())
    if failure:
        return f"{failure} {where}" if (where := _address(base_url)) else failure
    line = next((line.strip() for line in _ANSI.sub("", str(err)).splitlines() if line.strip()), "")
    if not line or _DANGLING.search(line):
        line = _ANSI.sub("", error_reason(err))
    text = redact_urls(redact_uri(f"{type(err).__name__}: {line}", base_url))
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
        if name == "IncompleteOutputException":
            return ExtractionError(
                f"LLM model {config.model!r} stopped at max_tokens {config.max_tokens or LLM_MAX_TOKENS} before "
                f"finishing its reply; raise max_tokens in the LLM config or llm_tasks, or pass "
                f"{setting_hint('llm_max_tokens')}",
                code="invalid_llm_output",
            )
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


def _retry_after(headers: Mapping[str, str]) -> float | None:
    """Read the wait a response asks for from its retry-after-ms or Retry-After header.

    @param headers (Mapping[str, str]): the response headers.
    @return (float | None): the wait in seconds, or None when neither header holds a time.
    """
    if (ms := headers.get("retry-after-ms")) is not None:
        try:
            return float(ms) / 1000
        except ValueError:
            pass
    value = headers.get("retry-after")
    if value is None:
        return None
    try:
        return float(value)
    except ValueError:
        parsed = email.utils.parsedate_tz(value)
        return None if parsed is None else email.utils.mktime_tz(parsed) - time.time()


def _retry_delay(exc: BaseException, attempt: int) -> float | None:
    """Pick the wait before retrying a server 408, a 409, a 429 or a 5xx, honouring the provider's Retry-After.

    @param exc (BaseException): the raised error.
    @param attempt (int): the zero-based number of the attempt that failed.
    @return (float | None): the wait in seconds, or None when the error is not retryable.
    """
    backoff = _RETRY_DELAY * 2**attempt
    for err in _causes(exc):
        status = getattr(err, "status_code", None)
        headers = getattr(err, "litellm_response_headers", None) or getattr(
            getattr(err, "response", None), "headers", None
        )
        if not isinstance(status, int) or not (status in (409, 429) or status >= 500 or (status == 408 and headers)):
            continue
        wait = _retry_after({k.lower(): v for k, v in headers.items()}) if headers else None
        return wait if wait is not None and wait >= 0 and (wait < _RETRY_AFTER_LIMIT or wait < backoff) else backoff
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
        f"unknown LLM provider {provider!r}: use a supported provider, such as "
        f"anthropic, gemini, ollama, or openai{hint}",
        code="invalid_setting",
        field="provider",
    )


def check_llm_config(config: LLMConfig) -> None:
    """Validate the configured provider before building a client.

    @param config (LLMConfig): the LLM settings.
    @return (None): nothing; raises ValidationError on an unknown provider.
    """
    if config.base_url or ("litellm" not in sys.modules and config.provider.lower() in _ROUTED_PROVIDERS):
        return
    try:
        import litellm
    except ImportError:
        _require_provider(config.provider, sorted(_KNOWN_PROVIDERS))
    else:
        _require_provider(config.provider, [str(getattr(p, "value", p)) for p in litellm.provider_list])


class _UnifiedLLMClient:
    def __init__(self, config: LLMConfig) -> None:
        if any(importlib.util.find_spec(name) is None for name in ("instructor", "litellm")):
            raise SetupError(_MISSING_LLM_PACKAGE.format(install_command("llm")), code="missing_package")
        check_llm_config(config)
        self._config = config
        self.concurrency = config.concurrency
        self.max_tokens = config.max_tokens
        self.base_url = config.base_url
        prefixed = config.model.lower().startswith(f"{config.provider.lower()}/")
        self._model = config.model if prefixed else f"{config.provider}/{config.model}"
        self.model_id = self._model
        self._built = None
        self._call_model = self._model
        self._json_schema = False

    def _instructor(self) -> object:
        """Build the client on first use, so commands that never call the LLM do not import instructor or litellm.

        @return (instructor.AsyncInstructor): the instructor client over litellm.
        """
        if self._built is not None:
            return self._built
        try:
            import instructor
            import litellm
            from litellm import acompletion
        except ImportError as exc:  # pragma: no cover
            raise SetupError(_MISSING_LLM_PACKAGE.format(install_command("llm")), code="missing_package") from exc
        litellm.suppress_debug_info = True
        litellm.set_verbose = False
        retry_logger = logging.getLogger("instructor.v2.retry")
        if _drop_reraised not in retry_logger.filters:
            retry_logger.addFilter(_drop_reraised)
        family = self._model.split("/", 1)[0].lower()
        mode = instructor.Mode.JSON if family in _JSON_MODE_PROVIDERS else instructor.Mode.TOOLS
        routed = {str(getattr(p, "value", p)) for p in litellm.provider_list}
        if self._config.base_url is not None and family not in routed:
            self._call_model = f"hosted_vllm/{self._model.split('/', 1)[1]}"
            mode = instructor.Mode.JSON_SCHEMA
        elif self._config.base_url is not None and family == "openai":
            mode = instructor.Mode.JSON_SCHEMA
        if mode is instructor.Mode.TOOLS and _rejects_forced_tools(self._model):
            acompletion = _auto_tool_choice(acompletion)
        if self._config.api_key is not None:
            acompletion = _with_key(acompletion, self._config.api_key)
        if self._config.requests_per_minute is not None:
            acompletion = _throttled(acompletion, self._config.requests_per_minute)
        self._json_schema = mode is instructor.Mode.JSON_SCHEMA
        self._built = instructor.from_litellm(acompletion, mode=mode)
        return self._built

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
        kwargs = {
            "max_retries": self._config.max_retries,
            "num_retries": 0,
            "drop_params": True,
            "max_tokens": self._config.max_tokens or LLM_MAX_TOKENS,
        }
        if _sends_temperature(self._model):
            kwargs["temperature"] = self._config.temperature
        if self._config.base_url is not None:
            kwargs["api_base"] = _api_base(self._config.provider, self._config.base_url)
        if self._config.timeout is not None:
            kwargs["timeout"] = self._config.timeout
        if self._config.extra_headers:
            kwargs["extra_headers"] = self._config.extra_headers
        if self._config.extra_body:
            kwargs["extra_body"] = self._config.extra_body
        client = self._instructor()
        if self._json_schema:
            kwargs["strict"] = False
        for attempt in range(self._config.max_retries + 1):
            try:
                result, completion = await client.chat.completions.create_with_completion(
                    model=self._call_model, messages=messages, response_model=output, **kwargs
                )
            except Exception as exc:
                _forget_key(exc, self._config.api_key)
                fatal = _fatal(exc, self._config, self._model)
                if fatal is not None:
                    raise fatal from exc
                if attempt == self._config.max_retries or (delay := _retry_delay(exc, attempt)) is None:
                    raise
                await asyncio.sleep(delay)
                continue
            usage = getattr(completion, "usage", None)
            add_usage(getattr(usage, "prompt_tokens", None), getattr(usage, "completion_tokens", None))
            return result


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
        self.model = config.model

    async def embed(self, texts: list[str]) -> list[list[float]]:
        """Embed a batch of texts.

        @param texts (list[str]): the input texts.
        @return (list[list[float]]): the vectors in input order.
        """
        try:
            from litellm import aembedding
        except ImportError as exc:
            raise ExtractionError(
                f"embeddings need the optional LLM dependencies; {install_command('llm')}",
                code="missing_package",
            ) from exc
        config = self._config
        key = None if config.api_key is None else config.api_key.get_secret_value()
        prefix = f"{config.provider}/"
        model = config.model if config.model.lower().startswith(prefix.lower()) else f"{prefix}{config.model}"
        try:
            response = await aembedding(
                model=model,
                input=texts,
                api_key=key,
                api_base=_api_base(config.provider, config.base_url),
                timeout=config.timeout,
            )
            return [item["embedding"] for item in sorted(response.data, key=lambda item: item["index"])]
        except Exception as exc:  # noqa: BLE001
            _forget_key(exc, config.api_key)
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


def with_max_tokens(client: LLMClient, limit: int | None, field: str) -> LLMClient:
    """Give a client built from LLM settings another max_tokens.

    @param client (LLMClient): the client.
    @param limit (int | None): the output token limit, or None to keep the client's own.
    @param field (str): the setting that asks for the limit, for the error.
    @return (LLMClient): the client with that limit; raises ValidationError for a client object SelfGraph did not build.
    """
    if limit is None or getattr(client, "max_tokens", None) == limit:
        return client
    if not isinstance(client, _UnifiedLLMClient):
        raise ValidationError(
            f"{field} needs a model given as provider/model or LLM settings, not a client object",
            code="invalid_setting",
            field=field,
        )
    return _UnifiedLLMClient(client._config.model_copy(update={"max_tokens": limit}))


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
