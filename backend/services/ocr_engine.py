"""Hybrid OCR engine: digital PDF fast path, RapidOCR + preprocessing, WinSDK fallback, optional Vision AI."""

from __future__ import annotations

import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import io
import json
import logging
from pathlib import Path
import re
import threading
from typing import Any

import cv2
import numpy as np
import pdfplumber

from backend.config import settings
from backend.services.image_preprocess import downscale_image, load_images_for_ocr, preprocess_for_ocr

logger = logging.getLogger(__name__)

_MAX_PAGES = 3
_PDF_TEXT_MIN_CHARS = 40
_SPARSE_OCR_MIN_CHARS = 40
_LOW_AVG_CONF_THRESHOLD = 0.65
_FAST_OCR_MAX_DIM = 1280
_PAGE_TOTAL_RE = re.compile(r"\b(?:total|grand\s+total|payable|net\s+amount|amount\s+due|balance\s+due)\b", re.IGNORECASE)

_RAPIDOCR_LOCK = threading.Lock()
_RAPIDOCR_INSTANCE: Any | None = None

_AI_JSON_PROMPT = """Extract structured invoice/receipt fields as a single JSON object.
Use ONLY valid JSON (no markdown fences) with these exact keys:
{
  "merchant_name": string or null,
  "invoice_number": string or null,
  "invoice_date": "YYYY-MM-DD" string or null,
  "currency": 3-letter ISO currency code like "INR" or "USD" or null,
  "gstin": 15-character Indian GSTIN string or null,
  "subtotal": number or null,
  "cgst_amount": number or null,
  "sgst_amount": number or null,
  "igst_amount": number or null,
  "other_tax_amount": number or null,
  "total_tax": number or null,
  "total_amount": number or null,
  "line_items": [
    {
      "description": string,
      "quantity": number,
      "unit_price": number,
      "tax_rate": number,
      "total_price": number
    }
  ]
}
If a scalar field is absent, set it to null. If no line items are visible, return [].
"""


@dataclass
class OcrLine:
    """Single recognized line of text with confidence score and optional 4-point polygon bbox."""

    text: str
    confidence: float
    bbox: list[list[float]] | None = None


@dataclass
class OcrResult:
    """Structured OCR output consumed by the invoice parser and review API."""

    raw_text: str
    lines: list[OcrLine]
    ocr_source: str
    ai_fields: dict[str, Any] | None = None


def _get_rapidocr() -> Any:
    """Return a thread-safe lazily initialized RapidOCR singleton (lazy import saves RAM)."""
    global _RAPIDOCR_INSTANCE
    if _RAPIDOCR_INSTANCE is None:
        with _RAPIDOCR_LOCK:
            if _RAPIDOCR_INSTANCE is None:
                from rapidocr_onnxruntime import RapidOCR

                _RAPIDOCR_INSTANCE = RapidOCR()
    return _RAPIDOCR_INSTANCE


def _non_whitespace_len(text: str) -> int:
    """Count non-whitespace characters in a string."""
    return len(re.sub(r"\s+", "", text))


def _lines_non_whitespace_len(lines: list[OcrLine]) -> int:
    """Count total non-whitespace characters across OcrLine items."""
    return sum(_non_whitespace_len(line.text) for line in lines)


def _score_ocr_lines(lines: list[OcrLine]) -> float:
    """Score extracted OCR lines by character yield weighted by line confidence."""
    score = 0.0
    for line in lines:
        chars = _non_whitespace_len(line.text)
        if chars == 0:
            continue
        weight = max(0.1, float(line.confidence))
        if line.confidence < 0.65:
            weight *= 0.5
        score += chars * weight
    return score


def _normalize_bbox(raw_bbox: Any) -> list[list[float]] | None:
    """Convert a 4-point bounding polygon to list[list[float]], or None if invalid."""
    if not raw_bbox or len(raw_bbox) < 4:
        return None
    try:
        return [[float(pt[0]), float(pt[1])] for pt in raw_bbox[:4]]
    except (TypeError, ValueError, IndexError):
        return None


def _group_boxes_into_lines(raw_items: list[tuple[list[list[float]] | None, str, float]]) -> list[OcrLine]:
    """Group same-row horizontal OCR boxes left-to-right into unified OcrLine entries."""
    if not raw_items:
        return []

    positioned: list[dict[str, Any]] = []
    unpositioned: list[OcrLine] = []

    for bbox, text, conf in raw_items:
        cleaned = " ".join(text.split()).strip()
        if not cleaned:
            continue
        clamped_conf = max(0.0, min(1.0, float(conf)))
        if bbox is None:
            unpositioned.append(OcrLine(text=cleaned, confidence=clamped_conf, bbox=None))
            continue

        xs = [pt[0] for pt in bbox]
        ys = [pt[1] for pt in bbox]
        x_min, x_max = min(xs), max(xs)
        y_min, y_max = min(ys), max(ys)
        positioned.append(
            {
                "text": cleaned,
                "conf": clamped_conf,
                "bbox": bbox,
                "x_min": x_min,
                "x_max": x_max,
                "y_min": y_min,
                "y_max": y_max,
                "y_center": (y_min + y_max) / 2.0,
                "height": max(1.0, y_max - y_min),
            }
        )

    positioned.sort(key=lambda item: (item["y_center"], item["x_min"]))

    rows: list[list[dict[str, Any]]] = []
    row_centers: list[float] = []
    row_heights: list[float] = []

    for item in positioned:
        placed = False
        # Check the most recent rows first since items are sorted top-to-bottom.
        for idx in range(len(rows) - 1, -1, -1):
            tol = 0.5 * min(item["height"], row_heights[idx])
            if abs(item["y_center"] - row_centers[idx]) <= max(4.0, tol):
                rows[idx].append(item)
                count = len(rows[idx])
                row_centers[idx] = sum(elem["y_center"] for elem in rows[idx]) / count
                row_heights[idx] = sum(elem["height"] for elem in rows[idx]) / count
                placed = True
                break
        if not placed:
            rows.append([item])
            row_centers.append(item["y_center"])
            row_heights.append(item["height"])

    grouped_lines: list[OcrLine] = []
    for row in rows:
        row.sort(key=lambda elem: elem["x_min"])
        joined_text = " ".join(elem["text"] for elem in row)
        total_weight = sum(max(1, _non_whitespace_len(elem["text"])) for elem in row)
        weighted_conf = (
            sum(elem["conf"] * max(1, _non_whitespace_len(elem["text"])) for elem in row)
            / total_weight
        )
        r_x_min = min(elem["x_min"] for elem in row)
        r_x_max = max(elem["x_max"] for elem in row)
        r_y_min = min(elem["y_min"] for elem in row)
        r_y_max = max(elem["y_max"] for elem in row)
        merged_bbox = [
            [float(r_x_min), float(r_y_min)],
            [float(r_x_max), float(r_y_min)],
            [float(r_x_max), float(r_y_max)],
            [float(r_x_min), float(r_y_max)],
        ]
        grouped_lines.append(
            OcrLine(
                text=joined_text,
                confidence=round(weighted_conf, 4),
                bbox=merged_bbox,
            )
        )

    grouped_lines.extend(unpositioned)
    return grouped_lines


def _extract_digital_pdf_text(file_path: Path) -> OcrResult | None:
    """Fast path for digital PDFs with embedded text using pdfplumber (first 3 pages)."""
    try:
        pdf_bytes = file_path.read_bytes()
        if not pdf_bytes:
            return None

        lines: list[OcrLine] = []
        with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
            for page in pdf.pages[:_MAX_PAGES]:
                page_text = page.extract_text() or ""
                for raw_line in page_text.splitlines():
                    cleaned = raw_line.strip()
                    if cleaned:
                        lines.append(OcrLine(text=cleaned, confidence=0.99, bbox=None))

        raw_text = "\n".join(line.text for line in lines)
        if _non_whitespace_len(raw_text) >= _PDF_TEXT_MIN_CHARS:
            return OcrResult(
                raw_text=raw_text,
                lines=lines,
                ocr_source="pdf_text",
                ai_fields=None,
            )
    except Exception:
        logger.warning("pdfplumber fast path failed for %s; falling back to raster OCR", file_path, exc_info=True)
    return None


def _run_rapidocr_on_image(engine: Any, image_bgr: np.ndarray) -> list[OcrLine]:
    """Run RapidOCR on a single BGR numpy array and group boxes into horizontal lines."""
    result, _elapse = engine(image_bgr)
    if not result:
        return []

    raw_items: list[tuple[list[list[float]] | None, str, float]] = []
    for entry in result:
        if not entry or len(entry) < 3:
            continue
        raw_bbox, text, score = entry[0], entry[1], entry[2]
        if text is None:
            continue
        try:
            conf = float(score)
        except (TypeError, ValueError):
            conf = 0.0
        raw_items.append((_normalize_bbox(raw_bbox), str(text), conf))

    return _group_boxes_into_lines(raw_items)


def _run_rapidocr_pages(images: list[np.ndarray]) -> list[OcrLine]:
    """Extract lines from up to 3 page images using downscaled single-pass RapidOCR with selective fallback."""
    engine = _get_rapidocr()
    all_lines: list[OcrLine] = []

    for page_idx, raw_bgr in enumerate(images[:_MAX_PAGES]):
        image_bgr = downscale_image(raw_bgr, max_dim=_FAST_OCR_MAX_DIM)
        raw_lines = _run_rapidocr_on_image(engine, image_bgr)
        raw_chars = _lines_non_whitespace_len(raw_lines)
        raw_avg_conf = (
            sum(line.confidence for line in raw_lines) / len(raw_lines)
            if raw_lines
            else 0.0
        )

        # Run expensive preprocessing + 2nd OCR pass only when pass 1 is genuinely poor
        needs_preprocess = (
            not raw_lines
            or raw_chars < _SPARSE_OCR_MIN_CHARS
            or raw_avg_conf < _LOW_AVG_CONF_THRESHOLD
        )

        if needs_preprocess:
            try:
                preprocessed_bgr = preprocess_for_ocr(image_bgr)
                prep_lines = _run_rapidocr_on_image(engine, preprocessed_bgr)
                chosen = prep_lines if _score_ocr_lines(prep_lines) > _score_ocr_lines(raw_lines) else raw_lines
            except Exception:
                logger.debug("Preprocessing fallback failed; keeping raw RapidOCR lines", exc_info=True)
                chosen = raw_lines
        else:
            chosen = raw_lines

        all_lines.extend(chosen)

        # Stop early after page 1 of a scanned PDF if it already contains rich text + total line
        if page_idx == 0 and len(images) > 1:
            page_text = "\n".join(line.text for line in chosen)
            if _non_whitespace_len(page_text) >= 100 and _PAGE_TOTAL_RE.search(page_text):
                break

    return all_lines


async def _winsdk_recognize_bgr(image_bgr: np.ndarray) -> list[OcrLine]:
    """Run Windows Runtime OCR on a single BGR numpy image."""
    import winsdk.windows.graphics.imaging as wimg
    import winsdk.windows.media.ocr as wocr
    import winsdk.windows.security.cryptography as wcrypt

    engine = wocr.OcrEngine.try_create_from_user_profile_languages()
    if engine is None:
        return []

    bgra = cv2.cvtColor(np.ascontiguousarray(image_bgr), cv2.COLOR_BGR2BGRA)
    height, width = bgra.shape[:2]
    buf = wcrypt.CryptographicBuffer.create_from_byte_array(bgra.tobytes())
    bitmap = wimg.SoftwareBitmap.create_copy_from_buffer(
        buf,
        wimg.BitmapPixelFormat.BGRA8,
        width,
        height,
        wimg.BitmapAlphaMode.PREMULTIPLIED,
    )
    try:
        ocr_res = await engine.recognize_async(bitmap)
    finally:
        bitmap.close()

    lines: list[OcrLine] = []
    for win_line in ocr_res.lines:
        text = " ".join(str(win_line.text).split()).strip()
        if not text:
            continue
        bbox: list[list[float]] | None = None
        words = list(win_line.words) if getattr(win_line, "words", None) else []
        if words:
            x_min = min(float(w.bounding_rect.x) for w in words)
            y_min = min(float(w.bounding_rect.y) for w in words)
            x_max = max(float(w.bounding_rect.x + w.bounding_rect.width) for w in words)
            y_max = max(float(w.bounding_rect.y + w.bounding_rect.height) for w in words)
            bbox = [
                [x_min, y_min],
                [x_max, y_min],
                [x_max, y_max],
                [x_min, y_max],
            ]
        lines.append(OcrLine(text=text, confidence=0.85, bbox=bbox))
    return lines


def _run_coro_sync(coro_fn: Any, *args: Any) -> Any:
    """Execute an async coroutine safely whether or not an event loop is already running."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro_fn(*args))

    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(lambda: asyncio.run(coro_fn(*args)))
        return future.result()


def _run_windows_ocr_pages(images: list[np.ndarray]) -> list[OcrLine]:
    """Fallback to Windows native OCR when RapidOCR fails or produces no text."""
    async def _recognize_all() -> list[OcrLine]:
        collected: list[OcrLine] = []
        for image_bgr in images[:_MAX_PAGES]:
            raw_lines = await _winsdk_recognize_bgr(image_bgr)
            if _lines_non_whitespace_len(raw_lines) >= _SPARSE_OCR_MIN_CHARS:
                collected.extend(raw_lines)
                continue

            try:
                preprocessed = preprocess_for_ocr(image_bgr)
                prep_lines = await _winsdk_recognize_bgr(preprocessed)
            except Exception:
                collected.extend(raw_lines)
                continue

            if _score_ocr_lines(prep_lines) > _score_ocr_lines(raw_lines):
                collected.extend(prep_lines)
            else:
                collected.extend(raw_lines)
        return collected

    try:
        return _run_coro_sync(_recognize_all)
    except Exception:
        logger.warning("Windows OCR fallback failed", exc_info=True)
        return []


def _encode_pages_as_jpeg(images: list[np.ndarray], max_pages: int = 2, quality: int = 82) -> list[bytes]:
    """Encode up to max_pages BGR arrays as compact JPEG bytes capped at 1280px for fast Vision AI upload."""
    encoded: list[bytes] = []
    for image_bgr in images[:max_pages]:
        resized = downscale_image(image_bgr, max_dim=_FAST_OCR_MAX_DIM)
        ok, buf = cv2.imencode(".jpg", resized, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
        if ok:
            encoded.append(buf.tobytes())
    return encoded


def _synthesize_text_from_ai_fields(fields: dict[str, Any]) -> str:
    """Build a compact readable raw_ocr_text string when Vision AI skips local OCR."""
    lines: list[str] = []
    for label, key in (
        ("Merchant", "merchant_name"),
        ("Invoice No", "invoice_number"),
        ("Date", "invoice_date"),
        ("Currency", "currency"),
        ("GSTIN", "gstin"),
        ("Subtotal", "subtotal"),
        ("CGST", "cgst_amount"),
        ("SGST", "sgst_amount"),
        ("IGST", "igst_amount"),
        ("Other Tax", "other_tax_amount"),
        ("Total Tax", "total_tax"),
        ("Total", "total_amount"),
    ):
        val = fields.get(key)
        if val not in (None, ""):
            lines.append(f"{label}: {val}")
    for item in fields.get("line_items") or []:
        if isinstance(item, dict) and item.get("description"):
            lines.append(
                f"- {item.get('description')} x{item.get('quantity', 1)} = {item.get('total_price', 0)}"
            )
    return "\n".join(lines)


def _parse_ai_json(raw_payload: str) -> dict[str, Any] | None:
    """Parse structured JSON returned by a Vision LLM, stripping optional markdown fences."""
    text = raw_payload.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```$", "", text)
    parsed = json.loads(text)
    if not isinstance(parsed, dict):
        return None
    has_signal = any(
        parsed.get(key) not in (None, "", [])
        for key in ("merchant_name", "total_amount", "invoice_number", "invoice_date", "line_items")
    )
    return parsed if has_signal else None


def _extract_with_gemini(api_key: str, page_jpegs: list[bytes], raw_text: str) -> dict[str, Any] | None:
    """Call Google Gemini via google.genai with a strict 15s timeout."""
    from google import genai
    from google.genai import types

    client = genai.Client(
        api_key=api_key,
        http_options=types.HttpOptions(timeout=15000),
    )
    prompt = _AI_JSON_PROMPT
    if raw_text.strip():
        prompt = f"{_AI_JSON_PROMPT}\nLocal OCR text hint:\n{raw_text[:4000]}"

    contents: list[Any] = [prompt]
    for jpg_bytes in page_jpegs:
        contents.append(types.Part.from_bytes(data=jpg_bytes, mime_type="image/jpeg"))

    response = client.models.generate_content(
        model="gemini-3.5-flash-lite",
        contents=contents,
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            temperature=0.0,
        ),
    )
    if not getattr(response, "text", None):
        return None
    return _parse_ai_json(response.text)


def _extract_with_openai(api_key: str, page_jpegs: list[bytes], raw_text: str) -> dict[str, Any] | None:
    """Call OpenAI Vision via openai SDK with a strict 15s timeout."""
    from openai import OpenAI

    client = OpenAI(api_key=api_key, timeout=15.0)
    prompt = _AI_JSON_PROMPT
    if raw_text.strip():
        prompt = f"{_AI_JSON_PROMPT}\nLocal OCR text hint:\n{raw_text[:4000]}"

    content_parts: list[dict[str, Any]] = [{"type": "text", "text": prompt}]
    for jpg_bytes in page_jpegs:
        b64 = base64.b64encode(jpg_bytes).decode("ascii")
        content_parts.append(
            {
                "type": "image_url",
                "image_url": {"url": f"data:image/jpeg;base64,{b64}"},
            }
        )

    completion = client.chat.completions.create(
        model="gpt-4o-mini",
        temperature=0.0,
        response_format={"type": "json_object"},
        messages=[{"role": "user", "content": content_parts}],
    )
    msg_content = completion.choices[0].message.content if completion.choices else None
    if not msg_content:
        return None
    return _parse_ai_json(msg_content)


def _try_vision_ai_enhancement(images: list[np.ndarray], raw_text: str) -> dict[str, Any] | None:
    """Attempt optional Vision AI structured extraction using configured Gemini or OpenAI keys."""
    gemini_key = (settings.GEMINI_API_KEY or "").strip()
    openai_key = (settings.OPENAI_API_KEY or "").strip()
    if not gemini_key and not openai_key:
        return None

    page_jpegs = _encode_pages_as_jpeg(images, max_pages=2)
    if not page_jpegs:
        return None

    if gemini_key:
        try:
            fields = _extract_with_gemini(gemini_key, page_jpegs, raw_text)
            if fields:
                return fields
        except Exception:
            logger.warning("Gemini Vision AI extraction failed; falling back", exc_info=True)

    if openai_key:
        try:
            fields = _extract_with_openai(openai_key, page_jpegs, raw_text)
            if fields:
                return fields
        except Exception:
            logger.warning("OpenAI Vision AI extraction failed; falling back", exc_info=True)

    return None


def extract_text_from_file(file_path: Path, use_ai: bool = True) -> OcrResult:
    """Extract invoice text/fields: digital PDF -> Vision AI (when key configured) -> fast local OCR."""
    path = Path(file_path)
    if not path.exists() or not path.is_file():
        raise FileNotFoundError(f"Invoice file not found: {path}")

    # 1. Digital PDF fast path (<0.1s)
    if path.suffix.lower() == ".pdf":
        digital_result = _extract_digital_pdf_text(path)
        if digital_result is not None:
            return digital_result

    images = load_images_for_ocr(path)[:_MAX_PAGES]
    if not images:
        return OcrResult(raw_text="", lines=[], ocr_source="rapidocr", ai_fields=None)

    # 2. Vision-AI-first fast path when API key is configured (skips slow local RapidOCR)
    has_ai_key = bool((settings.GEMINI_API_KEY or "").strip() or (settings.OPENAI_API_KEY or "").strip())
    if use_ai and has_ai_key:
        ai_fields = _try_vision_ai_enhancement(images, "")
        if ai_fields:
            ai_text = _synthesize_text_from_ai_fields(ai_fields)
            ai_lines = [OcrLine(text=ln, confidence=0.95, bbox=None) for ln in ai_text.splitlines() if ln.strip()]
            return OcrResult(
                raw_text=ai_text,
                lines=ai_lines,
                ocr_source="hybrid_ai",
                ai_fields=ai_fields,
            )

    # 3. Fast single-pass local RapidOCR (downscaled to 1280px max dim)
    lines: list[OcrLine] = []
    ocr_source = "rapidocr"

    try:
        lines = _run_rapidocr_pages(images)
    except Exception:
        logger.warning("RapidOCR failed for %s; falling back to Windows OCR", path, exc_info=True)
        lines = []

    # 4. Windows OCR fallback if RapidOCR failed or returned empty text
    if _lines_non_whitespace_len(lines) == 0:
        win_lines = _run_windows_ocr_pages(images)
        if _lines_non_whitespace_len(win_lines) > 0:
            lines = win_lines
            ocr_source = "windows_ocr"

    raw_text = "\n".join(line.text for line in lines)
    return OcrResult(
        raw_text=raw_text,
        lines=lines,
        ocr_source=ocr_source,
        ai_fields=None,
    )
