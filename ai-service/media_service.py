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


class ServiceError(Exception):
    """A processing problem that is not the customer's file: missing FFmpeg,
    a conversion timeout, or a model-service failure. `retryable` tells the
    backend whether trying the same file again can help."""

    def __init__(self, code: str, message: str, retryable: bool):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable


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

def _ogg_crc_table() -> list[int]:
    table = []
    for index in range(256):
        crc = index << 24
        for _ in range(8):
            crc = ((crc << 1) ^ 0x04C11DB7) if crc & 0x80000000 else (crc << 1)
        table.append(crc & 0xFFFFFFFF)
    return table


_OGG_CRC_TABLE = _ogg_crc_table()


def ogg_crc(data: bytes) -> int:
    """CRC-32 as defined by the Ogg format (polynomial 0x04C11DB7, no reflection)."""
    crc = 0
    table = _OGG_CRC_TABLE
    for byte in data:
        crc = ((crc << 8) & 0xFFFFFFFF) ^ table[((crc >> 24) & 0xFF) ^ byte]
    return crc


INCOMPLETE_AUDIO_MESSAGE = "The voice note is incomplete or was cut off. Please record it again."
CORRUPT_AUDIO_MESSAGE = "The voice note is damaged and could not be played. Please record it again."


def validate_ogg(data: bytes) -> dict:
    """Walk every Ogg page and check its structure and CRC.

    Raises MediaError INCOMPLETE_AUDIO when the file stops mid-page (the
    usual cause of 'unexpected end of file' decoder errors) and CORRUPT_AUDIO
    when a page is malformed. Returns codec, page count, end-of-stream flag
    and the duration from the last granule position.
    """
    position = 0
    pages = 0
    codec = None
    pre_skip = 0
    vorbis_rate = None
    last_granule = -1
    last_flags = 0
    length = len(data)
    while position < length:
        if data[position:position + 4] != b"OggS":
            if length - position < 4 and b"OggS".startswith(data[position:]):
                raise MediaError("INCOMPLETE_AUDIO", INCOMPLETE_AUDIO_MESSAGE)
            raise MediaError("CORRUPT_AUDIO", CORRUPT_AUDIO_MESSAGE)
        if position + 27 > length:
            raise MediaError("INCOMPLETE_AUDIO", INCOMPLETE_AUDIO_MESSAGE)
        if data[position + 4] != 0:
            raise MediaError("CORRUPT_AUDIO", CORRUPT_AUDIO_MESSAGE)
        flags = data[position + 5]
        granule = struct.unpack_from("<q", data, position + 6)[0]
        expected_crc = struct.unpack_from("<I", data, position + 22)[0]
        segments = data[position + 26]
        table_end = position + 27 + segments
        if table_end > length:
            raise MediaError("INCOMPLETE_AUDIO", INCOMPLETE_AUDIO_MESSAGE)
        page_end = table_end + sum(data[position + 27:table_end])
        if page_end > length:
            raise MediaError("INCOMPLETE_AUDIO", INCOMPLETE_AUDIO_MESSAGE)
        page = bytearray(data[position:page_end])
        page[22:26] = b"\x00\x00\x00\x00"
        if ogg_crc(page) != expected_crc:
            raise MediaError("CORRUPT_AUDIO", CORRUPT_AUDIO_MESSAGE)
        body = data[table_end:page_end]
        if pages == 0:
            if not flags & 0x02:
                raise MediaError("CORRUPT_AUDIO", CORRUPT_AUDIO_MESSAGE)
            if body.startswith(b"OpusHead") and len(body) >= 19:
                codec = "opus"
                pre_skip = struct.unpack_from("<H", body, 10)[0]
            elif body.startswith(b"\x01vorbis") and len(body) >= 16:
                codec = "vorbis"
                vorbis_rate = struct.unpack_from("<I", body, 12)[0] or None
            else:
                codec = "other"
        if granule != -1:
            last_granule = granule
        last_flags = flags
        pages += 1
        position = page_end
    if pages < 2:
        # A header page alone carries no audio.
        raise MediaError("INCOMPLETE_AUDIO", INCOMPLETE_AUDIO_MESSAGE)
    duration = None
    if last_granule > 0:
        if codec == "opus":
            duration = max(0.0, (last_granule - pre_skip) / 48000)
        elif codec == "vorbis" and vorbis_rate:
            duration = last_granule / vorbis_rate
    return {"codec": codec, "pages": pages, "eos": bool(last_flags & 0x04), "duration": duration}


def ogg_duration_seconds(data: bytes) -> float | None:
    """Duration of a valid Ogg Opus/Vorbis stream, or None if it cannot be read."""
    try:
        return validate_ogg(data)["duration"]
    except MediaError:
        return None


def wav_info(data: bytes) -> dict | None:
    try:
        import wave

        with wave.open(io.BytesIO(data)) as handle:
            frames = handle.getnframes()
            rate = handle.getframerate()
            info = {
                "channels": handle.getnchannels(),
                "rate": rate,
                "sampleWidth": handle.getsampwidth(),
                "frames": frames,
                "duration": frames / float(rate) if rate else None,
            }
        # The header must not claim more audio than the file contains.
        if frames * info["channels"] * info["sampleWidth"] > len(data):
            return None
        return info
    except Exception:  # noqa: BLE001 - any parse failure means "not a usable WAV"
        return None


def wav_duration_seconds(data: bytes) -> float | None:
    info = wav_info(data)
    return info["duration"] if info else None


def ffmpeg_binary() -> str | None:
    """FFMPEG_PATH if set (must exist), otherwise ffmpeg on PATH."""
    configured = os.getenv("FFMPEG_PATH", "").strip()
    if configured:
        return configured if os.path.isfile(configured) else None
    return shutil.which("ffmpeg")


def normalize_audio(data: bytes, source_format: str, timeout: int, max_seconds: int) -> bytes:
    """Decode any supported input and re-encode it as 16 kHz mono 16-bit PCM WAV.

    Raises MediaError for audio that FFmpeg cannot decode (a bad file) and
    ServiceError when FFmpeg itself is unavailable or too slow.
    """
    binary = ffmpeg_binary()
    if not binary:
        raise ServiceError(
            "FFMPEG_UNAVAILABLE",
            "FFmpeg is required to convert voice notes. Install it or set FFMPEG_PATH.",
            retryable=False,
        )
    with tempfile.TemporaryDirectory(prefix="tradeflow-audio-") as folder:
        source = os.path.join(folder, f"input.{source_format}")
        target = os.path.join(folder, "output.wav")
        with open(source, "wb") as handle:
            handle.write(data)
        command = [
            binary, "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror",
            "-i", source, "-map", "0:a:0", "-vn",
            # One second of headroom so an over-long input is detected, not silently cut.
            "-t", str(max_seconds + 1),
            "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", "-y", target,
        ]
        try:
            completed = subprocess.run(command, timeout=timeout, capture_output=True, check=False)
        except subprocess.TimeoutExpired as error:
            raise ServiceError("AUDIO_CONVERSION_TIMEOUT", "Audio conversion took too long.", retryable=True) from error
        except OSError as error:
            raise ServiceError("FFMPEG_UNAVAILABLE", "FFmpeg could not be started.", retryable=False) from error
        if completed.returncode != 0:
            detail = completed.stderr.decode("utf-8", "replace")[-300:].lower()
            code = "INCOMPLETE_AUDIO" if ("end of file" in detail or "truncat" in detail) else "CORRUPT_AUDIO"
            logger.info("ffmpeg rejected audio (%s, exit %s)", code, completed.returncode)
            raise MediaError(code, INCOMPLETE_AUDIO_MESSAGE if code == "INCOMPLETE_AUDIO" else CORRUPT_AUDIO_MESSAGE)
        if not os.path.exists(target):
            raise MediaError("CORRUPT_AUDIO", CORRUPT_AUDIO_MESSAGE)
        with open(target, "rb") as handle:
            output = handle.read()
    info = wav_info(output)
    if not info or info["frames"] == 0:
        raise MediaError("CORRUPT_AUDIO", CORRUPT_AUDIO_MESSAGE)
    if (info["channels"], info["rate"], info["sampleWidth"]) != (1, 16000, 2):
        raise ServiceError("AUDIO_CONVERSION_FAILED", "FFmpeg produced an unexpected audio format.", retryable=False)
    return output


def convert_with_ffmpeg(data: bytes, source_format: str, timeout: int) -> bytes:
    """Kept for compatibility: AMR/AAC/3GP conversion with the old customer-facing error."""
    if not ffmpeg_binary():
        raise MediaError(
            "UNSUPPORTED_AUDIO",
            "This audio format is not supported. Please send a WhatsApp voice note.",
        )
    return normalize_audio(data, source_format, timeout, limits()["audioMaxSeconds"])


def _local_transcribe(data: bytes, audio_format: str) -> tuple[str, str | None]:
    """Optional Faster-Whisper fallback, only when explicitly enabled."""
    from faster_whisper import WhisperModel  # optional dependency

    model = WhisperModel(os.getenv("LOCAL_STT_MODEL", "small"), device="cpu", compute_type="int8")
    with tempfile.NamedTemporaryFile(suffix=f".{audio_format}", delete=False) as handle:
        handle.write(data)
        name = handle.name
    try:
        segments, info = model.transcribe(name, vad_filter=True)
        text = " ".join(segment.text.strip() for segment in segments)
    finally:
        os.unlink(name)
    return text.strip(), getattr(info, "language", None)


def _too_long(duration: float | None, max_seconds: int) -> bool:
    return duration is not None and duration > max_seconds + 0.5


def process_audio(data: bytes) -> MediaResult:
    lim = limits()
    if len(data) > lim["audioMaxBytes"]:
        raise MediaError("FILE_TOO_LARGE", "The voice note is too long or too large.")
    if len(data) < 64:
        raise MediaError("INCOMPLETE_AUDIO", INCOMPLETE_AUDIO_MESSAGE)
    audio_format = sniff(data)
    warnings: list[str] = []
    too_long = MediaError("AUDIO_TOO_LONG", f"Voice notes can be at most {lim['audioMaxSeconds']} seconds long.")

    if audio_format in CONVERTIBLE_AUDIO:
        if not ffmpeg_binary():
            raise MediaError("UNSUPPORTED_AUDIO", "This audio format is not supported. Please send a WhatsApp voice note.")
    elif audio_format not in SUPPORTED_AUDIO:
        raise MediaError("UNSUPPORTED_AUDIO", "This audio format is not supported.")

    # Structural checks before any conversion or paid model call.
    duration = None
    if audio_format == "ogg":
        ogg = validate_ogg(data)
        duration = ogg["duration"]
        if not ogg["eos"]:
            warnings.append("ogg_missing_end_of_stream")
    elif audio_format == "wav":
        info = wav_info(data)
        if not info or info["frames"] == 0:
            raise MediaError("INCOMPLETE_AUDIO" if info else "CORRUPT_AUDIO",
                             INCOMPLETE_AUDIO_MESSAGE if info else CORRUPT_AUDIO_MESSAGE)
        duration = info["duration"]
    if _too_long(duration, lim["audioMaxSeconds"]):
        raise too_long

    # Normalise to 16 kHz mono PCM WAV, which every SIE speech model decodes.
    # WhatsApp OGG/Opus needs FFmpeg; a WAV or MP3 is sent as-is when FFmpeg
    # is not installed, as before.
    if ffmpeg_binary():
        data = normalize_audio(data, audio_format, lim["processingSeconds"], lim["audioMaxSeconds"])
        duration = wav_duration_seconds(data)
        if audio_format != "wav":
            warnings.append(f"converted_from_{audio_format}")
        audio_format = "wav"
        if _too_long(duration, lim["audioMaxSeconds"]):
            raise too_long
    elif audio_format == "ogg":
        raise ServiceError(
            "FFMPEG_UNAVAILABLE",
            "FFmpeg is required to convert WhatsApp voice notes. Install it or set FFMPEG_PATH.",
            retryable=False,
        )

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
    except Exception as error:  # noqa: BLE001 - classified below
        classified = sie_service.classify_sie_error(error)
        if classified and classified["invalidInput"]:
            # The decoder refused the audio: a permanent problem with this file.
            raise MediaError("CORRUPT_AUDIO", CORRUPT_AUDIO_MESSAGE) from error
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
