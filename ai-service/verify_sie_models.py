"""Check the SIE models used by TradeFlow AI.

Run from the ai-service folder. Settings are read from ai-service/.env; the
API key is never printed.

  python verify_sie_models.py --catalogue     # GET /v1/models + capabilities. No inference, no credits.
  python verify_sie_models.py --estimate      # POST /v1/estimate price quotes. No inference, no credits.
  python verify_sie_models.py --smoke-test    # ONE minimal real request per model. Uses a few credits.

Smoke-test options:
  --image PATH            use your own small photo for the OCR request
  --audio PATH            use your own short voice clip (wav/mp3/ogg/m4a/flac/webm)
  --provision-timeout S   seconds to wait for cold starts (default 300)
  --only NAME[,NAME]      run a subset: llm, embedding, ocr, stt

Request formats follow the SIE Python SDK (sie-sdk 0.11.1) and the official
model examples:
  chat        client.chat_completions(model, messages, max_completion_tokens)  -> POST /v1/chat/completions
  embedding   client.encode(model, {"text": ...}, output_types=["dense"])       -> POST /v1/encode/{model}
  OCR         client.extract(model, {"images": [bytes]})                        -> POST /v1/extract/{model}
  speech      client.extract(model, {"audio": {"data": bytes, "format": ...}})  -> POST /v1/extract/{model}

Cold starts: SIE answers 503 PROVISIONING (scaling from zero) or 503
MODEL_LOADING (worker loading the model) with Retry-After. The SDK retries
those automatically while wait_for_capacity=True, up to provision_timeout_s,
honouring Retry-After; this script only reports the outcome.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import os
import sys
import time
import wave
from urllib.parse import urlparse

import sie_service
from sie_service import get_sie_client


def configured_models() -> dict:
    """Model ids from ai-service/.env (no secrets)."""
    def setting(name):
        value = os.getenv(name, "").strip()
        return value or None

    return {
        "llm": setting("SIE_LLM_MODEL"),
        "embedding": setting("SIE_EMBEDDING_MODEL"),
        "ocr": setting("SIE_OCR_MODEL"),
        "stt": setting("SIE_STT_MODEL"),
        "vision": setting("SIE_VISION_MODEL"),
    }

SMOKE_MODELS = {
    "llm": {"model": "Qwen/Qwen3.8-27B-FP8", "task": "text generation", "needs_input": "text"},
    "embedding": {"model": "BAAI/bge-m3", "task": "text embedding", "needs_input": "text", "needs_output": "dense"},
    "ocr": {"model": "zai-org/GLM-OCR", "task": "OCR", "needs_input": "image"},
    "stt": {"model": "openai/whisper-large-v3-turbo", "task": "speech-to-text", "needs_input": "audio"},
}

CANDIDATES = {
    "llm": ["Qwen/Qwen3.8-27B-FP8", "Qwen/Qwen3.6-35B-A3B", "Qwen/Qwen3.6-27B", "Qwen/Qwen3-4B-Instruct-2507"],
    "embedding": ["BAAI/bge-m3"],
    "ocr": ["zai-org/GLM-OCR", "lightonai/LightOnOCR-2-1B", "lightonai/LightOnOCR-3-4B", "PaddlePaddle/PaddleOCR-VL-1.5"],
    "stt": ["openai/whisper-large-v3-turbo", "nvidia/parakeet-tdt-0.6b-v3"],
    "vision": ["Qwen/Qwen3-VL-8B-Instruct"],
}

AVAILABLE = "Available and successfully tested"
FAILED = "Listed but request failed"
NOT_AVAILABLE = "Not available on this endpoint"
UNSUPPORTED = "Unsupported capability"

AUDIO_SUFFIXES = {".wav": "wav", ".mp3": "mp3", ".ogg": "ogg", ".m4a": "m4a", ".flac": "flac", ".webm": "webm"}
MAX_SAMPLE_BYTES = 2 * 1024 * 1024


# ------------------------------------------------------------------ configuration

def check_configuration() -> tuple[bool, list[str]]:
    """Validate SIE_BASE_URL and SIE_API_KEY without revealing the key."""
    lines = []
    base_url = os.getenv("SIE_BASE_URL", "").strip()
    api_key = os.getenv("SIE_API_KEY", "").strip()
    ok = True
    parsed = urlparse(base_url) if base_url else None
    if not base_url:
        lines.append("SIE_BASE_URL: missing")
        ok = False
    elif parsed.scheme not in ("https", "http") or not parsed.hostname:
        lines.append("SIE_BASE_URL: not a valid URL")
        ok = False
    else:
        warning = "" if parsed.scheme == "https" else " (warning: not HTTPS)"
        lines.append(f"SIE_BASE_URL: {parsed.scheme}://{parsed.hostname}{warning}")
    if not api_key:
        lines.append("SIE_API_KEY: missing")
        ok = False
    else:
        lines.append(f"SIE_API_KEY: configured ({len(api_key)} characters, value hidden)")
    return ok, lines


def error_summary(error: Exception) -> str:
    """Error class, SIE code, HTTP status and request id. Never the message
    body, which could echo request content."""
    parts = [type(error).__name__]
    code = getattr(error, "code", None)
    status = getattr(error, "status_code", None)
    if status:
        parts.append(f"HTTP {status}")
    if code:
        parts.append(str(code))
    request = getattr(error, "request", None)
    if isinstance(request, dict) and request.get("id"):
        parts.append(f"request {request['id']}")
    return ", ".join(parts)


def is_not_found(error: Exception) -> bool:
    return getattr(error, "status_code", None) == 404 or str(getattr(error, "code", "")).upper() in {
        "MODEL_NOT_FOUND", "NOT_FOUND",
    }


# ------------------------------------------------------------------ catalogue (free)

def fetch_catalogue(client) -> tuple[dict, str | None]:
    """GET /v1/models. Returns ({name: info}, error_summary_or_None)."""
    try:
        return {model.get("name"): model for model in client.list_models()}, None
    except Exception as error:  # noqa: BLE001
        return {}, error_summary(error)


def model_info(client, listed: dict, name: str) -> tuple[dict | None, str | None]:
    """Model info from the list, or GET /v1/models/{model}. (None, reason) if unavailable."""
    if name in listed:
        return listed[name], None
    try:
        return client.get_model(name), None
    except Exception as error:  # noqa: BLE001
        return None, error_summary(error) if not is_not_found(error) else "not found (HTTP 404)"


def capability_gap(info: dict, spec: dict) -> str | None:
    """Only reports a gap when the catalogue explicitly lists capabilities."""
    inputs = [str(value) for value in (info.get("inputs") or [])]
    outputs = [str(value) for value in (info.get("outputs") or [])]
    if inputs and spec.get("needs_input") and spec["needs_input"] not in inputs:
        return f"catalogue inputs are {','.join(inputs)}; {spec['task']} needs '{spec['needs_input']}'"
    if outputs and spec.get("needs_output") and spec["needs_output"] not in outputs:
        return f"catalogue outputs are {','.join(outputs)}; needs '{spec['needs_output']}'"
    return None


def catalogue() -> int:
    client = get_sie_client()
    configured = configured_models()
    listed, list_error = fetch_catalogue(client)
    print("GET /v1/models: " + (f"failed ({list_error})" if list_error else f"{len(listed)} models listed"))
    for task, names in CANDIDATES.items():
        chosen = configured.get(task)
        for name in dict.fromkeys(([chosen] if chosen else []) + names):
            info, reason = model_info(client, listed, name)
            marker = "*" if name == chosen else " "
            if info is None:
                print(f"{marker} {task:9} {name:40} NOT AVAILABLE ({reason})")
                continue
            state = info.get("state") or ("loaded" if info.get("loaded") else "available")
            print(
                f"{marker} {task:9} {name:40} {str(state):12} "
                f"inputs={','.join(info.get('inputs') or []) or '-'} outputs={','.join(info.get('outputs') or []) or '-'}"
            )
    print("* = configured in .env. No inference requests were made.")
    return 0


def estimate() -> int:
    """Price quotes from POST /v1/estimate; the SDK documents that this runs no
    inference and consumes no credits."""
    import base64

    client = get_sie_client()
    configured = configured_models()
    samples = []
    if configured["llm"]:
        samples.append(("chat (600 input / 400 output tokens)", "/v1/chat/completions", {
            "model": configured["llm"], "max_completion_tokens": 400,
            "messages": [{"role": "user", "content": "word " * 600}],
        }))
    if configured["ocr"]:
        samples.append(("ocr (1 image)", f"/v1/extract/{configured['ocr']}",
                        {"items": [{"images": [{"data": base64.b64encode(sample_image()).decode(), "format": "png"}]}]}))
    if configured["stt"]:
        samples.append(("speech-to-text (1 s audio)", f"/v1/extract/{configured['stt']}",
                        {"items": [{"audio": {"data": base64.b64encode(sample_audio()).decode(), "format": "wav"}}]}))
    for label, endpoint, body in samples:
        try:
            quote = client.estimate(endpoint, body)
            print(f"{label}: {json.dumps(quote, default=str)}")
        except Exception as error:  # noqa: BLE001
            print(f"{label}: estimate unavailable ({error_summary(error)})")
    print("No inference requests were made.")
    return 0


# ------------------------------------------------------------------ sample data

def sample_image() -> bytes:
    """A 240x80 PNG with one line of printed text (a few KB)."""
    from PIL import Image, ImageDraw

    image = Image.new("RGB", (240, 80), "white")
    ImageDraw.Draw(image).text((12, 30), "RICE 20 BAGS", fill="black")
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def sample_audio(seconds: float = 1.0, rate: int = 16000) -> bytes:
    """One second of a quiet 440 Hz tone as 16 kHz mono WAV (about 32 KB).
    It contains no speech, so an empty transcript is the expected result."""
    frames = bytearray()
    for index in range(int(seconds * rate)):
        value = int(2000 * math.sin(2 * math.pi * 440 * index / rate))
        frames += value.to_bytes(2, "little", signed=True)
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(bytes(frames))
    return buffer.getvalue()


def read_sample(path: str) -> bytes:
    size = os.path.getsize(path)
    if size > MAX_SAMPLE_BYTES:
        raise ValueError(f"{path} is {size} bytes; keep smoke-test samples under {MAX_SAMPLE_BYTES} bytes")
    with open(path, "rb") as handle:
        return handle.read()


# ------------------------------------------------------------------ smoke test (paid)

def usage_of(payload) -> str:
    request = payload.get("request") if isinstance(payload, dict) else None
    parts = []
    if isinstance(request, dict):
        if request.get("id"):
            parts.append(f"request {request['id']}")
        credits = request.get("credits_debited_decimal") or request.get("credits_debited")
        if credits is not None:
            parts.append(f"credits {credits}")
    if isinstance(payload, dict) and isinstance(payload.get("usage"), dict):
        tokens = payload["usage"].get("total_tokens")
        if tokens is not None:
            parts.append(f"{tokens} tokens")
    if isinstance(payload, dict) and payload.get("id") and not parts:
        parts.append(f"response {payload['id']}")
    return ", ".join(parts)


def run_llm(client, model, timeout, _samples):
    response = client.chat_completions(
        model=model,
        messages=[{"role": "user", "content": "Reply with the single word OK."}],
        max_completion_tokens=32,
        wait_for_capacity=True,
        provision_timeout_s=timeout,
    )
    choices = response.get("choices") or []
    content = choices[0].get("message", {}).get("content") if choices else None
    if not isinstance(content, str):
        raise RuntimeError("response contained no message content")
    shown = content.strip()[:40] or "(empty content; the model may have spent the 32 tokens on reasoning)"
    return f"reply: {shown!r}", response


def run_embedding(client, model, timeout, _samples):
    from sie_sdk.encoding import dense_embedding

    result = client.encode(
        model, {"text": "basmati rice"}, output_types=["dense"],
        wait_for_capacity=True, provision_timeout_s=timeout,
    )
    vector = dense_embedding(result)
    if len(vector) != sie_service.EXPECTED_EMBEDDING_DIMENSIONS:
        raise RuntimeError(f"expected 1024 dimensions, received {len(vector)}")
    return f"dense vector, {len(vector)} dimensions", result


def run_ocr(client, model, timeout, samples):
    result = client.extract(
        model, {"images": [samples["image"]]},
        wait_for_capacity=True, provision_timeout_s=timeout,
    )
    if isinstance(result, dict) and result.get("error"):
        raise RuntimeError(f"item error {result['error'].get('code') if isinstance(result['error'], dict) else ''}")
    texts = [entity.get("text", "") for entity in (result.get("entities") or []) if isinstance(entity, dict)]
    data = result.get("data") or {}
    if not texts and isinstance(data, dict):
        texts = [str(data.get(key)) for key in ("markdown", "text") if data.get(key)]
    text = " ".join(" ".join(texts).split())
    return f"text: {text[:60]!r}" if text else "request succeeded; no text recognised", result


def run_stt(client, model, timeout, samples):
    result = client.extract(
        model, {"audio": {"data": samples["audio"], "format": samples["audio_format"]}},
        wait_for_capacity=True, provision_timeout_s=timeout,
    )
    if isinstance(result, dict) and result.get("error"):
        raise RuntimeError(f"item error {result['error'].get('code') if isinstance(result['error'], dict) else ''}")
    data = result.get("data") or {}
    text = str(data.get("text") or "").strip()
    language = data.get("language") or "-"
    if text:
        return f"transcript: {text[:50]!r}, language {language}", result
    note = "expected for the built-in tone sample" if samples["audio_default"] else "no speech detected"
    return f"request succeeded; empty transcript ({note}), language {language}", result


RUNNERS = {"llm": run_llm, "embedding": run_embedding, "ocr": run_ocr, "stt": run_stt}


def smoke_test(args) -> int:
    from sie_sdk.client.errors import ModelLoadingError, ProvisioningError

    client = get_sie_client()
    listed, list_error = fetch_catalogue(client)
    if list_error and ("HTTP 401" in list_error or "HTTP 403" in list_error):
        print(f"GET /v1/models: rejected ({list_error}). Check SIE_API_KEY and SIE_BASE_URL.")
        return 2
    print("GET /v1/models: " + (f"failed ({list_error}); checking models individually" if list_error else f"OK, {len(listed)} models listed"))

    samples = {
        "image": read_sample(args.image) if args.image else sample_image(),
        "audio": read_sample(args.audio) if args.audio else sample_audio(),
        "audio_format": AUDIO_SUFFIXES.get(os.path.splitext(args.audio)[1].lower(), "wav") if args.audio else "wav",
        "audio_default": not args.audio,
    }
    if args.audio and os.path.splitext(args.audio)[1].lower() not in AUDIO_SUFFIXES:
        print(f"--audio must be one of: {', '.join(sorted(AUDIO_SUFFIXES))}")
        return 2

    only = [name.strip() for name in args.only.split(",")] if args.only else list(SMOKE_MODELS)
    results = []
    for key in only:
        spec = SMOKE_MODELS.get(key)
        if not spec:
            print(f"Unknown model key '{key}'. Use: {', '.join(SMOKE_MODELS)}")
            return 2
        model = spec["model"]
        info, reason = model_info(client, listed, model)
        if info is None:
            results.append((spec["task"], model, NOT_AVAILABLE, reason or "", ""))
            continue
        gap = capability_gap(info, spec)
        if gap:
            results.append((spec["task"], model, UNSUPPORTED, gap, ""))
            continue
        started = time.monotonic()
        try:
            detail, payload = RUNNERS[key](client, model, args.provision_timeout, samples)
            elapsed = f"{time.monotonic() - started:.1f}s"
            results.append((spec["task"], model, AVAILABLE, f"{detail} ({elapsed})", usage_of(payload)))
        except (ProvisioningError, ModelLoadingError) as error:
            results.append((spec["task"], model, FAILED,
                            f"cold start did not finish within {args.provision_timeout:.0f}s ({error_summary(error)}); run again shortly", ""))
        except Exception as error:  # noqa: BLE001
            if is_not_found(error):
                results.append((spec["task"], model, NOT_AVAILABLE, error_summary(error), ""))
            else:
                results.append((spec["task"], model, FAILED, error_summary(error), ""))

    print()
    for task, model, status, detail, usage in results:
        print(f"[{status}]")
        print(f"  {task}: {model}")
        if detail:
            print(f"  {detail}")
        if usage:
            print(f"  {usage}")
    passed = sum(1 for result in results if result[2] == AVAILABLE)
    print(f"\nSummary: {passed}/{len(results)} models available and successfully tested.")
    return 0 if passed == len(results) else 1


# ------------------------------------------------------------------ entry point

def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Check the SIE models used by TradeFlow AI.")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--catalogue", action="store_true", help="list models and capabilities (no credits)")
    mode.add_argument("--estimate", action="store_true", help="price sample requests (no credits)")
    mode.add_argument("--smoke-test", action="store_true", help="one minimal real request per model (uses credits)")
    parser.add_argument("--image", help="small image for the OCR smoke test")
    parser.add_argument("--audio", help="short audio clip for the speech-to-text smoke test")
    parser.add_argument("--provision-timeout", type=float, default=300.0, help="seconds to wait for cold starts")
    parser.add_argument("--only", help="comma-separated subset: llm,embedding,ocr,stt")
    args = parser.parse_args(argv)

    ok, lines = check_configuration()
    for line in lines:
        print(line)
    if not ok:
        print("Set SIE_BASE_URL and SIE_API_KEY in ai-service/.env first.", file=sys.stderr)
        return 2
    if args.provision_timeout <= 0 or args.provision_timeout > 900:
        print("--provision-timeout must be between 1 and 900 seconds.", file=sys.stderr)
        return 2
    if args.catalogue:
        return catalogue()
    if args.estimate:
        return estimate()
    return smoke_test(args)


if __name__ == "__main__":
    raise SystemExit(main())
