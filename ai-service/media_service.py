"""Turns customer media (images, voice notes, PDFs) into plain text.

The output is only text plus quality flags. Order understanding, catalogue
matching, prices, stock and credit all stay in the existing text pipeline.

Cost controls: size, page, duration and OCR-call limits are enforced before
any model is called, and every SIE call is logged with its request id.
"""

from __future__ import annotations

import io
import logging
import os
import shutil
import struct
import subprocess
import tempfile
import time
from dataclasses import dataclass, field

import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

import sie_service

logger = logging.getLogger("media")

SUPPORTED_AUDIO = {"ogg", "mp3", "wav", "m4a", "mp4", "webm", "flac", "mpeg"}
CONVERTIBLE_AUDIO = {"amr", "aac", "3gp"}

OCR_INSTRUCTION = (
    "Transcribe all text in this image exactly as written, keeping one line per row. "
    "It is usually a shop order list, invoice, purchase order or product package. "
    "Keep product names, brands, pack sizes, quantities, units and product codes. "
    "Render tables as Markdown tables. Do not add or guess anything that is not visible."
)
VISION_PROMPT = (
    "This photo was sent by a wholesale shop customer. If it shows product packaging, "
    "describe only the visible product identity in one line per product: brand, product "
    "name, variant and pack size as printed. If it shows a written order list, transcribe "
    "each line. Do not guess quantities that are not visible. If nothing is readable, "
    "reply exactly UNREADABLE."
)


def _int_env(name: str, default: int) -> int:
    try:
        value = int(os.getenv(name, default))
    except ValueError:
        return default
    return value if value > 0 else default


def limits() -> dict:
    return {
        "imageMaxBytes": _int_env("MEDIA_IMAGE_MAX_BYTES", 8 * 1024 * 1024),
        "imageMaxPixels": _int_env("MEDIA_IMAGE_MAX_PIXELS", 40_000_000),
        "audioMaxBytes": _int_env("MEDIA_AUDIO_MAX_BYTES", 5 * 1024 * 1024),
        "audioMaxSeconds": _int_env("MEDIA_AUDIO_MAX_SECONDS", 180),
        "pdfMaxBytes": _int_env("MEDIA_PDF_MAX_BYTES", 10 * 1024 * 1024),
        "pdfMaxPages": _int_env("MEDIA_PDF_MAX_PAGES", 10),
        "pdfMaxOcrPages": _int_env("MEDIA_PDF_MAX_OCR_PAGES", 5),
        "processingSeconds": _int_env("MEDIA_PROCESSING_TIMEOUT_SECONDS", 120),
        "maxTextChars": _int_env("MEDIA_MAX_TEXT_CHARS", 6000),
    }


class MediaError(Exception):
    """A media problem the customer can act on (not a transient failure)."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class MediaResult:
    kind: str
    text: str
    method: str
    language: str | None = None
    pages: list[dict] = field(default_factory=list)
    quality: dict = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    usage: list[dict] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "kind": self.kind,
            "text": self.text,
            "method": self.method,
            "language": self.language,
            "pages": self.pages,
            "quality": self.quality,
            "warnings": self.warnings,
            "usage": self.usage,
        }


class Deadline:
    def __init__(self, seconds: int):
        self.expires = time.monotonic() + seconds

    def check(self) -> None:
        if time.monotonic() > self.expires:
            raise MediaError("TIMEOUT", "Processing this file took too long.")


# ------------------------------------------------------------------ sniffing

def sniff(data: bytes) -> str | None:
    """Identify the real file type from its bytes, ignoring the declared type."""
    head = data[:16]
    if head.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if head[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if head.startswith(b"%PDF-"):
        return "pdf"
    if head.startswith(b"OggS"):
        return "ogg"
    if head[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "wav"
    if head.startswith(b"ID3") or (len(head) > 1 and head[0] == 0xFF and head[1] & 0xE0 == 0xE0):
        return "mp3"
    if head.startswith(b"#!AMR"):
        return "amr"
    if head.startswith(b"fLaC"):
        return "flac"
    if data[4:8] == b"ftyp":
        brand = data[8:12]
        return "3gp" if brand.startswith(b"3g") else "m4a"
    if head.startswith(b"\x1a\x45\xdf\xa3"):
        return "webm"
    return None


# ------------------------------------------------------------------ images

def _prepare_image(data: bytes, max_pixels: int) -> tuple[bytes, str, dict]:
    Image.MAX_IMAGE_PIXELS = max_pixels
    try:
        image = Image.open(io.BytesIO(data))
        image.verify()
        image = Image.open(io.BytesIO(data))
        image = ImageOps.exif_transpose(image)
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, SyntaxError) as error:
        raise MediaError("INVALID_IMAGE", "The image could not be opened.") from error
    if image.width * image.height > max_pixels:
        raise MediaError("IMAGE_TOO_LARGE", "The image resolution is too large.")
    if image.width < 64 or image.height < 64:
        raise MediaError("IMAGE_TOO_SMALL", "The image is too small to read.")

    image = image.convert("RGB")
    longest = max(image.size)
    if longest > 2200:
        scale = 2200 / longest
        image = image.resize((int(image.width * scale), int(image.height * scale)))
    gray = np.asarray(image.convert("L").resize((512, max(1, int(512 * image.height / image.width)))), dtype=np.float32)
    laplacian = (
        -4 * gray[1:-1, 1:-1] + gray[:-2, 1:-1] + gray[2:, 1:-1] + gray[1:-1, :-2] + gray[1:-1, 2:]
    )
    sharpness = float(laplacian.var()) if laplacian.size else 0.0
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=90)
    return buffer.getvalue(), "image/jpeg", {
        "width": image.width,
        "height": image.height,
        "sharpness": round(sharpness, 1),
        "blurry": sharpness < float(os.getenv("MEDIA_BLUR_THRESHOLD", "60")),
    }


def _ocr_text(result: dict) -> str:
    entities = result.get("entities") or []
    parts = [e.get("text", "") for e in entities if isinstance(e, dict) and e.get("text")]
    data = result.get("data") or {}
    if not parts and isinstance(data, dict):
        for key in ("markdown", "text", "content"):
            if isinstance(data.get(key), str):
                parts.append(data[key])
                break
    return "\n".join(part.strip() for part in parts if part.strip())


def ocr_image_bytes(jpeg: bytes, model: str, usage: list) -> str:
    result, meta = sie_service.extract_item(
        model, {"images": [jpeg]}, instruction=OCR_INSTRUCTION, operation="ocr"
    )
    usage.append(meta)
    return _ocr_text(result)


def readable_chars(text: str) -> int:
    return sum(1 for character in text if character.isalnum())


def process_image(data: bytes) -> MediaResult:
    lim = limits()
    if len(data) > lim["imageMaxBytes"]:
        raise MediaError("FILE_TOO_LARGE", "The image file is too large.")
    if sniff(data) not in {"jpeg", "png", "webp", "gif"}:
        raise MediaError("UNSUPPORTED_TYPE", "This image type is not supported.")
    model = sie_service._optional_setting("SIE_OCR_MODEL")
    if not model:
        raise RuntimeError("SIE_OCR_MODEL is not configured")
    jpeg, mime, quality = _prepare_image(data, lim["imageMaxPixels"])
    usage: list[dict] = []
    text = ocr_image_bytes(jpeg, model, usage)
    method = "ocr"
    warnings = []

    if readable_chars(text) < 12 and sie_service._optional_setting("SIE_VISION_MODEL"):
        try:
            described, meta = sie_service.chat_with_image(VISION_PROMPT, jpeg, mime)
            usage.append(meta)
            if described.strip().upper() != "UNREADABLE":
                text, method = described, "vision"
        except Exception as error:  # noqa: BLE001 - vision is an optional enhancement
            warnings.append("vision_unavailable")
            logger.warning("Vision fallback skipped: %s", type(error).__name__)

    quality["readableChars"] = readable_chars(text)
    if quality["blurry"]:
        warnings.append("image_blurry")
    return MediaResult("image", text[: lim["maxTextChars"]], method, None, [], quality, warnings, usage)


# ------------------------------------------------------------------ audio

def ogg_duration_seconds(data: bytes) -> float | None:
    """Duration of an Ogg Opus/Vorbis stream from its last page granule."""
    index = data.rfind(b"OggS")
    if index < 0 or len(data) < index + 14:
        return None
    granule = struct.unpack_from("<q", data, index + 6)[0]
    if granule <= 0:
        return None
    if b"OpusHead" in data[:200]:
        head = data.find(b"OpusHead")
        pre_skip = struct.unpack_from("<H", data, head + 10)[0] if head >= 0 else 0
        return max(0.0, (granule - pre_skip) / 48000)
    vorbis = data.find(b"\x01vorbis")
    if vorbis >= 0:
        rate = struct.unpack_from("<I", data, vorbis + 12)[0]
        return granule / rate if rate else None
    return None


def wav_duration_seconds(data: bytes) -> float | None:
    try:
        import wave

        with wave.open(io.BytesIO(data)) as handle:
            return handle.getnframes() / float(handle.getframerate())
    except Exception:  # noqa: BLE001
        return None


def convert_with_ffmpeg(data: bytes, source_format: str, timeout: int) -> bytes:
    """Convert unsupported audio (for example AMR) to 16 kHz mono WAV."""
    binary = os.getenv("FFMPEG_PATH") or shutil.which("ffmpeg")
    if not binary:
        raise MediaError(
            "UNSUPPORTED_AUDIO",
            "This audio format is not supported. Please send a WhatsApp voice note.",
        )
    with tempfile.TemporaryDirectory(prefix="tradeflow-audio-") as folder:
        source = os.path.join(folder, f"input.{source_format}")
        target = os.path.join(folder, "output.wav")
        with open(source, "wb") as handle:
            handle.write(data)
        try:
            subprocess.run(
                [binary, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                 "-i", source, "-t", str(limits()["audioMaxSeconds"]),
                 "-ac", "1", "-ar", "16000", target],
                check=True, timeout=timeout, capture_output=True,
            )
        except (subprocess.SubprocessError, OSError) as error:
            raise MediaError("UNSUPPORTED_AUDIO", "The audio could not be converted.") from error
        with open(target, "rb") as handle:
            return handle.read()


def _local_transcribe(data: bytes, audio_format: str) -> tuple[str, str | None]:
    """Optional Faster-Whisper fallback, only when explicitly enabled."""
    from faster_whisper import WhisperModel  # optional dependency

    model = WhisperModel(os.getenv("LOCAL_STT_MODEL", "small"), device="cpu", compute_type="int8")
    with tempfile.NamedTemporaryFile(suffix=f".{audio_format}") as handle:
        handle.write(data)
        handle.flush()
        segments, info = model.transcribe(handle.name, vad_filter=True)
        text = " ".join(segment.text.strip() for segment in segments)
    return text.strip(), getattr(info, "language", None)


def process_audio(data: bytes) -> MediaResult:
    lim = limits()
    if len(data) > lim["audioMaxBytes"]:
        raise MediaError("FILE_TOO_LARGE", "The voice note is too long or too large.")
    audio_format = sniff(data)
    warnings: list[str] = []
    if audio_format in CONVERTIBLE_AUDIO:
        data = convert_with_ffmpeg(data, audio_format, lim["processingSeconds"])
        audio_format = "wav"
        warnings.append("converted_with_ffmpeg")
    if audio_format not in SUPPORTED_AUDIO:
        raise MediaError("UNSUPPORTED_AUDIO", "This audio format is not supported.")

    duration = ogg_duration_seconds(data) if audio_format == "ogg" else (
        wav_duration_seconds(data) if audio_format == "wav" else None
    )
    if duration is not None and duration > lim["audioMaxSeconds"]:
        raise MediaError("AUDIO_TOO_LONG", f"Voice notes can be at most {lim['audioMaxSeconds']} seconds long.")

    model = sie_service._optional_setting("SIE_STT_MODEL")
    if not model:
        raise RuntimeError("SIE_STT_MODEL is not configured")
    usage: list[dict] = []
    method = "stt"
    try:
        result, meta = sie_service.extract_item(
            model, {"audio": {"data": data, "format": audio_format}}, operation="stt"
        )
        usage.append(meta)
        payload = result.get("data") or {}
        text = str(payload.get("text") or "").strip()
        language = payload.get("language")
        if payload.get("duration_ms"):
            duration = payload["duration_ms"] / 1000
    except Exception:
        if os.getenv("LOCAL_STT_FALLBACK", "").lower() != "faster-whisper":
            raise
        text, language = _local_transcribe(data, audio_format)
        method = "local-faster-whisper"
        warnings.append("local_stt_fallback")

    words = len(text.split())
    quality = {"durationSeconds": round(duration, 1) if duration else None, "words": words}
    if words == 0:
        warnings.append("no_speech")
    return MediaResult("audio", text[: lim["maxTextChars"]], method, language, [], quality, warnings, usage)


# ------------------------------------------------------------------ PDF

def _table_markdown(table) -> str:
    rows = [[(cell or "").replace("\n", " ").strip() for cell in row] for row in table.extract()]
    rows = [row for row in rows if any(row)]
    if not rows:
        return ""
    header, *body = rows
    lines = ["| " + " | ".join(header) + " |", "|" + "---|" * len(header)]
    lines += ["| " + " | ".join(row) + " |" for row in body]
    return "\n".join(lines)


def process_pdf(data: bytes) -> MediaResult:
    import pymupdf

    lim = limits()
    deadline = Deadline(lim["processingSeconds"])
    if len(data) > lim["pdfMaxBytes"]:
        raise MediaError("FILE_TOO_LARGE", "The PDF file is too large.")
    if sniff(data) != "pdf":
        raise MediaError("UNSUPPORTED_TYPE", "The file is not a valid PDF.")
    try:
        document = pymupdf.open(stream=data, filetype="pdf")
    except Exception as error:  # noqa: BLE001 - malformed input
        raise MediaError("MALFORMED_PDF", "The PDF could not be opened.") from error
    with document:
        if document.needs_pass or document.is_encrypted:
            raise MediaError("ENCRYPTED_PDF", "The PDF is password protected. Please send an unprotected copy.")
        if document.page_count == 0:
            raise MediaError("MALFORMED_PDF", "The PDF has no pages.")
        if document.page_count > lim["pdfMaxPages"]:
            raise MediaError("TOO_MANY_PAGES", f"PDF orders can have at most {lim['pdfMaxPages']} pages.")

        ocr_model = sie_service._optional_setting("SIE_PDF_OCR_MODEL") or sie_service._optional_setting("SIE_OCR_MODEL")
        pages, usage, warnings = [], [], []
        ocr_pages = 0
        for page in document:
            deadline.check()
            number = page.number + 1
            text = page.get_text("text").strip()
            tables = []
            try:
                for table in page.find_tables().tables:
                    markdown = _table_markdown(table)
                    if markdown:
                        tables.append(markdown)
            except Exception:  # noqa: BLE001 - table detection is best effort
                warnings.append(f"table_detection_failed_page_{number}")
            method = "text"
            if readable_chars(text) < 20:
                if not ocr_model:
                    raise RuntimeError("SIE_OCR_MODEL is not configured")
                if ocr_pages >= lim["pdfMaxOcrPages"]:
                    warnings.append(f"ocr_limit_reached_page_{number}")
                    pages.append({"page": number, "method": "skipped", "text": ""})
                    continue
                pixmap = page.get_pixmap(dpi=150)
                text = ocr_image_bytes(pixmap.tobytes("jpeg"), ocr_model, usage)
                ocr_pages += 1
                method = "ocr"
            body = text if not tables else text + "\n\nTables:\n" + "\n\n".join(tables)
            pages.append({"page": number, "method": method, "text": body})

    combined = "\n\n".join(f"--- Page {p['page']} ---\n{p['text']}" for p in pages if p["text"])
    methods = {p["method"] for p in pages if p["method"] != "skipped"} or {"text"}
    quality = {"pages": len(pages), "ocrPages": ocr_pages, "readableChars": readable_chars(combined)}
    if len(combined) > lim["maxTextChars"]:
        warnings.append("text_truncated")
    return MediaResult(
        "pdf",
        combined[: lim["maxTextChars"]],
        "ocr" if methods == {"ocr"} else ("mixed" if "ocr" in methods else "text"),
        None,
        [{"page": p["page"], "method": p["method"], "chars": len(p["text"])} for p in pages],
        quality,
        warnings,
        usage,
    )


def process(kind: str, data: bytes) -> MediaResult:
    if kind == "image":
        return process_image(data)
    if kind == "audio":
        return process_audio(data)
    if kind == "pdf":
        return process_pdf(data)
    raise MediaError("UNSUPPORTED_TYPE", "This file type is not supported.")
