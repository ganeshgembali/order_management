import json
import logging
import math
import os
from functools import lru_cache
from pathlib import Path

from dotenv import load_dotenv
from sie_sdk import SIEClient
from sie_sdk.encoding import dense_embedding

load_dotenv(Path(__file__).with_name(".env"))

EXPECTED_EMBEDDING_DIMENSIONS = 1024

usage_logger = logging.getLogger("sie.usage")


def _optional_setting(name: str) -> str | None:
    value = os.getenv(name)
    return value.strip() if value and value.strip() else None


def log_usage(operation: str, model: str, payload) -> dict:
    """Log the SIE request id and metered usage. Never logs inputs or keys."""
    request = payload.get("request") if isinstance(payload, dict) else None
    usage = {
        "operation": operation,
        "model": model,
        "request_id": None,
        "credits": None,
    }
    if isinstance(request, dict):
        usage["request_id"] = request.get("id")
        usage["credits"] = request.get("credits_debited_decimal") or request.get(
            "credits_debited"
        )
    elif isinstance(payload, dict) and isinstance(payload.get("usage"), dict):
        usage["tokens"] = {
            key: payload["usage"].get(key)
            for key in ("prompt_tokens", "completion_tokens", "total_tokens")
        }
        usage["request_id"] = payload.get("id")
    usage_logger.info("sie_usage %s", json.dumps(usage, default=str))
    return usage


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
    log_usage("chat", os.environ.get("SIE_LLM_MODEL", ""), response)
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


def extract_item(model: str, item: dict, *, instruction: str | None = None,
                 options: dict | None = None, operation: str = "extract") -> tuple[dict, dict]:
    """Run one SIE extract call (OCR, speech-to-text). Returns (result, usage)."""
    kwargs = {"provision_timeout_s": _timeout_setting() * 4}
    if instruction:
        kwargs["instruction"] = instruction
    if options:
        kwargs["options"] = options
    result = get_sie_client().extract(model, item, **kwargs)
    if not isinstance(result, dict):
        raise RuntimeError("SIE returned an unexpected extract response")
    usage = log_usage(operation, model, result)
    if result.get("error"):
        code = result["error"].get("code") if isinstance(result["error"], dict) else None
        raise SIEItemError(code)
    return result, usage


# Per-item extract failures that mean "try again later" rather than "bad input".
_RETRYABLE_ITEM_CODES = {"MODEL_LOADING", "RESOURCE_EXHAUSTED", "QUEUE_FULL", "LORA_LOADING", "TIMEOUT", "INTERNAL"}


class SIEItemError(RuntimeError):
    """SIE accepted the request but reported a per-item failure."""

    def __init__(self, code: str | None):
        super().__init__(f"SIE extraction failed ({code or 'error'})")
        self.code = code or "ITEM_ERROR"


def classify_sie_error(error: Exception) -> dict | None:
    """Map an SIE SDK exception to {code, retryable, invalidInput, status}.

    Returns None for exceptions that did not come from SIE. `invalidInput`
    means SIE refused this particular input (for example an audio decode
    failure); retrying the same file will not help.
    """
    from sie_sdk.client import errors as sie_errors

    status = getattr(error, "status_code", None)

    def result(code, retryable, invalid=False):
        return {"code": code, "retryable": retryable, "invalidInput": invalid, "status": status}

    if isinstance(error, SIEItemError):
        retryable = str(error.code).upper() in _RETRYABLE_ITEM_CODES
        return result(f"SIE_ITEM_{str(error.code).upper()}", retryable, not retryable)
    if isinstance(error, sie_errors.RateLimitError):
        return result("SIE_RATE_LIMITED", True)
    if isinstance(error, sie_errors.InsufficientCreditsError):
        return result("SIE_INSUFFICIENT_CREDITS", False)
    if isinstance(error, sie_errors.SpendLimitError):
        return result("SIE_SPEND_LIMIT", False)
    if isinstance(error, sie_errors.AccountInactiveError):
        return result("SIE_ACCOUNT_INACTIVE", False)
    if isinstance(error, sie_errors.RelayUnavailableError):
        return result("SIE_RELAY_UNAVAILABLE", True)
    if isinstance(error, sie_errors.InputTooLongError):
        return result("SIE_INPUT_TOO_LONG", False, True)
    if isinstance(error, sie_errors.RequestError):
        if status in (401, 403):
            return result("SIE_AUTH_FAILED", False)
        if status == 404:
            return result("SIE_MODEL_NOT_FOUND", False)
        if status in (408, 409, 425, 429):
            return result("SIE_RETRY_LATER", True)
        # 400/413/415/422 and contract errors: SIE could not use this input,
        # e.g. "audio decode failed: unexpected end of file".
        return result("SIE_INVALID_INPUT", False, True)
    if isinstance(error, (sie_errors.ServerError, sie_errors.ProvisioningError,
                          sie_errors.ModelLoadingError, sie_errors.LoraLoadingError,
                          sie_errors.SIEConnectionError)):
        return result("SIE_UNAVAILABLE", True)
    if isinstance(error, sie_errors.SIEError):
        return result("SIE_ERROR", True)
    return None


_model_capabilities: dict[str, list[str]] = {}


def model_inputs(model: str) -> list[str]:
    """Input types the catalogue declares for a model (cached per process)."""
    if model not in _model_capabilities:
        info = get_sie_client().get_model(model)
        _model_capabilities[model] = [str(value) for value in (info.get("inputs") or [])]
    return _model_capabilities[model]


def chat_with_image(prompt: str, image_bytes: bytes, mime_type: str,
                    max_completion_tokens: int = 400) -> tuple[str, dict]:
    """Ask the configured vision model about an image.

    Refuses to run unless the catalogue says the model accepts images, so an
    image is never sent to a text-only model.
    """
    import base64

    model = _optional_setting("SIE_VISION_MODEL")
    if not model:
        raise RuntimeError("SIE_VISION_MODEL is not configured")
    if "image" not in model_inputs(model):
        raise RuntimeError(f"{model} does not declare image input support")
    data_uri = f"data:{mime_type};base64,{base64.b64encode(image_bytes).decode()}"
    response = get_sie_client().chat_completions(
        model=model,
        messages=[{
            "role": "user",
            "content": [
                {"type": "text", "text": prompt},
                {"type": "image_url", "image_url": {"url": data_uri}},
            ],
        }],
        max_completion_tokens=max_completion_tokens,
        read_timeout_s=_timeout_setting(),
    )
    usage = log_usage("vision", model, response)
    choices = response.get("choices", [])
    content = choices[0].get("message", {}).get("content") if choices else None
    if not isinstance(content, str) or not content.strip():
        raise RuntimeError("SIE vision model returned no text")
    return content.strip(), usage


def configured_models() -> dict:
    """Model ids in use (no secrets), for the admin settings page."""
    return {
        "llm": _optional_setting("SIE_LLM_MODEL"),
        "embedding": _optional_setting("SIE_EMBEDDING_MODEL"),
        "ocr": _optional_setting("SIE_OCR_MODEL"),
        "pdfOcr": _optional_setting("SIE_PDF_OCR_MODEL") or _optional_setting("SIE_OCR_MODEL"),
        "stt": _optional_setting("SIE_STT_MODEL"),
        "vision": _optional_setting("SIE_VISION_MODEL"),
        "apiKeyConfigured": bool(_optional_setting("SIE_API_KEY")),
        "baseUrlConfigured": bool(_optional_setting("SIE_BASE_URL")),
    }


def close_sie_client() -> None:
    if not get_sie_client.cache_info().currsize:
        return
    try:
        get_sie_client().close()
    finally:
        get_sie_client.cache_clear()
