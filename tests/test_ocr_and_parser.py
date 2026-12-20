"""Integration and unit tests for Phase 2 OCR pipeline, invoice/GST parser, and staging confirm flow."""

from __future__ import annotations

import asyncio
import hashlib
import io
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient
from fpdf import FPDF
from PIL import Image, ImageDraw, ImageFont
from sqlalchemy.orm import Session

from backend.config import settings
from backend.models import Expense, ExpenseLineItem
from backend.services import ocr_engine
from backend.services.image_preprocess import load_images_for_ocr, preprocess_for_ocr
from backend.services.invoice_parser import parse_invoice
from backend.services.ocr_engine import OcrLine, OcrResult, extract_text_from_file

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
PDF_MAGIC = b"%PDF-"


def _register_and_get_context(
    client: TestClient,
    email: str,
    full_name: str = "Phase Two Tester",
    default_currency: str = "INR",
) -> tuple[dict[str, str], int, dict[str, int]]:
    reg_resp = client.post(
        "/api/auth/register",
        json={
            "full_name": full_name,
            "email": email,
            "password": "Password123!",
            "default_currency": default_currency,
        },
    )
    assert reg_resp.status_code == 201, reg_resp.text
    reg_data = reg_resp.json()
    headers = {"Authorization": f"Bearer {reg_data['access_token']}"}
    cats_resp = client.get("/api/categories/", headers=headers)
    assert cats_resp.status_code == 200
    cat_map = {cat["name"]: cat["id"] for cat in cats_resp.json()}
    return headers, reg_data["user"]["id"], cat_map


def _load_clear_font(size: int = 28) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for candidate in (
        r"C:\Windows\Fonts\arial.ttf",
        r"C:\Windows\Fonts\calibri.ttf",
        r"C:\Windows\Fonts\consola.ttf",
    ):
        if Path(candidate).is_file():
            return ImageFont.truetype(candidate, size=size)
    return ImageFont.load_default(size=size)


def _generate_synthetic_gst_receipt_png() -> bytes:
    """Render a crisp, high-contrast synthetic Indian GST invoice PNG via Pillow."""
    font = _load_clear_font(28)
    img = Image.new("RGB", (1250, 900), color=(255, 255, 255))
    draw = ImageDraw.Draw(img)
    y = 48
    for line in (
        "Apex Fresh Supermart",
        "TAX INVOICE",
        "GSTIN: 29AABCA5678F1Z5",
        "Invoice No: AFS-2026-408",
        "Invoice Date: 14/10/2026",
    ):
        draw.text((60, y), line, fill=(10, 10, 10), font=font)
        y += 54

    y += 20
    rows = [
        ("Item", "Qty", "Rate", "Amount"),
        ("Organic Basmati Rice", "2", "150.00", "300.00"),
        ("Cold Pressed Oil", "1", "200.00", "200.00"),
        ("Arabica Coffee Beans", "1", "500.00", "500.00"),
    ]
    for desc, qty, rate, amt in rows:
        draw.text((60, y), desc, fill=(10, 10, 10), font=font)
        draw.text((600, y), qty, fill=(10, 10, 10), font=font)
        draw.text((760, y), rate, fill=(10, 10, 10), font=font)
        draw.text((960, y), amt, fill=(10, 10, 10), font=font)
        y += 54

    y += 20
    for label, val in (
        ("Sub Total:", "Rs. 1000.00"),
        ("CGST @ 9%:", "Rs. 90.00"),
        ("SGST @ 9%:", "Rs. 90.00"),
        ("Grand Total:", "Rs. 1180.00"),
    ):
        draw.text((60, y), label, fill=(10, 10, 10), font=font)
        draw.text((900, y), val, fill=(10, 10, 10), font=font)
        y += 54

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _generate_digital_gst_pdf() -> bytes:
    """Generate a selectable-text digital GST invoice PDF via fpdf2."""
    pdf = FPDF()
    pdf.set_auto_page_break(auto=True, margin=15)
    pdf.add_page()
    pdf.set_font("Helvetica", style="B", size=16)
    pdf.cell(0, 10, "CloudNova Electronics Pvt Ltd", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("Helvetica", size=11)
    for row in (
        "TAX INVOICE",
        "GSTIN: 27AADCC9876K1Z2",
        "Invoice No: CNE-2026-991",
        "Invoice Date: 2026-10-18",
        "",
        "Item Description   Qty   Rate   Amount",
        "USB-C Docking Station   2   1200.00   2400.00",
        "Ergonomic Wireless Mouse   2   800.00   1600.00",
        "",
        "Sub Total: Rs. 4000.00",
        "CGST @ 9%: Rs. 360.00",
        "SGST @ 9%: Rs. 360.00",
        "Grand Total: Rs. 4720.00",
    ):
        pdf.cell(0, 8, row, new_x="LMARGIN", new_y="NEXT")
    return bytes(pdf.output())


def _generate_multipage_digital_pdf(page_count: int = 4) -> bytes:
    pdf = FPDF()
    pdf.set_font("Helvetica", size=12)
    for page_idx in range(1, page_count + 1):
        pdf.add_page()
        pdf.cell(
            0,
            10,
            f"Page {page_idx} Invoice Sample Item Row Rs. {page_idx * 100}.00",
            new_x="LMARGIN",
            new_y="NEXT",
        )
    return bytes(pdf.output())


def _generate_image_only_pdf(png_bytes: bytes, tmp_path: Path) -> Path:
    """Create a PDF whose page contains only a raster image and no embedded text."""
    img_path = tmp_path / "embedded_receipt.png"
    img_path.write_bytes(png_bytes)

    pdf = FPDF()
    pdf.add_page()
    pdf.image(str(img_path), x=10, y=10, w=185)
    pdf_path = tmp_path / "scanned_receipt.pdf"
    pdf_path.write_bytes(bytes(pdf.output()))
    return pdf_path


# ---------------------------------------------------------------------------
# End-to-End OCR Batch, Staging Safety, Preview, Delete, and Confirm Flow
# ---------------------------------------------------------------------------


def test_extract_batch_staging_safety_preview_delete_and_confirm_flow(
    client: TestClient,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify multi-file OCR extraction, zero DB writes before confirm, isolation, delete, and confirm."""
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "")
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "")

    headers_a, user_a_id, cats_a = _register_and_get_context(client, "ocr_owner@example.com")
    headers_b, _, _ = _register_and_get_context(client, "ocr_other@example.com")

    png_bytes = _generate_synthetic_gst_receipt_png()
    pdf_bytes = _generate_digital_gst_pdf()
    expected_png_hash = hashlib.sha256(png_bytes).hexdigest()
    expected_pdf_hash = hashlib.sha256(pdf_bytes).hexdigest()

    extract_resp = client.post(
        "/api/ocr/extract-batch",
        files=[
            ("files", ("receipt_photo.png", png_bytes, "image/png")),
            ("files", ("cloudnova_invoice.pdf", pdf_bytes, "application/pdf")),
        ],
        headers=headers_a,
    )
    assert extract_resp.status_code == 200, extract_resp.text
    drafts = extract_resp.json()
    assert len(drafts) == 2

    png_draft, pdf_draft = drafts

    # Validate PNG draft extraction
    assert png_draft["original_filename"] == "receipt_photo.png"
    assert png_draft["ocr_source"] in ("rapidocr", "windows_ocr")
    assert "Apex" in png_draft["merchant_name"]
    assert png_draft["invoice_number"] is not None
    assert "408" in png_draft["invoice_number"]
    assert png_draft["invoice_date"] == "2026-10-14"
    assert png_draft["gstin"] == "29AABCA5678F1Z5"
    assert png_draft["cgst_amount"] == pytest.approx(90.0)
    assert png_draft["sgst_amount"] == pytest.approx(90.0)
    assert png_draft["total_tax"] == pytest.approx(180.0)
    assert png_draft["subtotal"] == pytest.approx(1000.0)
    assert png_draft["total_amount"] == pytest.approx(1180.0)
    assert len(png_draft["line_items"]) == 3
    assert png_draft["preview_url"] == f"/api/ocr/drafts/{png_draft['draft_id']}/preview"
    assert png_draft["file_hash"] == expected_png_hash
    for key in ("merchant_name", "invoice_number", "invoice_date", "total_amount", "total_tax", "gstin"):
        assert key in png_draft["confidences"]
        assert png_draft["confidences"][key]["level"] in ("high", "medium", "low")

    # Validate Digital PDF draft extraction
    assert pdf_draft["original_filename"] == "cloudnova_invoice.pdf"
    assert pdf_draft["ocr_source"] == "pdf_text"
    assert "CloudNova" in pdf_draft["merchant_name"]
    assert pdf_draft["invoice_number"] == "CNE-2026-991"
    assert pdf_draft["invoice_date"] == "2026-10-18"
    assert pdf_draft["gstin"] == "27AADCC9876K1Z2"
    assert pdf_draft["cgst_amount"] == pytest.approx(360.0)
    assert pdf_draft["sgst_amount"] == pytest.approx(360.0)
    assert pdf_draft["total_tax"] == pytest.approx(720.0)
    assert pdf_draft["subtotal"] == pytest.approx(4000.0)
    assert pdf_draft["total_amount"] == pytest.approx(4720.0)
    assert len(pdf_draft["line_items"]) == 2
    assert pdf_draft["preview_url"] == f"/api/ocr/drafts/{pdf_draft['draft_id']}/preview"
    assert pdf_draft["file_hash"] == expected_pdf_hash
    for key in ("merchant_name", "invoice_number", "invoice_date", "total_amount", "total_tax", "gstin"):
        assert key in pdf_draft["confidences"]
        assert pdf_draft["confidences"][key]["level"] in ("high", "medium", "low")

    # CRITICAL SAFETY CHECK: nothing enters expenses or expense_line_items before confirmation
    expenses_before = client.get("/api/expenses", headers=headers_a)
    assert expenses_before.status_code == 200
    assert expenses_before.json()["total"] == 0
    assert expenses_before.json()["items"] == []
    assert db_session.query(Expense).filter(Expense.user_id == user_a_id).count() == 0
    assert (
        db_session.query(ExpenseLineItem)
        .join(Expense, ExpenseLineItem.expense_id == Expense.id)
        .filter(Expense.user_id == user_a_id)
        .count()
        == 0
    )

    # Preview access for owner (PNG bytes) and isolation for another user (403/404)
    for draft in (png_draft, pdf_draft):
        owner_prev = client.get(draft["preview_url"], headers=headers_a)
        assert owner_prev.status_code == 200
        assert owner_prev.headers["content-type"].startswith("image/png")
        assert owner_prev.content.startswith(PNG_MAGIC)
        with Image.open(io.BytesIO(owner_prev.content)) as prev_img:
            assert prev_img.format == "PNG"
            assert prev_img.width > 0 and prev_img.height > 0

        other_prev = client.get(draft["preview_url"], headers=headers_b)
        assert other_prev.status_code in (403, 404)

    # Another user deleting owner's draft ID does NOT remove owner's staged files
    other_del = client.delete(f"/api/ocr/drafts/{pdf_draft['draft_id']}", headers=headers_b)
    assert other_del.status_code in (200, 403, 404)
    assert client.get(pdf_draft["preview_url"], headers=headers_a).status_code == 200

    # Owner deletes the PDF staged draft -> staging dir removed, DB still untouched
    pdf_staging_dir = Path(settings.STAGING_DIR) / str(user_a_id) / pdf_draft["draft_id"]
    assert pdf_staging_dir.is_dir()

    del_resp = client.delete(f"/api/ocr/drafts/{pdf_draft['draft_id']}", headers=headers_a)
    assert del_resp.status_code == 200
    assert del_resp.json() == {"deleted": True, "draft_id": pdf_draft["draft_id"]}
    assert not pdf_staging_dir.exists()
    assert client.get(pdf_draft["preview_url"], headers=headers_a).status_code == 404
    assert client.get("/api/expenses", headers=headers_a).json()["total"] == 0

    # Recheck-duplicate Phase 2 stub returns empty list
    recheck_resp = client.post(
        "/api/ocr/recheck-duplicate",
        json={
            "merchant_name": png_draft["merchant_name"],
            "invoice_number": png_draft["invoice_number"],
            "invoice_date": png_draft["invoice_date"],
            "total_amount": png_draft["total_amount"],
            "file_hash": png_draft["file_hash"],
        },
        headers=headers_a,
    )
    assert recheck_resp.status_code == 200
    assert recheck_resp.json() == []

    # Confirm the PNG draft with edited fields & line items
    png_staging_dir = Path(settings.STAGING_DIR) / str(user_a_id) / png_draft["draft_id"]
    assert png_staging_dir.is_dir()

    edited_items = [
        {
            "description": "Edited Organic Basmati Rice 5kg",
            "quantity": 2.0,
            "unit_price": 250.0,
            "tax_rate": 18.0,
            "total_price": 500.0,
        },
        {
            "description": "Edited Specialty Coffee Beans",
            "quantity": 1.0,
            "unit_price": 600.0,
            "tax_rate": 18.0,
            "total_price": 600.0,
        },
    ]
    confirm_payload = {
        "draft_id": png_draft["draft_id"],
        "merchant_name": "Apex Fresh Supermart (Verified)",
        "invoice_number": png_draft["invoice_number"],
        "invoice_date": png_draft["invoice_date"],
        "currency": "INR",
        "category_id": cats_a["Groceries"],
        "subtotal": 1100.0,
        "cgst_amount": 99.0,
        "sgst_amount": 99.0,
        "igst_amount": 0.0,
        "other_tax_amount": 0.0,
        "total_tax": 198.0,
        "total_amount": 1298.0,
        "gstin": png_draft["gstin"],
        "payment_method": "Credit Card",
        "notes": "Verified and adjusted line items",
        "line_items": edited_items,
        "duplicate_override": True,
    }
    confirm_resp = client.post("/api/expenses/confirm", json=confirm_payload, headers=headers_a)
    assert confirm_resp.status_code == 201, confirm_resp.text
    created = confirm_resp.json()

    assert created["merchant_name"] == "Apex Fresh Supermart (Verified)"
    assert created["total_amount"] == pytest.approx(1298.0)
    assert created["total_tax"] == pytest.approx(198.0)
    assert created["subtotal"] == pytest.approx(1100.0)
    assert created["category_id"] == cats_a["Groceries"]
    assert created["payment_method"] == "Credit Card"
    assert created["notes"] == "Verified and adjusted line items"
    assert created["duplicate_override"] is True
    assert created["ocr_source"] == png_draft["ocr_source"]
    assert created["raw_ocr_text"] == png_draft["raw_ocr_text"]
    assert len(created["raw_ocr_text"].strip()) > 20
    assert [li["description"] for li in created["line_items"]] == [
        "Edited Organic Basmati Rice 5kg",
        "Edited Specialty Coffee Beans",
    ]
    assert [li["total_price"] for li in created["line_items"]] == [500.0, 600.0]

    # Staging folder cleaned up and files moved to permanent uploads
    assert not png_staging_dir.exists()
    db_session.expire_all()
    exp_row = db_session.get(Expense, created["id"])
    assert exp_row is not None
    assert exp_row.file_path is not None and exp_row.file_path.startswith(f"uploads/{user_a_id}/")
    assert exp_row.preview_path is not None and exp_row.preview_path.startswith(f"uploads/{user_a_id}/")
    assert (Path(settings.STORAGE_DIR) / exp_row.file_path).is_file()
    assert (Path(settings.STORAGE_DIR) / exp_row.preview_path).is_file()

    # Permanent file and preview endpoints work and preserve original file bytes
    assert created["has_file"] is True
    assert created["file_url"] == f"/api/expenses/{created['id']}/file"
    assert created["preview_url"] == f"/api/expenses/{created['id']}/preview"

    file_resp = client.get(created["file_url"], headers=headers_a)
    assert file_resp.status_code == 200
    assert file_resp.content == png_bytes

    perm_prev_resp = client.get(created["preview_url"], headers=headers_a)
    assert perm_prev_resp.status_code == 200
    assert perm_prev_resp.content.startswith(PNG_MAGIC)

    # Confirming the same draft again must fail with 404
    second_confirm = client.post("/api/expenses/confirm", json=confirm_payload, headers=headers_a)
    assert second_confirm.status_code == 404


def test_confirm_pdf_draft_serves_original_pdf_and_png_preview(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Confirming a digital PDF draft preserves original PDF bytes on /file and PNG bytes on /preview."""
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "")
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "")

    headers, user_id, cats = _register_and_get_context(client, "pdf_confirm@example.com")
    pdf_bytes = _generate_digital_gst_pdf()

    resp = client.post(
        "/api/ocr/extract-batch",
        files=[("files", ("vendor_bill.pdf", pdf_bytes, "application/pdf"))],
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    draft = resp.json()[0]
    assert draft["ocr_source"] == "pdf_text"

    # Still 0 expenses before confirm
    assert client.get("/api/expenses", headers=headers).json()["total"] == 0

    confirm_resp = client.post(
        "/api/expenses/confirm",
        json={
            "draft_id": draft["draft_id"],
            "merchant_name": draft["merchant_name"],
            "invoice_number": draft["invoice_number"],
            "invoice_date": draft["invoice_date"],
            "currency": draft["currency"],
            "category_id": cats["Office & Education"],
            "subtotal": draft["subtotal"],
            "cgst_amount": draft["cgst_amount"],
            "sgst_amount": draft["sgst_amount"],
            "igst_amount": draft["igst_amount"],
            "other_tax_amount": draft["other_tax_amount"],
            "total_tax": draft["total_tax"],
            "total_amount": draft["total_amount"],
            "gstin": draft["gstin"],
            "line_items": draft["line_items"],
        },
        headers=headers,
    )
    assert confirm_resp.status_code == 201, confirm_resp.text
    expense = confirm_resp.json()
    assert expense["ocr_source"] == "pdf_text"
    assert not (Path(settings.STAGING_DIR) / str(user_id) / draft["draft_id"]).exists()

    dl_resp = client.get(expense["file_url"], headers=headers)
    assert dl_resp.status_code == 200
    assert dl_resp.content.startswith(PDF_MAGIC)
    assert dl_resp.content == pdf_bytes

    prev_resp = client.get(expense["preview_url"], headers=headers)
    assert prev_resp.status_code == 200
    assert prev_resp.content.startswith(PNG_MAGIC)


def test_extract_batch_rejects_invalid_file_without_leaving_staging_or_db_artifacts(
    client: TestClient,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Uploading an unsupported file extension returns 400 and cleans up any earlier batch drafts."""
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "")
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "")

    headers, user_id, _ = _register_and_get_context(client, "bad_upload@example.com")
    png_bytes = _generate_synthetic_gst_receipt_png()

    resp = client.post(
        "/api/ocr/extract-batch",
        files=[
            ("files", ("good.png", png_bytes, "image/png")),
            ("files", ("bad.txt", b"not an invoice image", "text/plain")),
        ],
        headers=headers,
    )
    assert resp.status_code == 400

    user_staging = Path(settings.STAGING_DIR) / str(user_id)
    leftover_dirs = list(user_staging.iterdir()) if user_staging.exists() else []
    assert leftover_dirs == []
    assert db_session.query(Expense).filter(Expense.user_id == user_id).count() == 0


# ---------------------------------------------------------------------------
# Unit Tests: Preprocessing & Image/PDF Loading
# ---------------------------------------------------------------------------


def test_preprocess_for_ocr_upscales_normalizes_channels_and_deskews() -> None:
    """preprocess_for_ocr upscales <1200px images to 1600px, returns 3-channel BGR uint8, and handles modes."""
    # Narrow 600x400 image should be upscaled to 1600px width
    small_bgr = np.full((400, 600, 3), 240, dtype=np.uint8)
    cv2.putText(small_bgr, "INVOICE 100.00", (40, 200), cv2.FONT_HERSHEY_SIMPLEX, 1.2, (20, 20, 20), 2)
    out_small = preprocess_for_ocr(small_bgr)
    assert out_small.dtype == np.uint8
    assert out_small.ndim == 3 and out_small.shape[2] == 3
    assert out_small.shape[1] >= 1600

    # Grayscale (2D) and BGRA (4-channel) normalize cleanly to 3-channel BGR uint8
    gray = np.full((300, 1300), 220, dtype=np.uint8)
    out_gray = preprocess_for_ocr(gray)
    assert out_gray.shape == (300, 1300, 3) and out_gray.dtype == np.uint8

    bgra = np.full((300, 1300, 4), 200, dtype=np.uint8)
    out_bgra = preprocess_for_ocr(bgra)
    assert out_bgra.shape == (300, 1300, 3) and out_bgra.dtype == np.uint8

    # Tilted text image (~5 deg) is processed without errors and yields valid BGR uint8
    tilted_base = Image.new("RGB", (1300, 700), (235, 235, 235))
    draw = ImageDraw.Draw(tilted_base)
    font = _load_clear_font(28)
    for row_idx in range(6):
        draw.text((120, 90 + row_idx * 80), f"GSTIN 29AABCA5678F1Z5 TOTAL RS {100 + row_idx}.00", fill=(40, 40, 40), font=font)
    rotated = tilted_base.rotate(5.0, fillcolor=(235, 235, 235), expand=False)
    tilted_bgr = cv2.cvtColor(np.asarray(rotated, dtype=np.uint8), cv2.COLOR_RGB2BGR)
    out_tilted = preprocess_for_ocr(tilted_bgr)
    assert out_tilted.dtype == np.uint8
    assert out_tilted.ndim == 3 and out_tilted.shape[2] == 3
    assert out_tilted.shape[0] >= 700 and out_tilted.shape[1] >= 1300

    with pytest.raises(ValueError):
        preprocess_for_ocr(np.array([], dtype=np.uint8))


def test_load_images_for_ocr_alpha_png_and_pdf_page_cap_no_file_lock(tmp_path: Path) -> None:
    """load_images_for_ocr composites RGBA on white, caps PDFs at 3 pages, and releases Windows locks."""
    rgba_img = Image.new("RGBA", (200, 100), (0, 0, 0, 0))
    draw = ImageDraw.Draw(rgba_img)
    draw.rectangle((20, 20, 80, 80), fill=(10, 20, 30, 255))
    alpha_path = tmp_path / "alpha.png"
    rgba_img.save(alpha_path, format="PNG")

    loaded = load_images_for_ocr(alpha_path)
    assert len(loaded) == 1
    arr = loaded[0]
    assert arr.shape == (100, 200, 3) and arr.dtype == np.uint8
    # Transparent corner must be composited onto white
    assert tuple(int(c) for c in arr[0, 0]) == (255, 255, 255)

    pdf_path = tmp_path / "four_pages.pdf"
    pdf_path.write_bytes(_generate_multipage_digital_pdf(4))
    pages = load_images_for_ocr(pdf_path)
    assert len(pages) == 3
    # Verify pypdfium2 handles were closed cleanly so Windows allows immediate deletion
    pdf_path.unlink()
    assert not pdf_path.exists()


# ---------------------------------------------------------------------------
# Unit Tests: Hybrid OCR Engine & Fallback Resilience
# ---------------------------------------------------------------------------


def test_ocr_engine_digital_pdf_fast_path_and_scanned_pdf_raster_fallback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Digital PDFs take pdfplumber fast path; image-only PDFs route to RapidOCR."""
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "")
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "")

    digital_pdf = tmp_path / "digital.pdf"
    digital_pdf.write_bytes(_generate_digital_gst_pdf())

    called_rapid = False

    def _fail_if_called(_images: Any) -> list[OcrLine]:
        nonlocal called_rapid
        called_rapid = True
        return []

    monkeypatch.setattr(ocr_engine, "_run_rapidocr_pages", _fail_if_called)
    res_digital = extract_text_from_file(digital_pdf, use_ai=False)
    assert res_digital.ocr_source == "pdf_text"
    assert called_rapid is False
    assert "CloudNova Electronics" in res_digital.raw_text
    assert all(line.confidence == pytest.approx(0.99) for line in res_digital.lines)

    # Restore real _run_rapidocr_pages via undo and test image-only PDF
    monkeypatch.undo()
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "")
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "")
    scanned_pdf = _generate_image_only_pdf(_generate_synthetic_gst_receipt_png(), tmp_path)
    res_scanned = extract_text_from_file(scanned_pdf, use_ai=False)
    assert res_scanned.ocr_source == "rapidocr"
    assert len(res_scanned.raw_text.strip()) > 20


def test_ocr_engine_rapidocr_failure_falls_back_to_winsdk_and_survives_double_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When RapidOCR fails or returns empty text, OCR falls back to winsdk and never crashes if winsdk also fails."""
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "")
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "")

    img_path = tmp_path / "receipt.png"
    img_path.write_bytes(_generate_synthetic_gst_receipt_png())

    # 1. RapidOCR raises -> winsdk fallback succeeds
    def _boom(_images: list[np.ndarray]) -> list[OcrLine]:
        raise RuntimeError("Simulated RapidOCR ONNX runtime crash")

    async def _fake_winsdk(_img: np.ndarray) -> list[OcrLine]:
        return [
            OcrLine(text="Fallback Mart", confidence=0.85, bbox=[[0, 0], [100, 0], [100, 20], [0, 20]]),
            OcrLine(text="Grand Total: Rs. 550.00", confidence=0.85, bbox=[[0, 30], [150, 30], [150, 50], [0, 50]]),
        ]

    monkeypatch.setattr(ocr_engine, "_run_rapidocr_pages", _boom)
    monkeypatch.setattr(ocr_engine, "_winsdk_recognize_bgr", _fake_winsdk)

    res_win = extract_text_from_file(img_path, use_ai=False)
    assert res_win.ocr_source == "windows_ocr"
    assert "Fallback Mart" in res_win.raw_text
    assert "550.00" in res_win.raw_text

    # 2. Exercise _run_coro_sync inside an already-running asyncio event loop (threadpool path)
    async def _invoke_from_async() -> list[OcrLine]:
        return ocr_engine._run_windows_ocr_pages([np.full((120, 120, 3), 255, dtype=np.uint8)])

    async_win_lines = asyncio.run(_invoke_from_async())
    assert len(async_win_lines) >= 2
    assert async_win_lines[0].text == "Fallback Mart"

    # 3. RapidOCR returns empty AND real winsdk raises/returns None -> resilient empty result
    monkeypatch.setattr(ocr_engine, "_run_rapidocr_pages", lambda _imgs: [])

    async def _broken_winsdk(_img: np.ndarray) -> list[OcrLine]:
        raise OSError("Windows OCR language pack unavailable")

    monkeypatch.setattr(ocr_engine, "_winsdk_recognize_bgr", _broken_winsdk)
    res_empty = extract_text_from_file(img_path, use_ai=False)
    assert res_empty.ocr_source == "rapidocr"
    assert res_empty.raw_text == ""
    assert res_empty.lines == []


def test_ocr_engine_optional_vision_ai_resilience_and_use_ai_flag(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Invalid Vision AI key/failures never crash local OCR; use_ai=False bypasses AI completely."""
    img_path = tmp_path / "receipt.png"
    img_path.write_bytes(_generate_synthetic_gst_receipt_png())

    monkeypatch.setattr(settings, "GEMINI_API_KEY", "invalid-test-key")
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "")

    def _broken_gemini(_key: str, _pngs: list[bytes], _raw: str) -> dict[str, Any] | None:
        raise RuntimeError("401 Invalid API key")

    monkeypatch.setattr(ocr_engine, "_extract_with_gemini", _broken_gemini)
    res_local = extract_text_from_file(img_path, use_ai=True)
    assert res_local.ocr_source == "rapidocr"
    assert res_local.ai_fields is None
    assert len(res_local.raw_text.strip()) > 20

    # When use_ai=False, AI enhancer must not be invoked at all
    called_ai = False

    def _spy_ai(_images: list[np.ndarray], _raw: str) -> dict[str, Any] | None:
        nonlocal called_ai
        called_ai = True
        return {"merchant_name": "Should Not Run"}

    monkeypatch.setattr(ocr_engine, "_try_vision_ai_enhancement", _spy_ai)
    res_no_ai = extract_text_from_file(img_path, use_ai=False)
    assert called_ai is False
    assert res_no_ai.ocr_source == "rapidocr"


# ---------------------------------------------------------------------------
# Unit Tests: Invoice & GST Parser Edge Cases
# ---------------------------------------------------------------------------


def test_invoice_parser_percentage_not_confused_for_tax_and_multislab_gst() -> None:
    """Rates like '@ 9%' or '2.5%' must never be captured as tax amounts."""
    text_single = "\n".join(
        [
            "Kaveri Provision Store",
            "GSTIN: 29AABCK1111M1Z3",
            "Invoice No: KPS-104",
            "Date: 05-11-2026",
            "Sub Total: Rs. 500.00",
            "CGST @ 9% : 45.00",
            "SGST @ 9% : 45.00",
            "Grand Total: Rs. 590.00",
        ]
    )
    parsed = parse_invoice(text_single)
    assert parsed["cgst_amount"] == pytest.approx(45.0)
    assert parsed["sgst_amount"] == pytest.approx(45.0)
    assert parsed["total_tax"] == pytest.approx(90.0)
    assert parsed["subtotal"] == pytest.approx(500.0)
    assert parsed["total_amount"] == pytest.approx(590.0)

    # Line with ONLY rate percentage and no monetary amount must yield 0.0, NOT 9.0
    text_rate_only = "\n".join(
        [
            "Rate Only Cafe",
            "Date: 05/11/2026",
            "CGST @ 9%",
            "SGST @ 9%",
            "Grand Total: Rs. 200.00",
        ]
    )
    parsed_rate_only = parse_invoice(text_rate_only)
    assert parsed_rate_only["cgst_amount"] == pytest.approx(0.0)
    assert parsed_rate_only["sgst_amount"] == pytest.approx(0.0)
    assert parsed_rate_only["total_tax"] == pytest.approx(0.0)

    # Multi-slab GST rates (e.g. 2.5% + 9%) sum cleanly
    text_multislab = "\n".join(
        [
            "Metro Hypermarket",
            "Invoice Date: 12 Nov 2026",
            "CGST @2.5% 12.50",
            "SGST @2.5% 12.50",
            "CGST @9% 45.00",
            "SGST @9% 45.00",
            "Sub Total: 1000.00",
            "Grand Total: 1115.00",
        ]
    )
    parsed_multi = parse_invoice(text_multislab)
    assert parsed_multi["cgst_amount"] == pytest.approx(57.5)
    assert parsed_multi["sgst_amount"] == pytest.approx(57.5)
    assert parsed_multi["total_tax"] == pytest.approx(115.0)


def test_invoice_parser_subtotal_vs_grand_total_and_total_qty_guard() -> None:
    """Grand Total must beat Sub Total, Total Qty, and Total Items; subtotal infers when absent."""
    text = "\n".join(
        [
            "TAX INVOICE",
            "ORIGINAL FOR RECIPIENT",
            "SHARMA ELECTRONICS PVT LTD",
            "GSTIN: 29AABCSO123F1Z5",
            "Invoice No: Date",
            "Bill No: SE/2026/88",
            "Date: 19-10-2026",
            "Item Qty Rate Amount",
            "HDMI Cable 3 200.00 600.00",
            "Surge Protector 2 700.00 1400.00",
            "Total Qty: 5",
            "Total Items: 2",
            "Sub Total: Rs. 2,000.00",
            "IGST @ 18%: Rs. 360.00",
            "Grand Total: Rs. 2,360.00",
        ]
    )
    parsed = parse_invoice(text)
    assert parsed["merchant_name"] == "Sharma Electronics Pvt Ltd"
    # OCR O->0 repair on position 7 of GSTIN
    assert parsed["gstin"] == "29AABCS0123F1Z5"
    # Stopword "Date" skipped, valid "SE/2026/88" captured
    assert parsed["invoice_number"] == "SE/2026/88"
    assert parsed["invoice_date"] == date(2026, 10, 19)
    assert parsed["subtotal"] == pytest.approx(2000.0)
    assert parsed["igst_amount"] == pytest.approx(360.0)
    assert parsed["total_tax"] == pytest.approx(360.0)
    assert parsed["total_amount"] == pytest.approx(2360.0)
    assert len(parsed["line_items"]) == 2

    # Absent Sub Total is inferred from total_amount - total_tax
    no_sub_text = "\n".join(
        [
            "Quick Print Center",
            "Inv # QP-12",
            "Date: 2026-10-20",
            "CGST @ 9%: 18.00",
            "SGST @ 9%: 18.00",
            "Net Payable: Rs. 236.00",
        ]
    )
    parsed_no_sub = parse_invoice(no_sub_text)
    assert parsed_no_sub["total_amount"] == pytest.approx(236.0)
    assert parsed_no_sub["total_tax"] == pytest.approx(36.0)
    assert parsed_no_sub["subtotal"] == pytest.approx(200.0)


def test_invoice_parser_non_inr_currencies_and_ai_reconciliation() -> None:
    """Detect USD, EUR, GBP currencies, generic VAT/Tax into other_tax_amount, and AI merge warnings."""
    usd_text = "\n".join(
        [
            "Cloud Hosting Corp",
            "Invoice No: US-9901",
            "Invoice Date: 10/25/2026",
            "2 x Compute Node $50.00 $100.00",
            "Subtotal: $100.00",
            "Sales Tax (8%): $8.00",
            "Total Amount: $108.00",
        ]
    )
    usd_parsed = parse_invoice(usd_text, default_currency="INR")
    assert usd_parsed["currency"] == "USD"
    assert usd_parsed["invoice_date"] == date(2026, 10, 25)
    assert usd_parsed["other_tax_amount"] == pytest.approx(8.0)
    assert usd_parsed["total_tax"] == pytest.approx(8.0)
    assert usd_parsed["subtotal"] == pytest.approx(100.0)
    assert usd_parsed["total_amount"] == pytest.approx(108.0)
    assert usd_parsed["warnings"] == []

    eur_text = "\n".join(
        [
            "Berlin Hardware GmbH",
            "Invoice No: EU-55",
            "Date: 2026-11-01",
            "Subtotal: EUR 100.00",
            "VAT @ 19%: €19.00",
            "Grand Total: €119.00",
        ]
    )
    eur_parsed = parse_invoice(eur_text)
    assert eur_parsed["currency"] == "EUR"
    assert eur_parsed["other_tax_amount"] == pytest.approx(19.0)
    assert eur_parsed["total_amount"] == pytest.approx(119.0)

    gbp_text = "\n".join(
        [
            "London Stationery Ltd",
            "Receipt No: UK-101",
            "Date: 02-11-2026",
            "Subtotal: £50.00",
            "VAT @ 20%: £10.00",
            "Total: GBP 60.00",
        ]
    )
    gbp_parsed = parse_invoice(gbp_text)
    assert gbp_parsed["currency"] == "GBP"
    assert gbp_parsed["other_tax_amount"] == pytest.approx(10.0)
    assert gbp_parsed["total_amount"] == pytest.approx(60.0)

    # AI merge + fallback date + math mismatch warning
    ocr_with_ai = SimpleNamespace(
        raw_text="Unreadable blurry receipt without date",
        lines=[OcrLine(text="Unreadable blurry receipt without date", confidence=0.5)],
        ocr_source="hybrid_ai",
        ai_fields={
            "merchant_name": "AI Enhanced Bistro",
            "invoice_number": "AI-777",
            "currency": "INR",
            "subtotal": 200.0,
            "cgst_amount": 9.0,
            "sgst_amount": 9.0,
            "total_amount": 250.0,
        },
    )
    ai_parsed = parse_invoice(ocr_with_ai, fallback_date=date(2026, 10, 1))
    assert ai_parsed["merchant_name"] == "AI Enhanced Bistro"
    assert ai_parsed["invoice_number"] == "AI-777"
    assert ai_parsed["invoice_date"] == date(2026, 10, 1)
    assert ai_parsed["confidences"]["invoice_date"]["level"] == "low"
    assert any("defaulted" in w.lower() for w in ai_parsed["warnings"])
    assert any("differs from total" in w.lower() for w in ai_parsed["warnings"])


def test_fast_ocr_downscale_vision_first_and_single_pass(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify 1280px downscaling, Vision-AI-first skipping RapidOCR, and single-pass RapidOCR."""
    from backend.services.image_preprocess import downscale_image
    from backend.services import ocr_engine

    # 1. Downscale large 3200x2400 phone photo to max_dim=1280; leave small images untouched
    large = np.full((3200, 2400, 3), 255, dtype=np.uint8)
    scaled = downscale_image(large, max_dim=1280)
    assert max(scaled.shape[:2]) == 1280
    assert scaled.shape[1] == 960

    small = np.full((400, 300, 3), 255, dtype=np.uint8)
    assert downscale_image(small, max_dim=1280).shape == (400, 300, 3)

    img_path = tmp_path / "fast_receipt.png"
    Image.new("RGB", (800, 600), "white").save(img_path, format="PNG")

    # 2. Vision-AI-first skips RapidOCR completely when API key is configured
    orig_run_pages = ocr_engine._run_rapidocr_pages
    rapid_called = False

    def _fail_if_rapid_called(_imgs):
        nonlocal rapid_called
        rapid_called = True
        return []

    monkeypatch.setattr(settings, "GEMINI_API_KEY", "fake-test-key")
    monkeypatch.setattr(ocr_engine, "_run_rapidocr_pages", _fail_if_rapid_called)
    monkeypatch.setattr(
        ocr_engine,
        "_try_vision_ai_enhancement",
        lambda _imgs, _raw: {"merchant_name": "Fast AI Mart", "total_amount": 420.0},
    )

    ai_res = ocr_engine.extract_text_from_file(img_path, use_ai=True)
    assert ai_res.ocr_source == "hybrid_ai"
    assert ai_res.ai_fields["merchant_name"] == "Fast AI Mart"
    assert "Fast AI Mart" in ai_res.raw_text
    assert rapid_called is False

    # 3. Single-pass RapidOCR skips preprocess_for_ocr when pass 1 is already strong
    prep_called = False

    def _fail_if_prep_called(_img):
        nonlocal prep_called
        prep_called = True
        return _img

    monkeypatch.setattr(ocr_engine, "_get_rapidocr", lambda: object())
    monkeypatch.setattr(
        ocr_engine,
        "_run_rapidocr_on_image",
        lambda _eng, _img: [
            OcrLine(
                text="DMart Ready Tax Invoice Grand Total Rs. 1,240.00 GSTIN 27AABCA8921K1Z4",
                confidence=0.92,
            )
        ],
    )
    monkeypatch.setattr(ocr_engine, "preprocess_for_ocr", _fail_if_prep_called)

    single_pass_lines = orig_run_pages([small])
    assert len(single_pass_lines) == 1
    assert prep_called is False
