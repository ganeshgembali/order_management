import math
import os
from functools import lru_cache
from pathlib import Path

from dotenv import load_dotenv
from sie_sdk import SIEClient
from sie_sdk.encoding import dense_embedding

load_dotenv(Path(__file__).with_name(".env"))

EXPECTED_EMBEDDING_DIMENSIONS = 1024


def _required_setting(name: str) -> str:
    value = os.getenv(name)
    if not value or not value.strip():
        raise RuntimeError(f"Missing required SIE setting: {name}")
    return value.strip()


def _timeout_setting() -> float:
    value = os.getenv("SIE_TIMEOUT_SECONDS", "25")
    try:
        timeout = float(value)
    except ValueError as error:
        raise RuntimeError("SIE_TIMEOUT_SECONDS must be a positive number.") from error
    if not math.isfinite(timeout) or timeout <= 0 or timeout > 300:
        raise RuntimeError("SIE_TIMEOUT_SECONDS must be greater than 0 and at most 300.")
    return timeout


@lru_cache(maxsize=1)
def get_sie_client() -> SIEClient:
    timeout = _timeout_setting()
    return SIEClient(
        base_url=_required_setting("SIE_BASE_URL"),
        api_key=_required_setting("SIE_API_KEY"),
        timeout_s=timeout,
        connect_timeout_s=min(timeout, 5),
        read_timeout_s=timeout,
    )


def generate_text(prompt: str, max_completion_tokens: int = 256) -> str:
    if not prompt.strip():
        raise ValueError("Prompt must not be empty")
    if max_completion_tokens < 1:
        raise ValueError("max_completion_tokens must be positive")

    response = get_sie_client().chat_completions(
        model=_required_setting("SIE_LLM_MODEL"),
        messages=[{"role": "user", "content": prompt}],
        max_completion_tokens=max_completion_tokens,
        read_timeout_s=_timeout_setting(),
    )
    choices = response.get("choices", [])
    if not choices:
        raise RuntimeError("SIE returned no completion choices")

    content = choices[0].get("message", {}).get("content")
    if not isinstance(content, str) or not content.strip():
        raise RuntimeError("SIE returned no text content")
    return content.strip()


def embed_text(text: str) -> list[float]:
    if not text.strip():
        raise ValueError("Text to embed must not be empty")

    result = get_sie_client().encode(
        model=_required_setting("SIE_EMBEDDING_MODEL"),
        items={"text": text},
        output_types=["dense"],
    )
    embedding = dense_embedding(result)
    if len(embedding) != EXPECTED_EMBEDDING_DIMENSIONS:
        raise RuntimeError(
            "Expected a dense embedding with "
            f"{EXPECTED_EMBEDDING_DIMENSIONS} dimensions; received {len(embedding)}"
        )
    return embedding


def close_sie_client() -> None:
    if not get_sie_client.cache_info().currsize:
        return
    try:
        get_sie_client().close()
    finally:
        get_sie_client.cache_clear()
