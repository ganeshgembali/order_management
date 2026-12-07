import base64
import io
import os
import struct
import unittest
import wave
from unittest.mock import patch

import numpy as np
import pymupdf
from PIL import Image, ImageDraw, ImageFilter

import app as app_module
import media_service
import sie_service

MODELS = {
    "SIE_OCR_MODEL": "zai-org/GLM-OCR",
    "SIE_STT_MODEL": "openai/whisper-large-v3-turbo",
    "SIE_VISION_MODEL": "",
}


def order_photo(blur=False) -> bytes:
    image = Image.new("RGB", (900, 600), "white")
    draw = ImageDraw.Draw(image)
    rng = np.random.default_rng(1)
    for row, line in enumerate(["Basmati Rice - 20 bags", "Sunflower Oil - 5 tins", "Toor Dal - 10 bags"]):
        draw.text((60, 80 + row * 120), line, fill="black")
        for _ in range(400):  # texture so the sharpness score reflects real edges
            x, y = rng.integers(40, 860), rng.integers(70 + row * 120, 110 + row * 120)
            draw.point((int(x), int(y)), fill="black")
    if blur:
        image = image.filter(ImageFilter.GaussianBlur(8))
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG")
    return buffer.getvalue()


def wav_bytes(seconds: float, rate: int = 16000) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(b"\x00\x00" * int(seconds * rate))
    return buffer.getvalue()


def ogg_page(flags: int, granule: int, sequence: int, body: bytes) -> bytes:
    """One structurally valid Ogg page with a correct CRC."""
    segments = [255] * (len(body) // 255) + [len(body) % 255]
    header = (
        b"OggS" + bytes([0, flags]) + struct.pack("<q", granule) + struct.pack("<I", 1)
        + struct.pack("<I", sequence) + b"\x00\x00\x00\x00" + bytes([len(segments)]) + bytes(segments)
    )
    page = bytearray(header + body)
    page[22:26] = struct.pack("<I", media_service.ogg_crc(bytes(page)))
    return bytes(page)


def ogg_opus(seconds: float, pre_skip: int = 312) -> bytes:
    """A small Ogg/Opus file: OpusHead, OpusTags and one final audio page.
    The audio packet is not real Opus; FFmpeg is mocked where it matters."""
    head = b"OpusHead" + bytes([1, 1]) + struct.pack("<H", pre_skip) + struct.pack("<I", 48000) + b"\x00\x00\x00"
    tags = b"OpusTags" + struct.pack("<I", 4) + b"test" + struct.pack("<I", 0)
    return (
        ogg_page(0x02, 0, 0, head)
        + ogg_page(0x00, 0, 1, tags)
        + ogg_page(0x04, int(seconds * 48000) + pre_skip, 2, b"\xfc" + b"\x00" * 40)
    )


def fake_normalize(seconds: float = 4.2):
    """Stand-in for FFmpeg: returns a valid 16 kHz mono PCM WAV."""
    return patch("media_service.normalize_audio", return_value=wav_bytes(seconds))


def text_pdf(pages: list[str]) -> bytes:
    document = pymupdf.open()
    for text in pages:
        page = document.new_page()
        page.insert_text((72, 72), text, fontsize=11)
    return document.tobytes()


def table_pdf() -> bytes:
    document = pymupdf.open()
    page = document.new_page()
    rows = [["Code", "Description", "Qty", "Unit"], ["RICE-BAS-25", "Basmati Rice 25kg", "20", "bag"], ["OIL-SUN-15", "Sunflower Oil 15L", "5", "tin"]]
    x0, y0, widths, height = 50, 100, [110, 200, 60, 60], 24
    for r, row in enumerate(rows):
        x = x0
        for c, cell in enumerate(row):
            rect = pymupdf.Rect(x, y0 + r * height, x + widths[c], y0 + (r + 1) * height)
            page.draw_rect(rect, color=(0, 0, 0), width=0.8)
            page.insert_text((x + 4, y0 + r * height + 16), cell, fontsize=10)
            x += widths[c]
    return document.tobytes()


def scanned_pdf(pages: int = 1) -> bytes:
    document = pymupdf.open()
    for _ in range(pages):
        page = document.new_page()
        buffer = io.BytesIO()
        Image.new("RGB", (400, 300), "white").save(buffer, format="PNG")
        page.insert_image(page.rect, stream=buffer.getvalue())
    return document.tobytes()


def ocr_result(text):
    return ({"entities": [{"text": text, "label": "markdown"}]}, {"operation": "ocr", "request_id": "req-1"})


@patch.dict(os.environ, MODELS)
class ImageTests(unittest.TestCase):
    @patch("sie_service.extract_item")
    def test_printed_order_list_is_ocr_text_with_usage(self, extract):
        extract.return_value = ocr_result("Basmati Rice - 20 bags\nSunflower Oil - 5 tins\nToor Dal - 10 bags")
        result = media_service.process("image", order_photo())
        self.assertEqual(result.method, "ocr")
        self.assertIn("Toor Dal - 10 bags", result.text)
        self.assertFalse(result.quality["blurry"])
        self.assertEqual(result.usage[0]["request_id"], "req-1")
        model, item = extract.call_args.args
        self.assertEqual(model, "zai-org/GLM-OCR")
        self.assertTrue(item["images"][0].startswith(b"\xff\xd8"))

    @patch("sie_service.extract_item")
    def test_handwritten_list_text_from_ocr_model_is_passed_through(self, extract):
        extract.return_value = ocr_result("basmthi rice 20 bag\nsunflowr oil 5 tin")
        result = media_service.process("image", order_photo())
        self.assertIn("sunflowr oil 5 tin", result.text)

    @patch("sie_service.extract_item")
    def test_blurry_image_is_flagged(self, extract):
        extract.return_value = ocr_result("")
        result = media_service.process("image", order_photo(blur=True))
        self.assertTrue(result.quality["blurry"])
        self.assertIn("image_blurry", result.warnings)
        self.assertEqual(result.quality["readableChars"], 0)

    def test_fake_and_tiny_and_oversized_images_are_rejected_before_any_model_call(self):
        with patch("sie_service.extract_item") as extract:
            for data, code in [
                (b"not an image at all", "UNSUPPORTED_TYPE"),
                (b"\xff\xd8\xff" + b"garbage" * 10, "INVALID_IMAGE"),
            ]:
                with self.assertRaises(media_service.MediaError) as raised:
                    media_service.process("image", data)
                self.assertEqual(raised.exception.code, code)
            buffer = io.BytesIO()
            Image.new("RGB", (20, 20)).save(buffer, format="PNG")
            with self.assertRaises(media_service.MediaError) as raised:
                media_service.process("image", buffer.getvalue())
            self.assertEqual(raised.exception.code, "IMAGE_TOO_SMALL")
            with patch.dict(os.environ, {"MEDIA_IMAGE_MAX_BYTES": "100"}):
                with self.assertRaises(media_service.MediaError) as raised:
                    media_service.process("image", order_photo())
            self.assertEqual(raised.exception.code, "FILE_TOO_LARGE")
            extract.assert_not_called()

    @patch.dict(os.environ, {"SIE_VISION_MODEL": "Qwen/Qwen3-VL-8B-Instruct"})
    @patch("sie_service.chat_with_image")
    @patch("sie_service.extract_item")
    def test_vision_is_used_only_when_ocr_reads_almost_nothing(self, extract, vision):
        vision.return_value = ("Aashirvaad Atta 10kg", {"operation": "vision"})
        extract.return_value = ocr_result("Basmati Rice - 20 bags")
        self.assertEqual(media_service.process("image", order_photo()).method, "ocr")
        vision.assert_not_called()

        extract.return_value = ocr_result("")
        result = media_service.process("image", order_photo())
        self.assertEqual(result.method, "vision")
        self.assertEqual(result.text, "Aashirvaad Atta 10kg")

    @patch.dict(os.environ, {"SIE_VISION_MODEL": "Qwen/Qwen3.8-27B-FP8"})
    @patch("sie_service.get_sie_client")
    def test_image_is_never_sent_to_a_text_only_model(self, get_client):
        sie_service._model_capabilities.clear()
        get_client.return_value.get_model.return_value = {"inputs": ["text"]}
        with self.assertRaisesRegex(RuntimeError, "does not declare image input"):
            sie_service.chat_with_image("describe", b"jpeg", "image/jpeg")
        get_client.return_value.chat_completions.assert_not_called()
        sie_service._model_capabilities.clear()


@patch.dict(os.environ, MODELS)
class AudioTests(unittest.TestCase):
    def stt(self, text, language):
        return ({"data": {"text": text, "language": language, "duration_ms": 4200}}, {"operation": "stt", "request_id": "req-a"})

    @patch("media_service.ffmpeg_binary", return_value="/usr/bin/ffmpeg")
    @patch("sie_service.extract_item")
    def test_clear_english_voice_note(self, extract, _ffmpeg):
        extract.return_value = self.stt("Send me twenty bags of basmati rice and five tins of sunflower oil.", "en")
        with fake_normalize():
            result = media_service.process("audio", ogg_opus(4.2))
        self.assertEqual(result.language, "en")
        self.assertIn("twenty bags", result.text)
        item = extract.call_args.args[1]
        # WhatsApp OGG/Opus is converted to WAV before Whisper sees it.
        self.assertEqual(item["audio"]["format"], "wav")
        self.assertIn("converted_from_ogg", result.warnings)
        self.assertEqual(result.quality["durationSeconds"], 4.2)

    @patch("media_service.ffmpeg_binary", return_value=None)
    @patch("sie_service.extract_item")
    def test_hindi_and_telugu_transcripts_keep_detected_language(self, extract, _ffmpeg):
        for text, language in [("बीस बोरी बासमती चावल भेजो", "hi"), ("ఇరవై బస్తాల బాస్మతి బియ్యం పంపండి", "te")]:
            extract.return_value = self.stt(text, language)
            result = media_service.process("audio", wav_bytes(2))
            self.assertEqual(result.language, language)
            self.assertEqual(result.text, text)

    @patch("media_service.ffmpeg_binary", return_value=None)
    @patch("sie_service.extract_item")
    def test_noise_only_audio_is_flagged_no_speech(self, extract, _ffmpeg):
        extract.return_value = self.stt("", None)
        result = media_service.process("audio", wav_bytes(2))
        self.assertIn("no_speech", result.warnings)

    @patch("sie_service.extract_item")
    def test_long_unsupported_and_amr_audio_are_rejected_before_any_model_call(self, extract):
        # 600 s of OGG is rejected from its granule position before any conversion.
        with self.assertRaises(media_service.MediaError) as raised:
            media_service.process("audio", ogg_opus(600))
        self.assertEqual(raised.exception.code, "AUDIO_TOO_LONG")
        with self.assertRaises(media_service.MediaError) as raised:
            media_service.process("audio", b"\x00\x01random bytes" * 20)
        self.assertEqual(raised.exception.code, "UNSUPPORTED_AUDIO")
        with patch.dict(os.environ, {"FFMPEG_PATH": ""}), patch("shutil.which", return_value=None):
            with self.assertRaises(media_service.MediaError) as raised:
                media_service.process("audio", b"#!AMR\n" + b"\x00" * 100)
        self.assertEqual(raised.exception.code, "UNSUPPORTED_AUDIO")
        extract.assert_not_called()

    def test_ogg_opus_duration_parser(self):
        self.assertAlmostEqual(media_service.ogg_duration_seconds(ogg_opus(12.5)), 12.5, places=2)


@patch.dict(os.environ, MODELS)
class PdfTests(unittest.TestCase):
    @patch("sie_service.extract_item")
    def test_text_pdf_uses_pymupdf_without_any_model_call(self, extract):
        result = media_service.process("pdf", text_pdf(["Purchase order\nBasmati Rice 25kg - 20 bags\nToor Dal - 10 bags"]))
        self.assertEqual(result.method, "text")
        self.assertIn("--- Page 1 ---", result.text)
        self.assertIn("Toor Dal - 10 bags", result.text)
        extract.assert_not_called()

    def test_product_table_is_extracted_as_markdown(self):
        result = media_service.process("pdf", table_pdf())
        self.assertIn("| RICE-BAS-25 | Basmati Rice 25kg | 20 | bag |", result.text)

    @patch("sie_service.extract_item")
    def test_multi_page_pdf_keeps_page_numbers(self, extract):
        result = media_service.process("pdf", text_pdf(["Page one: Basmati Rice 20 bags", "Page two: Sunflower Oil 5 tins"]))
        self.assertEqual([page["page"] for page in result.pages], [1, 2])
        self.assertIn("--- Page 2 ---\nPage two", result.text)

    @patch("sie_service.extract_item")
    def test_scanned_pdf_pages_go_to_ocr_within_the_page_limit(self, extract):
        extract.return_value = ocr_result("Basmati Rice 20 bags")
        with patch.dict(os.environ, {"MEDIA_PDF_MAX_OCR_PAGES": "2"}):
            result = media_service.process("pdf", scanned_pdf(3))
        self.assertEqual(extract.call_count, 2)
        self.assertEqual(result.method, "ocr")
        self.assertIn("ocr_limit_reached_page_3", result.warnings)
        self.assertEqual(result.quality["ocrPages"], 2)

    def test_malformed_encrypted_oversized_and_long_pdfs_are_rejected(self):
        document = pymupdf.open()
        document.new_page().insert_text((72, 72), "secret order")
        encrypted = document.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw="pw", owner_pw="pw2")
        cases = [
            (b"%PDF-1.7 broken" + b"\x00" * 50, "MALFORMED_PDF"),
            (encrypted, "ENCRYPTED_PDF"),
            (b"not a pdf", "UNSUPPORTED_TYPE"),
        ]
        for data, code in cases:
            with self.assertRaises(media_service.MediaError) as raised:
                media_service.process("pdf", data)
            self.assertEqual(raised.exception.code, code)
        with patch.dict(os.environ, {"MEDIA_PDF_MAX_PAGES": "2"}):
            with self.assertRaises(media_service.MediaError) as raised:
                media_service.process("pdf", text_pdf(["a", "b", "c"]))
        self.assertEqual(raised.exception.code, "TOO_MANY_PAGES")
        with patch.dict(os.environ, {"MEDIA_PDF_MAX_BYTES": "100"}):
            with self.assertRaises(media_service.MediaError) as raised:
                media_service.process("pdf", text_pdf(["x"]))
        self.assertEqual(raised.exception.code, "FILE_TOO_LARGE")


@patch.dict(os.environ, MODELS)
class EndpointTests(unittest.TestCase):
    def test_media_errors_are_returned_as_data_not_retried(self):
        response = app_module.media_extract(
            app_module.MediaExtractionRequest(kind="pdf", data=base64.b64encode(b"not a pdf").decode())
        )
        self.assertFalse(response["ok"])
        self.assertEqual(response["errorCode"], "UNSUPPORTED_TYPE")

    def test_invalid_base64_is_rejected(self):
        with self.assertRaises(app_module.HTTPException) as raised:
            app_module.media_extract(app_module.MediaExtractionRequest(kind="image", data="@@@"))
        self.assertEqual(raised.exception.status_code, 400)

    def test_source_guidance_is_added_to_the_extraction_prompt(self):
        prompt = app_module.build_order_extraction_prompt("twenty bags rice", [], "voice_transcript")
        self.assertIn("transcript of a voice note", prompt)
        self.assertNotIn("transcript of a voice note", app_module.build_order_extraction_prompt("x"))

    @patch("app.generate_text")
    def test_edit_order_applies_corrections_and_drops_unknown_indexes(self, generate):
        generate.return_value = (
            '{"understood":true,"items":[{"sourceIndex":0,"requestedName":"Basmati Rice","quantity":25,"unit":"bag"},'
            '{"sourceIndex":9,"requestedName":"Toor Dal","quantity":10,"unit":"bag"}]}'
        )
        result = app_module.edit_order(app_module.EditOrderRequest(
            items=[app_module.DraftLine(requestedName="Basmati Rice", quantity=20, unit="bag"),
                   app_module.DraftLine(requestedName="Sunflower Oil", quantity=5, unit="tin")],
            correction="Change rice to 25 bags, remove oil and add 10 bags of toor dal",
        ))
        self.assertEqual(result.items[0].quantity, 25)
        self.assertIsNone(result.items[1].sourceIndex)
        self.assertEqual(len(result.items), 2)

    def test_config_reports_models_without_secrets(self):
        with patch.dict(os.environ, {"SIE_API_KEY": "sk-sie-secret-value"}):
            import asyncio

            payload = asyncio.run(app_module.config())
        self.assertTrue(payload["models"]["apiKeyConfigured"])
        self.assertNotIn("sk-sie-secret-value", str(payload))


if __name__ == "__main__":
    unittest.main()
