"""Tests for Phase 3 rule/ML/feedback categorizer and 3-tier duplicate detection."""

from __future__ import annotations

import hashlib
import io
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from fpdf import FPDF
from PIL import Image, ImageDraw, ImageFont
from rapidfuzz import fuzz
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.config import settings
from backend.models import CategorizerFeedback, Expense


def _disable_external_ai(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "")
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "")


def _register_and_get_context(
    client: TestClient,
    email: str,
    full_name: str = "Phase Three Tester",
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


def _generate_receipt_png(
    merchant_name: str,
    invoice_number: str,
    invoice_date: str,
    item_desc: str,
    subtotal: float,
    cgst: float,
    sgst: float,
    total_amount: float,
) -> bytes:
    """Render a crisp synthetic GST receipt PNG via Pillow."""
    font = _load_clear_font(28)
    img = Image.new("RGB", (1200, 760), color=(255, 255, 255))
    draw = ImageDraw.Draw(img)
    lines = [
        merchant_name,
        "TAX INVOICE",
        "GSTIN: 29AABCA5678F1Z5",
        f"Invoice No: {invoice_number}",
        f"Invoice Date: {invoice_date}",
        f"{item_desc}   1   {subtotal:.2f}   {subtotal:.2f}",
        f"Sub Total: Rs. {subtotal:.2f}",
        f"CGST @ 9%: Rs. {cgst:.2f}",
        f"SGST @ 9%: Rs. {sgst:.2f}",
        f"Grand Total: Rs. {total_amount:.2f}",
    ]
    y = 45
    for line in lines:
        draw.text((60, y), line, fill=(10, 10, 10), font=font)
        y += 60

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _generate_digital_invoice_pdf(
    merchant_name: str,
    invoice_number: str,
    invoice_date: str,
    items: list[tuple[str, float]],
    total_amount: float,
    *,
    currency_symbol: str = "Rs. ",
    subtotal: float | None = None,
    tax_lines: list[str] | None = None,
    gstin: str | None = None,
) -> bytes:
    """Generate a selectable-text PDF invoice for fast deterministic extraction."""
    pdf = FPDF()
    pdf.set_auto_page_break(auto=True, margin=15)
    pdf.add_page()
    pdf.set_font("Helvetica", style="B", size=15)
    pdf.cell(0, 10, merchant_name, new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("Helvetica", size=11)

    rows: list[str] = ["TAX INVOICE"]
    if gstin:
        rows.append(f"GSTIN: {gstin}")
    rows.extend(
        [
            f"Invoice No: {invoice_number}",
            f"Invoice Date: {invoice_date}",
            "",
            "Item Description   Qty   Rate   Amount",
        ]
    )
    for desc, amt in items:
        rows.append(f"{desc}   1   {amt:.2f}   {amt:.2f}")
    rows.append("")
    if subtotal is not None:
        rows.append(f"Sub Total: {currency_symbol}{subtotal:.2f}")
    for tline in tax_lines or []:
        rows.append(tline)
    rows.append(f"Grand Total: {currency_symbol}{total_amount:.2f}")

    for row in rows:
        pdf.cell(0, 8, row, new_x="LMARGIN", new_y="NEXT")
    return bytes(pdf.output())


def _confirm_from_draft(
    client: TestClient,
    headers: dict[str, str],
    draft: dict[str, Any],
    *,
    category_id: int | None = None,
    duplicate_override: bool = False,
    merchant_override: str | None = None,
    predicted_category_name: str | None = None,
) -> dict[str, Any]:
    payload = {
        "draft_id": draft["draft_id"],
        "merchant_name": merchant_override or draft["merchant_name"],
        "invoice_number": draft["invoice_number"],
        "invoice_date": draft["invoice_date"],
        "currency": draft["currency"],
        "category_id": category_id if category_id is not None else draft["suggested_category_id"],
        "subtotal": draft["subtotal"],
        "cgst_amount": draft["cgst_amount"],
        "sgst_amount": draft["sgst_amount"],
        "igst_amount": draft["igst_amount"],
        "other_tax_amount": draft["other_tax_amount"],
        "total_tax": draft["total_tax"],
        "total_amount": draft["total_amount"],
        "gstin": draft["gstin"],
        "payment_method": "UPI",
        "notes": "Confirmed in Phase 3 test",
        "line_items": draft["line_items"],
        "predicted_category_name": (
            predicted_category_name
            if predicted_category_name is not None
            else draft["suggested_category_name"]
        ),
        "duplicate_override": duplicate_override,
    }
    resp = client.post("/api/expenses/confirm", json=payload, headers=headers)
    assert resp.status_code == 201, resp.text
    return resp.json()


# ---------------------------------------------------------------------------
# Categorizer Tests: Rules, Custom Categories, ML & Feedback Adaptation
# ---------------------------------------------------------------------------


def test_rule_based_categorizer_indian_and_global_merchants_via_extract_batch(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """POST /api/ocr/extract-batch suggests accurate rule-based categories for Indian & global merchants."""
    _disable_external_ai(monkeypatch)
    headers, _, cats = _register_and_get_context(client, "rules_merchants@example.com")

    merchant_expectations: list[tuple[str, str, str, list[tuple[str, float]], float]] = [
        ("DMart Avenue Supermarts", "Groceries", "DM-101", [("Household Staples", 650.0)], 650.0),
        ("Swiggy Instamart", "Groceries", "SWI-102", [("Fresh Milk and Vegetables", 320.0)], 320.0),
        ("Swiggy Food Delivery", "Dining & Food", "SWG-103", [("Paneer Tikka Bowl", 410.0)], 410.0),
        ("Starbucks Coffee", "Dining & Food", "SBX-104", [("Caramel Macchiato", 360.0)], 360.0),
        ("Uber India Systems", "Travel & Fuel", "UBR-105", [("Airport Trip Fare", 540.0)], 540.0),
        ("Shell Fuel Station", "Travel & Fuel", "SHL-106", [("Unleaded Fuel Refill", 1200.0)], 1200.0),
        ("BESCOM Electricity Supply", "Bills & Utilities", "BSC-107", [("Monthly Energy Charges", 1450.0)], 1450.0),
        ("Apollo Pharmacy", "Healthcare", "APL-108", [("Vitamin D3 Supplements", 480.0)], 480.0),
        ("Amazon India Retail", "Shopping", "AMZ-109", [("Wireless Mouse", 899.0)], 899.0),
        ("BookMyShow Entertainment", "Entertainment", "BMS-110", [("IMAX Show Pass", 700.0)], 700.0),
        ("Netflix India", "Entertainment", "NFX-111", [("Monthly Plan", 649.0)], 649.0),
        ("Udemy Online Courses", "Office & Education", "UDM-112", [("Python Bootcamp", 499.0)], 499.0),
        ("Whole Foods Market", "Groceries", "WFM-113", [("Organic Produce", 45.0)], 45.0),
        ("CVS Pharmacy", "Healthcare", "CVS-114", [("Allergy Relief", 22.0)], 22.0),
        ("Urban Company", "Other", "UC-115", [("Appliance Service", 599.0)], 599.0),
    ]

    files_payload = []
    for idx, (merchant, _cat, inv_no, items, total) in enumerate(merchant_expectations):
        pdf_bytes = _generate_digital_invoice_pdf(
            merchant_name=merchant,
            invoice_number=inv_no,
            invoice_date=f"2026-11-{(idx % 25) + 1:02d}",
            items=items,
            total_amount=total,
        )
        files_payload.append(("files", (f"inv_{idx}_{inv_no}.pdf", pdf_bytes, "application/pdf")))

    resp = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=files_payload,
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    drafts = resp.json()
    assert len(drafts) == len(merchant_expectations)

    for draft, (_merchant, expected_cat, _inv_no, _items, _total) in zip(
        drafts, merchant_expectations
    ):
        assert draft["suggested_category_name"] == expected_cat, (
            f"Expected {expected_cat} for {draft['merchant_name']}, got {draft['suggested_category_name']}"
        )
        assert draft["suggested_category_id"] == cats[expected_cat]
        assert draft["category_source"] == "rule"
        assert draft["category_confidence"] >= 0.85

    # Staging safety check: extract-batch must not create persisted expenses
    assert client.get("/api/expenses", headers=headers).json()["total"] == 0

    # Clean up staged drafts
    for draft in drafts:
        del_resp = client.delete(f"/api/ocr/drafts/{draft['draft_id']}", headers=headers)
        assert del_resp.status_code == 200


def test_custom_category_matching_and_incremental_ml_feedback_adaptation(
    client: TestClient,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Custom categories match via rules/synonyms and user overrides adapt subsequent predictions."""
    _disable_external_ai(monkeypatch)
    headers_a, user_a_id, _ = _register_and_get_context(client, "ml_owner@example.com")
    headers_b, _, _ = _register_and_get_context(client, "ml_other@example.com")

    # 1. Custom category keyword/synonym matching
    pets_resp = client.post(
        "/api/categories",
        json={"name": "Pets & Veterinary", "color": "#ec4899", "icon": "heart"},
        headers=headers_a,
    )
    assert pets_resp.status_code == 201
    pets_cat = pets_resp.json()

    pets_pdf = _generate_digital_invoice_pdf(
        merchant_name="Happy Paws Vet Clinic",
        invoice_number="HPV-2026-11",
        invoice_date="2026-11-02",
        items=[("Adult Dog Kibble 5kg", 850.0)],
        total_amount=850.0,
    )
    pets_extract = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("pets.pdf", pets_pdf, "application/pdf"))],
        headers=headers_a,
    )
    assert pets_extract.status_code == 200, pets_extract.text
    pets_draft = pets_extract.json()[0]
    assert pets_draft["suggested_category_id"] == pets_cat["id"]
    assert pets_draft["suggested_category_name"] == "Pets & Veterinary"
    assert pets_draft["category_source"] == "rule"
    client.delete(f"/api/ocr/drafts/{pets_draft['draft_id']}", headers=headers_a)

    # 2. Override an unknown merchant to an unrelated custom category and re-extract same merchant
    retreats_resp = client.post(
        "/api/categories",
        json={"name": "Executive Retreats", "color": "#8b5cf6", "icon": "briefcase"},
        headers=headers_a,
    )
    assert retreats_resp.status_code == 201
    retreats_cat = retreats_resp.json()

    unknown_pdf_1 = _generate_digital_invoice_pdf(
        merchant_name="Zylorix Alpine Group",
        invoice_number="ZAG-101",
        invoice_date="2026-11-03",
        items=[("Annual Strategy Facilitation", 2500.0)],
        total_amount=2500.0,
    )
    first_extract = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("zag_101.pdf", unknown_pdf_1, "application/pdf"))],
        headers=headers_a,
    )
    assert first_extract.status_code == 200, first_extract.text
    draft_1 = first_extract.json()[0]
    assert draft_1["suggested_category_name"] != "Executive Retreats"

    # Confirm overriding predicted category -> Executive Retreats
    confirmed_1 = _confirm_from_draft(
        client,
        headers_a,
        draft_1,
        category_id=retreats_cat["id"],
        predicted_category_name=draft_1["suggested_category_name"],
    )
    assert confirmed_1["category_id"] == retreats_cat["id"]
    assert confirmed_1["category_name"] == "Executive Retreats"

    fb_rows = list(
        db_session.scalars(
            select(CategorizerFeedback).where(CategorizerFeedback.user_id == user_a_id)
        ).all()
    )
    assert len(fb_rows) == 1
    assert fb_rows[0].chosen_category == "Executive Retreats"
    assert "zylorix alpine group" in fb_rows[0].text_features

    # Re-extract a similar invoice (different number/date/amount, slight legal suffix variation)
    unknown_pdf_2 = _generate_digital_invoice_pdf(
        merchant_name="Zylorix Alpine Group Pvt Ltd",
        invoice_number="ZAG-202",
        invoice_date="2026-11-22",
        items=[("Leadership Offsite Workshop", 3400.0)],
        total_amount=3400.0,
    )
    second_extract = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("zag_202.pdf", unknown_pdf_2, "application/pdf"))],
        headers=headers_a,
    )
    assert second_extract.status_code == 200, second_extract.text
    draft_2 = second_extract.json()[0]
    assert draft_2["suggested_category_id"] == retreats_cat["id"]
    assert draft_2["suggested_category_name"] == "Executive Retreats"
    assert draft_2["category_source"] == "feedback"
    assert draft_2["category_confidence"] >= 0.90
    client.delete(f"/api/ocr/drafts/{draft_2['draft_id']}", headers=headers_a)

    # 3. Incremental ML (TF-IDF + LogisticRegression) adaptation on an unseen merchant sharing learned tokens
    rd_resp = client.post(
        "/api/categories",
        json={"name": "DeepTech R&D", "color": "#0ea5e9", "icon": "cpu"},
        headers=headers_a,
    )
    assert rd_resp.status_code == 201
    rd_cat = rd_resp.json()

    for idx, merchant in enumerate(("Vortex Orbital Labs", "Stratos Foundry Works"), start=1):
        train_pdf = _generate_digital_invoice_pdf(
            merchant_name=merchant,
            invoice_number=f"RD-{idx:03d}",
            invoice_date=f"2026-11-{10 + idx:02d}",
            items=[("Quantum Telemetry Sensor Array Calibration", 4200.0 + idx * 100)],
            total_amount=4200.0 + idx * 100,
        )
        tr_ext = client.post(
            "/api/ocr/extract-batch",
            params={"use_ai": "false"},
            files=[("files", (f"rd_{idx}.pdf", train_pdf, "application/pdf"))],
            headers=headers_a,
        )
        assert tr_ext.status_code == 200
        tr_draft = tr_ext.json()[0]
        _confirm_from_draft(client, headers_a, tr_draft, category_id=rd_cat["id"])

    unseen_pdf = _generate_digital_invoice_pdf(
        merchant_name="Boreal Meridian Systems",
        invoice_number="BMS-909",
        invoice_date="2026-11-28",
        items=[("Quantum Telemetry Sensor Calibration Module", 5100.0)],
        total_amount=5100.0,
    )
    unseen_ext = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("unseen_rd.pdf", unseen_pdf, "application/pdf"))],
        headers=headers_a,
    )
    assert unseen_ext.status_code == 200, unseen_ext.text
    unseen_draft = unseen_ext.json()[0]
    assert unseen_draft["suggested_category_id"] == rd_cat["id"]
    assert unseen_draft["suggested_category_name"] == "DeepTech R&D"
    assert unseen_draft["category_source"] == "ml"
    client.delete(f"/api/ocr/drafts/{unseen_draft['draft_id']}", headers=headers_a)

    # 4. Cross-user isolation: User B does not inherit User A's feedback or custom categories
    other_ext = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("zag_other.pdf", unknown_pdf_2, "application/pdf"))],
        headers=headers_b,
    )
    assert other_ext.status_code == 200
    other_draft = other_ext.json()[0]
    assert other_draft["suggested_category_name"] != "Executive Retreats"
    assert other_draft["category_source"] != "feedback"


# ---------------------------------------------------------------------------
# Duplicate Detection Tests: Tiers 1, 2, 3 & Cross-User Isolation
# ---------------------------------------------------------------------------


def test_duplicate_detection_tier1_exact_sha256_png_and_pdf_override_or_delete(
    client: TestClient,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Tier 1: re-uploading exact same PNG/PDF flags SHA-256 duplicate; user can delete or override."""
    _disable_external_ai(monkeypatch)
    headers, user_id, cats = _register_and_get_context(client, "dup_tier1@example.com")

    png_bytes = _generate_receipt_png(
        merchant_name="Apex Fresh Supermart",
        invoice_number="AFS-2026-501",
        invoice_date="14/10/2026",
        item_desc="Organic Basmati Rice",
        subtotal=1000.0,
        cgst=90.0,
        sgst=90.0,
        total_amount=1180.0,
    )
    expected_png_hash = hashlib.sha256(png_bytes).hexdigest()

    # Upload & confirm original PNG receipt
    first_ext = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("receipt.png", png_bytes, "image/png"))],
        headers=headers,
    )
    assert first_ext.status_code == 200, first_ext.text
    first_draft = first_ext.json()[0]
    assert first_draft["file_hash"] == expected_png_hash
    assert first_draft["duplicate_matches"] == []

    first_exp = _confirm_from_draft(
        client, headers, first_draft, category_id=cats["Groceries"]
    )
    assert first_exp["duplicate_override"] is False

    # Re-upload exact same PNG -> Tier 1 SHA-256 match
    dup_ext_1 = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("receipt_copy.png", png_bytes, "image/png"))],
        headers=headers,
    )
    assert dup_ext_1.status_code == 200
    dup_draft_1 = dup_ext_1.json()[0]
    assert len(dup_draft_1["duplicate_matches"]) == 1
    match = dup_draft_1["duplicate_matches"][0]
    assert match["expense_id"] == first_exp["id"]
    assert match["similarity"] == pytest.approx(1.0)
    assert "SHA-256" in match["reason"]

    # User chooses to discard duplicate draft via DELETE
    del_resp = client.delete(f"/api/ocr/drafts/{dup_draft_1['draft_id']}", headers=headers)
    assert del_resp.status_code == 200
    assert db_session.query(Expense).filter(Expense.user_id == user_id).count() == 1

    # Re-upload exact same PNG again -> confirm with duplicate_override=True
    dup_ext_2 = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("receipt_copy2.png", png_bytes, "image/png"))],
        headers=headers,
    )
    assert dup_ext_2.status_code == 200
    dup_draft_2 = dup_ext_2.json()[0]
    assert dup_draft_2["duplicate_matches"][0]["expense_id"] == first_exp["id"]

    override_exp = _confirm_from_draft(
        client,
        headers,
        dup_draft_2,
        category_id=cats["Groceries"],
        duplicate_override=True,
    )
    assert override_exp["id"] != first_exp["id"]
    assert override_exp["duplicate_override"] is True
    assert db_session.query(Expense).filter(Expense.user_id == user_id).count() == 2

    # Also verify Tier 1 exact SHA-256 match for digital PDF
    pdf_bytes = _generate_digital_invoice_pdf(
        merchant_name="CloudNova Electronics Pvt Ltd",
        invoice_number="CNE-2026-777",
        invoice_date="2026-10-18",
        items=[("USB-C Hub", 2000.0)],
        total_amount=2360.0,
        subtotal=2000.0,
        tax_lines=["CGST @ 9%: Rs. 180.00", "SGST @ 9%: Rs. 180.00"],
        gstin="27AADCC9876K1Z2",
    )
    pdf_ext_1 = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("cloudnova.pdf", pdf_bytes, "application/pdf"))],
        headers=headers,
    )
    assert pdf_ext_1.status_code == 200
    pdf_exp = _confirm_from_draft(client, headers, pdf_ext_1.json()[0], category_id=cats["Shopping"])

    pdf_ext_2 = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("cloudnova_reupload.pdf", pdf_bytes, "application/pdf"))],
        headers=headers,
    )
    assert pdf_ext_2.status_code == 200
    pdf_dup_matches = pdf_ext_2.json()[0]["duplicate_matches"]
    assert len(pdf_dup_matches) == 1
    assert pdf_dup_matches[0]["expense_id"] == pdf_exp["id"]
    assert pdf_dup_matches[0]["similarity"] == pytest.approx(1.0)
    assert "SHA-256" in pdf_dup_matches[0]["reason"]


def test_duplicate_detection_tier2_tier3_recheck_and_cross_user_isolation(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Tier 2 invoice_number + merchant, Tier 3 fuzzy vendor/date/total, and cross-user isolation."""
    _disable_external_ai(monkeypatch)
    headers_a, _, cats_a = _register_and_get_context(client, "dup_tiers_a@example.com")
    headers_b, _, _ = _register_and_get_context(client, "dup_tiers_b@example.com")

    # Seed Expense 1 via OCR + confirm (for Tier 2 & cross-user tests)
    orig_pdf = _generate_digital_invoice_pdf(
        merchant_name="CloudNova Electronics Pvt Ltd",
        invoice_number="CNE-2026-991",
        invoice_date="2026-10-18",
        items=[("Docking Station", 4000.0)],
        total_amount=4720.0,
        subtotal=4000.0,
        tax_lines=["CGST @ 9%: Rs. 360.00", "SGST @ 9%: Rs. 360.00"],
        gstin="27AADCC9876K1Z2",
    )
    ext_1 = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("orig_cloudnova.pdf", orig_pdf, "application/pdf"))],
        headers=headers_a,
    )
    assert ext_1.status_code == 200
    exp_1 = _confirm_from_draft(client, headers_a, ext_1.json()[0], category_id=cats_a["Shopping"])

    # Tier 2 via extract-batch: DIFFERENT file bytes/hash, DIFFERENT date & amount,
    # matching normalized invoice_number + similar merchant (token_sort_ratio >= 75)
    tier2_pdf = _generate_digital_invoice_pdf(
        merchant_name="CloudNova Electronics",
        invoice_number="CNE-2026-991",
        invoice_date="2026-11-01",
        items=[("Docking Station Revised", 5100.0)],
        total_amount=5100.0,
    )
    assert hashlib.sha256(tier2_pdf).hexdigest() != hashlib.sha256(orig_pdf).hexdigest()
    tier2_ext = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("tier2_cloudnova.pdf", tier2_pdf, "application/pdf"))],
        headers=headers_a,
    )
    assert tier2_ext.status_code == 200
    tier2_matches = tier2_ext.json()[0]["duplicate_matches"]
    assert len(tier2_matches) == 1
    assert tier2_matches[0]["expense_id"] == exp_1["id"]
    assert tier2_matches[0]["reason"] == "Matching invoice number"
    assert tier2_matches[0]["similarity"] >= 0.90
    client.delete(f"/api/ocr/drafts/{tier2_ext.json()[0]['draft_id']}", headers=headers_a)

    # Tier 2 via /api/ocr/recheck-duplicate (hyphen/space normalization + similar/unknown vs unrelated)
    recheck_t2 = client.post(
        "/api/ocr/recheck-duplicate",
        json={
            "merchant_name": "CloudNova Electronics Pvt",
            "invoice_number": "cne 2026991",
            "invoice_date": "2026-12-01",
            "total_amount": 9999.0,
            "file_hash": "0" * 64,
        },
        headers=headers_a,
    )
    assert recheck_t2.status_code == 200
    assert len(recheck_t2.json()) == 1
    assert recheck_t2.json()[0]["expense_id"] == exp_1["id"]
    assert recheck_t2.json()[0]["reason"] == "Matching invoice number"

    # Unknown Merchant with matching invoice number also triggers Tier 2
    recheck_unknown = client.post(
        "/api/ocr/recheck-duplicate",
        json={
            "merchant_name": "Unknown Merchant",
            "invoice_number": "CNE-2026-991",
            "invoice_date": "2026-12-01",
            "total_amount": 100.0,
        },
        headers=headers_a,
    )
    assert recheck_unknown.status_code == 200
    assert len(recheck_unknown.json()) == 1
    assert recheck_unknown.json()[0]["similarity"] == pytest.approx(0.9)

    # Completely different merchant with same invoice number does NOT trigger Tier 2
    recheck_unrelated = client.post(
        "/api/ocr/recheck-duplicate",
        json={
            "merchant_name": "Sunrise Organic Bakery",
            "invoice_number": "CNE-2026-991",
            "invoice_date": "2026-12-01",
            "total_amount": 9999.0,
        },
        headers=headers_a,
    )
    assert recheck_unrelated.status_code == 200
    assert recheck_unrelated.json() == []

    # Seed Expense 2 manually for Tier 3 fuzzy vendor + date +/-1 + total +/-1.0 tests
    create_t3 = client.post(
        "/api/expenses",
        json={
            "merchant_name": "Kaveri Provision Store",
            "invoice_number": "KPS-100",
            "invoice_date": "2026-11-10",
            "currency": "INR",
            "category_id": cats_a["Groceries"],
            "subtotal": 500.0,
            "cgst_amount": 45.0,
            "sgst_amount": 45.0,
            "total_amount": 590.0,
        },
        headers=headers_a,
    )
    assert create_t3.status_code == 201
    exp_2 = create_t3.json()

    fuzzy_score = fuzz.token_sort_ratio("kaveri provisions store", "kaveri provision store")
    assert fuzzy_score >= 85.0

    # Tier 3 via extract-batch: different file, different invoice number, +1 day, +0.75 total, fuzzy vendor
    tier3_pdf = _generate_digital_invoice_pdf(
        merchant_name="Kaveri Provisions Store",
        invoice_number="KPS-999",
        invoice_date="2026-11-11",
        items=[("Monthly Groceries", 590.75)],
        total_amount=590.75,
    )
    tier3_ext = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("tier3_kaveri.pdf", tier3_pdf, "application/pdf"))],
        headers=headers_a,
    )
    assert tier3_ext.status_code == 200
    tier3_matches = tier3_ext.json()[0]["duplicate_matches"]
    assert len(tier3_matches) == 1
    assert tier3_matches[0]["expense_id"] == exp_2["id"]
    assert tier3_matches[0]["reason"] == "Similar vendor, date & total amount"
    assert 0.85 <= tier3_matches[0]["similarity"] <= 0.95
    client.delete(f"/api/ocr/drafts/{tier3_ext.json()[0]['draft_id']}", headers=headers_a)

    # Tier 3 exact boundary (-1 day and -1.0 total) -> match via recheck-duplicate
    recheck_t3_edge = client.post(
        "/api/ocr/recheck-duplicate",
        json={
            "merchant_name": "Kaveri Provisions Store",
            "invoice_number": "DIFF-01",
            "invoice_date": "2026-11-09",
            "total_amount": 589.0,
        },
        headers=headers_a,
    )
    assert recheck_t3_edge.status_code == 200
    assert len(recheck_t3_edge.json()) == 1
    assert recheck_t3_edge.json()[0]["expense_id"] == exp_2["id"]

    # Tier 3 negative boundaries: +/-2 days, +/-1.01 total, or <85% merchant similarity
    for bad_payload in (
        {
            "merchant_name": "Kaveri Provisions Store",
            "invoice_number": "DIFF-02",
            "invoice_date": "2026-11-12",  # +2 days
            "total_amount": 590.0,
        },
        {
            "merchant_name": "Kaveri Provisions Store",
            "invoice_number": "DIFF-03",
            "invoice_date": "2026-11-10",
            "total_amount": 591.01,  # +1.01
        },
        {
            "merchant_name": "Kaveri Electronics Hub",  # < 85% RapidFuzz
            "invoice_number": "DIFF-04",
            "invoice_date": "2026-11-10",
            "total_amount": 590.0,
        },
    ):
        neg_resp = client.post("/api/ocr/recheck-duplicate", json=bad_payload, headers=headers_a)
        assert neg_resp.status_code == 200
        assert neg_resp.json() == []

    # Cross-user isolation: User B uploading User A's EXACT same PDF & rechecking gets ZERO duplicates
    user_b_ext = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("same_for_user_b.pdf", orig_pdf, "application/pdf"))],
        headers=headers_b,
    )
    assert user_b_ext.status_code == 200
    assert user_b_ext.json()[0]["duplicate_matches"] == []

    user_b_recheck = client.post(
        "/api/ocr/recheck-duplicate",
        json={
            "merchant_name": exp_1["merchant_name"],
            "invoice_number": exp_1["invoice_number"],
            "invoice_date": exp_1["invoice_date"],
            "total_amount": exp_1["total_amount"],
            "file_hash": hashlib.sha256(orig_pdf).hexdigest(),
        },
        headers=headers_b,
    )
    assert user_b_recheck.status_code == 200
    assert user_b_recheck.json() == []
