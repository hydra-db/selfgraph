import asyncio
import errno
import re
from dataclasses import replace
from functools import partial

import pytest
from helpers import run

from selfgraph import LLMConfig, SelfGraph, ValidationError
from selfgraph._ops import _require_text
from selfgraph.errors import error_reason, surface_hint
from selfgraph.extraction import chunking
from selfgraph.extraction.chunking import _chunk_by_chars, chunk_text, count_tokens
from selfgraph.extraction.extractor import LLMExtractor, _EntitiesOut, _EntityOut
from selfgraph.llm.base import _fatal, _require_provider, _sends_temperature, resolve_llm, summarize_error
from selfgraph.models import ParsedDocument
from selfgraph.runtime import GraphSettings, _build_llm, check_settings, settings_from_env
from selfgraph.stores.falkordb import FalkorDBStore


class AuthenticationError(Exception):
    status_code = 401


class NotFoundError(Exception):
    status_code = 404


class _Attempt:
    def __init__(self, exception: Exception) -> None:
        self.exception = exception


class InstructorRetryException(Exception):
    def __init__(self, last: Exception) -> None:
        super().__init__("<failed_attempts>\n<generation number=1>")
        self.failed_attempts = [_Attempt(last)]


def test_non_retryable_errors_map_to_one_clear_message():
    config = LLMConfig(provider="gemini", model="gemini-3-flash-preview", base_url="http://x")
    auth = _fatal(AuthenticationError('{\n "error": "API key not valid"\n}'), config, "gemini/gemini-3-flash-preview")
    assert str(auth) == (
        "LLM authentication failed for provider gemini: check the API key, set by "
        "api_key in the llm config (or SELFGRAPH_LLM_API_KEY)"
    )
    missing = _fatal(InstructorRetryException(NotFoundError("404")), config, "gemini/x")
    assert "was not found for provider gemini at http://x" in str(missing)
    malformed = _fatal(ValueError("No tool calls or function call found in response"), config, "gemini/x")
    assert "did not return structured output" in str(malformed)
    missing_key = _fatal(RuntimeError("litellm.APIConnectionError: Missing Gemini API key."), config, "gemini/x")
    assert str(missing_key) == (
        "no API key for LLM provider gemini: pass api_key in the llm config (or SELFGRAPH_LLM_API_KEY), "
        "or set the provider's GEMINI_API_KEY or GOOGLE_API_KEY variable"
    )
    openai_key = RuntimeError(
        "The api_key client option must be set either by passing api_key to the client or by setting the "
        "OPENAI_API_KEY environment variable"
    )
    assert str(_fatal(openai_key, LLMConfig(provider="openai", model="gpt-4o-mini"), "openai/gpt-4o-mini")) == (
        "no API key for LLM provider openai: pass api_key in the llm config (or SELFGRAPH_LLM_API_KEY), "
        "or set the provider's OPENAI_API_KEY variable"
    )
    credentials = RuntimeError(
        "litellm.InternalServerError: InternalServerError: OpenAIException - Missing credentials. Please pass an "
        "`api_key`, `workload_identity`, `admin_api_key`, or set the `OPENAI_API_KEY` environment variable."
    )
    openai = LLMConfig(provider="openai", model="gpt-4o-mini")
    assert surface_hint(str(_fatal(credentials, openai, "openai/gpt-4o-mini"))) == (
        "no API key for LLM provider openai: pass --llm-api-key (or SELFGRAPH_LLM_API_KEY), "
        "or set the provider's OPENAI_API_KEY variable"
    )
    assert _fatal(RuntimeError("rate limited"), config, "gemini/x") is None


def test_llm_model_not_found_masks_base_url_credentials():
    config = LLMConfig(provider="openai", model="gpt-x", base_url="https://proxyuser:hunter2@llm.example/v1")
    err = _fatal(NotFoundError("not found"), config, "openai/gpt-x")
    text = str(err)
    assert "hunter2" not in text and "proxyuser" not in text
    assert "was not found for provider openai at https://***@llm.example/v1" in text


def test_llm_error_text_matches_the_typescript_sdk_exactly():
    config = LLMConfig(provider="openai", model="m", base_url="http://127.0.0.1:9")

    class Forbidden(Exception):
        status_code = 403

    class Missing(Exception):
        status_code = 404

    assert str(_fatal(Forbidden("no"), config, "openai/m")) == (
        "LLM access denied for provider openai and model 'm': check the API key, set by "
        "api_key in the llm config (or SELFGRAPH_LLM_API_KEY)"
    )
    assert str(_fatal(Missing("no"), config, "openai/m")) == (
        "LLM model 'm' was not found for provider openai at http://127.0.0.1:9: check the "
        "llm_model option (or SELFGRAPH_LLM_MODEL) and the provider"
    )


def test_summarize_error_masks_a_base_url_the_provider_quotes():
    exc = RuntimeError("APIConnectionError: request to https://u:secret@llm.example/v1/chat failed")
    summary = summarize_error(exc, "https://u:secret@llm.example/v1")
    assert "secret" not in summary and "u:secret@" not in summary
    assert "https://***@llm.example/v1" in summary


def test_llm_config_errors_never_leak_the_api_key_in_a_traceback():
    import traceback

    def tb(exc: BaseException) -> str:
        return "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))

    secret = "sk-" + "s3cr3t"
    missing_model = {"provider": "openai", "api_key": secret}
    with pytest.raises(ValidationError) as caught:
        LLMConfig(**missing_model)
    assert secret not in tb(caught.value)
    bad_key = {"provider": "openai", "model": "m", "api_key": [secret]}
    with pytest.raises(ValidationError) as caught:
        LLMConfig(**bad_key)
    assert secret not in tb(caught.value)
    with pytest.raises(ValidationError) as caught:
        resolve_llm(missing_model)
    assert secret not in tb(caught.value)


def test_errors_are_summarized_to_one_capped_line_and_gemini_gets_no_temperature():
    wrapped = InstructorRetryException(ValueError("\x1b[1mNo tool calls\x1b[0m\nModelResponse(...)"))
    assert summarize_error(wrapped) == "ValueError: No tool calls"
    assert len(summarize_error(RuntimeError("z" * 1000))) == 300
    assert _sends_temperature("openai/gpt-4o")
    assert not _sends_temperature("gemini/gemini-2.5-flash")
    assert not _sends_temperature("gemini/gemini-3-flash-preview")


def test_llm_config_rejects_unknown_shapes_and_keys_and_takes_a_timeout():
    class Chat:
        def chat(self) -> None: ...

    with pytest.raises(ValidationError, match="llm must be an LLMConfig"):
        resolve_llm(Chat())
    with pytest.raises(ValidationError, match="got object"):
        resolve_llm(object())
    with pytest.raises(ValidationError, match="unknown key 'apikey' in llm config; did you mean 'api_key'"):
        LLMConfig(provider="openai", model="gpt-4o-mini", apikey="k")
    with pytest.raises(ValidationError, match="unknown key 'apikey' in llm config"):
        resolve_llm({"provider": "openai", "model": "gpt-4o-mini", "apikey": "k"})
    config = LLMConfig(provider="openai", model="m")
    assert (config.timeout, config.concurrency) == (120, 4)
    with pytest.raises(ValidationError, match="invalid llm config"):
        resolve_llm({"provider": "openai"})
    for fields, message in (
        ({"provider": "openai"}, "invalid llm config: model: field required"),
        ({"provider": "openai", "model": "m", "timeout": -1}, "invalid llm config: timeout: must be > 0"),
        ({"provider": "openai", "model": "m", "concurrency": 0}, "invalid llm config: concurrency: must be >= 1"),
        ({"provider": "anthropic", "model": "gemini/x"}, "provider 'anthropic' conflicts with model prefix 'gemini'"),
    ):
        with pytest.raises(ValidationError) as exc:
            LLMConfig(**fields)
        assert str(exc.value) == message


@pytest.mark.parametrize(
    ("provider", "known", "suggestion"),
    [
        ("nonesuch", ["anthropic", "gemini", "ollama", "openai"], None),
        ("opnai", ["anthropic", "gemini", "ollama", "openai"], "openai"),
        ("nope", ["poe", "openai"], None),
        ("poex", ["poe", "openai"], "poe"),
    ],
)
def test_unknown_llm_provider_suggests_only_within_one_edit(provider, known, suggestion):
    _require_provider("OpenAI", known)
    with pytest.raises(ValidationError, match=f"^unknown LLM provider '{provider}': use a supported provider") as exc:
        _require_provider(provider, known)
    if suggestion is None:
        assert "did you mean" not in str(exc.value)
    else:
        assert str(exc.value).endswith(f"did you mean '{suggestion}'?")


def test_empty_and_wrongly_typed_text_have_distinct_messages():
    with pytest.raises(ValidationError, match="^namespace cannot be empty$"):
        _require_text("namespace", "  ")
    with pytest.raises(ValidationError, match="^namespace must be a string, got number$"):
        _require_text("namespace", 5)


def test_chunk_text_validates_sizes_defaults_the_overlap_and_splits_on_word_boundaries():
    for kwargs in ({"max_tokens": 0}, {"overlap_tokens": -1}, {"max_tokens": 8, "overlap_tokens": 8}):
        with pytest.raises(ValidationError):
            chunk_text("some text", **kwargs)
    text = "alpha beta gamma delta epsilon zeta eta theta iota kappa " * 20
    assert chunk_text(text, max_tokens=16) == chunk_text(text, max_tokens=16, overlap_tokens=4)
    assert chunk_text(text, max_tokens=1)
    long = text * 20
    assert chunk_text(long, max_tokens=400) == chunk_text(long, max_tokens=400, overlap_tokens=64)
    assert chunk_text(long, max_tokens=400) != chunk_text(long, max_tokens=400, overlap_tokens=100)
    chunks = _chunk_by_chars(text, size=40, overlap=12)
    assert len(chunks) > 1
    for chunk in chunks:
        assert chunk.start_offset == 0 or text[chunk.start_offset - 1] == " "
        assert chunk.end_offset == len(text) or text[chunk.end_offset] == " "
        assert len(chunk.text) <= 40


def test_character_chunks_keep_a_word_that_fits_after_leading_whitespace():
    assert [c.text for c in _chunk_by_chars("\nSupercalifragilistic rest", size=20, overlap=0)] == [
        "Supercalifragilistic",
        "rest",
    ]
    assert [c.text for c in _chunk_by_chars(" aaaaaaaa ", size=9, overlap=0)] == ["aaaaaaaa "]
    for text, size in (("\nSupercalifragilistic rest", 20), (" abcdefghij klm", 8), (" aaaaaaaa ", 8)):
        assert all(len(c.text) <= size for c in _chunk_by_chars(text, size=size, overlap=0))


def test_a_tiktoken_that_cannot_load_its_encoding_warns_once_and_falls_back(monkeypatch, caplog):
    tiktoken = pytest.importorskip("tiktoken")

    def offline(name):
        raise ConnectionError("Failed to resolve 'openaipublic.blob.core.windows.net'")

    monkeypatch.setattr(tiktoken, "get_encoding", offline)
    monkeypatch.setattr(chunking, "_ENCODER", None)
    monkeypatch.setattr(chunking, "_ENCODER_READY", False)
    with caplog.at_level("WARNING", logger="selfgraph"):
        assert chunking.count_tokens("hello world, again") == 4
        assert chunking.count_tokens("hello") == 1
    warnings = [r.getMessage() for r in caplog.records if "cl100k_base" in r.getMessage()]
    assert len(warnings) == 1
    assert "Failed to resolve 'openaipublic.blob.core.windows.net'" in warnings[0]


def test_token_chunks_are_exact_slices_when_a_token_splits_a_character():
    text = "भारत एक विशाल देश है। 東京は日本の首都です。 Launch 🚀🎉 day, 👩‍💻 café. " * 12
    for max_tokens, overlap in ((50, 10), (7, 0), (1, 0)):
        chunks = chunk_text(text, max_tokens=max_tokens, overlap_tokens=overlap)
        assert chunks
        for chunk in chunks:
            assert chunk.text == text[chunk.start_offset : chunk.end_offset]
            assert "�" not in chunk.text
        assert chunks[0].start_offset == 0
        assert chunks[-1].end_offset >= len(text.rstrip())
        for a, b in zip(chunks, chunks[1:], strict=False):
            assert not text[a.end_offset : b.start_offset].strip()


def test_token_chunks_end_on_the_token_edge_after_a_literal_replacement_character():
    pytest.importorskip("tiktoken")
    chunks = chunk_text(" \ufffd" * 50, max_tokens=4, overlap_tokens=1)
    assert [c.start_offset for c in chunks] == list(range(0, 97, 6))
    assert [c.text for c in chunks] == [" \ufffd" * 4] * 16 + [" \ufffd" * 2]


def test_a_nel_or_byte_order_mark_counts_and_chunks_as_a_space():
    pytest.importorskip("tiktoken")
    issue = {
        "Line one \x85Line two": (5, [(0, 9), (9, 18)]),
        "End of first file. \ufeffSecond file starts here.": (11, [(0, 12), (12, 19), (19, 38), (38, 44)]),
        " \x85!": (2, [(0, 3)]),
        " \ufeff!": (2, [(0, 3)]),
    }
    for text, (tokens, offsets) in issue.items():
        assert count_tokens(text) == tokens
        chunks = chunk_text(text, max_tokens=3, overlap_tokens=0)
        assert [(c.start_offset, c.end_offset) for c in chunks] == offsets
        assert [c.text for c in chunks] == [text[start:end] for start, end in offsets]
    for text in (
        "\ufeffBOM at the start",
        "after a newline\n\ufeffBOM",
        "NEL\x85without a space",
        "a \x85\x85 b \ufeff c",
    ):
        spaced = text.replace("\x85", " ").replace("\ufeff", " ")
        assert count_tokens(text) == count_tokens(spaced)
        assert chunk_text(text, max_tokens=2, overlap_tokens=0) == [
            replace(c, text=text[c.start_offset : c.end_offset])
            for c in chunk_text(spaced, max_tokens=2, overlap_tokens=0)
        ]


def test_token_chunking_and_counting_read_special_tokens_as_text():
    text = "Models end a sample with <|endoftext|> and fill code with <|fim_prefix|>."
    assert count_tokens(text) > 0
    assert "".join(chunk.text for chunk in chunk_text(text, max_tokens=4, overlap_tokens=0)) == text


def test_error_reasons_fill_empty_messages_and_strip_driver_boilerplate():
    try:
        try:
            raise ConnectionRefusedError(errno.ECONNREFUSED, "Connection refused")
        except OSError as inner:
            raise RuntimeError("Cannot connect to API: ") from inner
    except RuntimeError as exc:
        assert error_reason(exc) == "Cannot connect to API: connection refused"
    assert error_reason(RuntimeError("Socket closed unexpectedly..")) == "Socket closed unexpectedly"
    assert error_reason(RuntimeError("")) == "RuntimeError"
    boilerplate = (
        "Connection Failed. Please ensure that your database is listening on the correct host and port and that you "
        "have enabled encryption if required. Note that the default encryption setting has changed in Neo4j 4.0. "
        "See the docs for more information. Failed to establish encrypted connection"
    )
    assert error_reason(RuntimeError(f"[ConnectionResetError] {boilerplate}")) == (
        "[ConnectionResetError] Failed to establish encrypted connection"
    )
    js = (
        "Failed to connect to server. Please ensure that your database is listening on the correct host and port and "
        "that you have compatible encryption settings both on Neo4j server and driver. Note that the default "
        "encryption setting has changed in Neo4j 4.0. Caused by: socket disconnected"
    )
    assert error_reason(RuntimeError(js)) == "Failed to connect to server. Caused by: socket disconnected"


def test_falkordb_store_rejects_unknown_options():
    pytest.importorskip("falkordb")
    with pytest.raises(ValidationError, match="unknown option 'graphName' for FalkorDBStore; did you mean 'graph'"):
        FalkorDBStore("localhost", 6379, graphName="g")
    FalkorDBStore("localhost", 6379, graph="g", socket_timeout=5)


def test_settings_build_the_llm_config():
    assert _build_llm(GraphSettings(llm_model="gemini/gemini-3.7-flash")).provider == "gemini"
    with pytest.raises(ValidationError, match="provider-prefixed model"):
        _build_llm(GraphSettings(llm_model="gpt-4o-mini"))
    assert _build_llm(GraphSettings(llm_provider="gemini", llm_model="google/x")).model == "google/x"
    assert _build_llm(GraphSettings(llm_provider="openrouter", llm_model="anthropic/claude")).provider == "openrouter"
    assert _build_llm(GraphSettings(llm_provider="openai", llm_model="anthropic/x", llm_base_url="http://h")).model
    assert _build_llm(GraphSettings(llm_provider="openai", llm_model="meta-llama/x")).model == "meta-llama/x"
    defaults = _build_llm(GraphSettings(llm_model="openai/m"))
    assert (defaults.timeout, defaults.concurrency) == (120, 4)
    tuned = _build_llm(GraphSettings(llm_model="openai/m", llm_timeout="30", llm_concurrency=" 7 "))
    assert (tuned.timeout, tuned.concurrency) == (30, 7)
    with pytest.raises(ValidationError, match="llm_timeout must be a positive number of seconds"):
        _build_llm(GraphSettings(llm_model="openai/m", llm_timeout="soon"))


LLM_TIMEOUTS = [("30", 30.0), (" 1.5 ", 1.5), ("+2", 2.0), (".5", 0.5), ("5.", 5.0), ("1e1", 10.0), ("1E+1", 10.0)]
LLM_CONCURRENCIES = [
    ("7", 7),
    (" 7 ", 7),
    ("+7", 7),
    ("007", 7),
    ("9007199254740991", 9007199254740991),
    ("0" * 5000 + "5", 5),
]
BAD_LLM_TIMEOUTS = [
    "1_0",
    "\u0665",
    "\uff15",
    "0x10",
    "0b1",
    "0o7",
    "inf",
    "nan",
    "-5",
    "--5",
    "0",
    "1 0",
    "soon",
    "1e400",
    "1e-400",
]
BAD_LLM_CONCURRENCIES = [
    "++5",
    "+",
    "-1",
    "0",
    "\u0665",
    "\uff15",
    "99999999999999999999",
    "9007199254740992",
    "1_0",
    "5.0",
    "1e3",
    "0x10",
    "x",
]


def test_llm_settings_accept_a_plain_ascii_number_and_integer():
    for value, seconds in LLM_TIMEOUTS:
        settings = GraphSettings(llm_model="openai/m", llm_timeout=value)
        check_settings(settings)
        assert _build_llm(settings).timeout == seconds
    for value, count in LLM_CONCURRENCIES:
        settings = GraphSettings(llm_model="openai/m", llm_concurrency=value)
        check_settings(settings)
        assert _build_llm(settings).concurrency == count


def test_bad_llm_settings_raise_invalid_setting_from_every_entry_point(monkeypatch):
    cases = [("llm_timeout", v) for v in BAD_LLM_TIMEOUTS] + [("llm_concurrency", v) for v in BAD_LLM_CONCURRENCIES]
    for setting, value in cases:
        kind = "a positive number of seconds" if setting == "llm_timeout" else "a positive integer"
        message = f"{setting} must be {kind}, got {value!r}"
        monkeypatch.setenv(f"SELFGRAPH_{setting.upper()}", value)
        for call in (
            partial(check_settings, GraphSettings(**{setting: value})),
            partial(check_settings, settings_from_env()),
            partial(SelfGraph.connect, store="kuzu", **{setting: value}),
        ):
            with pytest.raises(ValidationError) as caught:
                call()
            assert (caught.value.code, caught.value.field, str(caught.value)) == ("invalid_setting", setting, message)
        monkeypatch.delenv(f"SELFGRAPH_{setting.upper()}")


def test_non_text_llm_timeouts_that_are_not_finite_positive_numbers_raise_invalid_setting():
    for value in (True, 10**400, float("nan"), float("inf"), -1.5, 0):
        with pytest.raises(ValidationError) as caught:
            check_settings(GraphSettings(llm_timeout=value))
        assert (caught.value.code, caught.value.field) == ("invalid_setting", "llm_timeout")


def test_a_provider_prefix_conflict_from_settings_names_llm_provider(monkeypatch, capsys):
    from selfgraph import SelfGraph
    from selfgraph.cli import main

    message = (
        "llm_provider 'openai' conflicts with model prefix 'anthropic'; "
        "pass the llm_provider option (or SELFGRAPH_LLM_PROVIDER) matching the model"
    )
    with pytest.raises(ValidationError) as built:
        _build_llm(GraphSettings(llm_provider="openai", llm_model="anthropic/claude"))
    with pytest.raises(ValidationError) as connected:
        SelfGraph.connect(store="kuzu", llm_provider="openai", llm_model="anthropic/claude")
    for exc in (built, connected):
        assert (exc.value.code, exc.value.field, str(exc.value)) == ("invalid_setting", "llm_provider", message)
    monkeypatch.setenv("SELFGRAPH_LLM_PROVIDER", "openai")
    monkeypatch.setenv("SELFGRAPH_LLM_MODEL", "anthropic/claude")
    assert main(["version"]) == 2
    err = capsys.readouterr().err
    assert "pass --llm-provider (or SELFGRAPH_LLM_PROVIDER) matching the model" in err
    assert "field: llm_provider\n" in err
    with pytest.raises(ValidationError) as direct:
        LLMConfig(provider="openai", model="anthropic/claude")
    assert (direct.value.field, str(direct.value)) == (
        "provider",
        "provider 'openai' conflicts with model prefix 'anthropic'",
    )


def test_chunks_extract_concurrently_up_to_the_setting_and_merge_in_order():
    class Gauge:
        def __init__(self, concurrency):
            self.concurrency, self.active, self.peak = concurrency, 0, 0

        async def generate(self, *, system, user, output):
            self.active += 1
            self.peak = max(self.peak, self.active)
            await asyncio.sleep(0.01)
            self.active -= 1
            if output is _EntitiesOut:
                await asyncio.sleep(0.03 if "Chunk0" in user else 0)
                return _EntitiesOut(entities=[_EntityOut(type="Word", name=re.search(r"Chunk\d+", user).group(0))])
            return output()

    text = " ".join(f"Chunk{i} filler words here. " * 300 for i in range(6))
    document = ParsedDocument(text=text, media_type="text/plain")
    orders = []
    for concurrency, peak in ((1, 4), (2, 8)):
        llm = Gauge(concurrency)
        orders.append([e.name for e in run(LLMExtractor(llm).extract(document)).entities])
        assert llm.peak == peak
    assert orders[0] == orders[1] == [f"Chunk{i}" for i in range(6)]


@pytest.mark.parametrize("wrapped", [False, True])
def test_reply_quoting_invalid_api_key_is_not_an_auth_failure(wrapped):
    config = LLMConfig(provider="openai", model="m")
    exc = ValueError('Could not parse model reply: "invalid API key"')
    error = InstructorRetryException(exc) if wrapped else exc
    assert _fatal(error, config, "openai/m") is None
    auth = _fatal(AuthenticationError("unauthorized"), config, "openai/m")
    assert auth.code == "llm_auth_failed"
    assert str(auth) == (
        "LLM authentication failed for provider openai: check the API key, set by "
        "api_key in the llm config (or SELFGRAPH_LLM_API_KEY)"
    )
