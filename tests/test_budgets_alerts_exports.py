"""Tests for Phase 3 budgets, spending alerts, analytics, and Excel/PDF exports."""

from __future__ import annotations

import io
from typing import Any

import openpyxl
import pdfplumber
import pytest
from fastapi.testclient import TestClient
from fpdf import FPDF

from backend.config import settings

PDF_MAGIC = b"%PDF-"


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


def _create_expense(
    client: TestClient,
    headers: dict[str, str],
    **overrides: Any,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "merchant_name": "Default Vendor",
        "invoice_number": "INV-100",
        "invoice_date": "2026-11-05",
        "currency": "INR",
        "category_id": None,
        "subtotal": 100.0,
        "cgst_amount": 0.0,
        "sgst_amount": 0.0,
        "igst_amount": 0.0,
        "other_tax_amount": 0.0,
        "total_tax": 0.0,
        "total_amount": 100.0,
        "gstin": None,
        "payment_method": "UPI",
        "notes": None,
        "line_items": [],
    }
    payload.update(overrides)
    resp = client.post("/api/expenses", json=payload, headers=headers)
    assert resp.status_code == 201, resp.text
    return resp.json()


def _make_digital_pdf(merchant: str, inv_no: str, inv_date: str, total: float) -> bytes:
    pdf = FPDF()
    pdf.add_page()
    pdf.set_font("Helvetica", style="B", size=14)
    pdf.cell(0, 10, merchant, new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("Helvetica", size=11)
    for row in (
        f"Invoice No: {inv_no}",
        f"Invoice Date: {inv_date}",
        f"Service Charge   1   {total:.2f}   {total:.2f}",
        f"Grand Total: Rs. {total:.2f}",
    ):
        pdf.cell(0, 8, row, new_x="LMARGIN", new_y="NEXT")
    return bytes(pdf.output())


# ---------------------------------------------------------------------------
# Budgets & Threshold Alerts Tests
# ---------------------------------------------------------------------------


def test_budgets_overall_and_category_upsert_progress_and_currency_isolation(
    client: TestClient,
) -> None:
    """PUT/GET /api/budgets manage overall + category limits and isolate foreign currencies."""
    headers_a, _, cats_a = _register_and_get_context(client, "budget_a@example.com")
    headers_b, _, cats_b = _register_and_get_context(client, "budget_b@example.com")

    # Upsert overall budget (category_id=None)
    overall_resp = client.put(
        "/api/budgets",
        json={
            "category_id": None,
            "month_key": "2026-11",
            "amount_limit": 10000.0,
            "warning_pct": 80,
        },
        headers=headers_a,
    )
    assert overall_resp.status_code == 200, overall_resp.text
    overall = overall_resp.json()
    assert overall["category_id"] is None
    assert overall["category_name"] == "Overall Monthly Budget"
    assert overall["month_key"] == "2026-11"
    assert overall["amount_limit"] == pytest.approx(10000.0)
    assert overall["spent_amount"] == pytest.approx(0.0)
    assert overall["pct_used"] == pytest.approx(0.0)
    assert overall["status"] == "ok"

    # Upsert category budget for Groceries
    groc_resp = client.put(
        "/api/budgets",
        json={
            "category_id": cats_a["Groceries"],
            "month_key": "2026-11",
            "amount_limit": 2000.0,
            "warning_pct": 80,
        },
        headers=headers_a,
    )
    assert groc_resp.status_code == 200, groc_resp.text
    groc_budget = groc_resp.json()
    assert groc_budget["category_id"] == cats_a["Groceries"]
    assert groc_budget["category_name"] == "Groceries"

    # Re-upserting overall budget updates existing row in place (same ID)
    overall_upd = client.put(
        "/api/budgets",
        json={
            "category_id": None,
            "month_key": "2026-11",
            "amount_limit": 5000.0,
            "warning_pct": 80,
        },
        headers=headers_a,
    )
    assert overall_upd.status_code == 200
    assert overall_upd.json()["id"] == overall["id"]
    assert overall_upd.json()["amount_limit"] == pytest.approx(5000.0)

    # Create INR expenses in 2026-11 (plus a USD expense & another month expense that must NOT count)
    _create_expense(
        client,
        headers_a,
        merchant_name="DMart",
        invoice_date="2026-11-03",
        currency="INR",
        category_id=cats_a["Groceries"],
        subtotal=1600.0,
        total_amount=1600.0,
    )
    _create_expense(
        client,
        headers_a,
        merchant_name="Uber",
        invoice_date="2026-11-10",
        currency="INR",
        category_id=cats_a["Travel & Fuel"],
        subtotal=1400.0,
        total_amount=1400.0,
    )
    _create_expense(
        client,
        headers_a,
        merchant_name="Foreign SaaS",
        invoice_date="2026-11-12",
        currency="USD",
        category_id=cats_a["Groceries"],
        subtotal=999.0,
        total_amount=999.0,
    )
    _create_expense(
        client,
        headers_a,
        merchant_name="October Grocery",
        invoice_date="2026-10-25",
        currency="INR",
        category_id=cats_a["Groceries"],
        subtotal=800.0,
        total_amount=800.0,
    )

    budgets = client.get("/api/budgets", params={"month_key": "2026-11"}, headers=headers_a).json()
    assert len(budgets) == 2
    assert budgets[0]["category_id"] is None
    assert budgets[0]["spent_amount"] == pytest.approx(3000.0)  # 1600 + 1400 (USD & Oct excluded)
    assert budgets[0]["pct_used"] == pytest.approx(60.0)
    assert budgets[0]["status"] == "ok"

    assert budgets[1]["category_id"] == cats_a["Groceries"]
    assert budgets[1]["spent_amount"] == pytest.approx(1600.0)
    assert budgets[1]["pct_used"] == pytest.approx(80.0)
    assert budgets[1]["status"] == "warning"

    # Foreign category & cross-user budget delete rejected
    assert (
        client.put(
            "/api/budgets",
            json={"category_id": cats_b["Groceries"], "month_key": "2026-11", "amount_limit": 500.0},
            headers=headers_a,
        ).status_code
        == 404
    )
    assert client.delete(f"/api/budgets/{groc_budget['id']}", headers=headers_b).status_code == 404
    assert client.delete(f"/api/budgets/{groc_budget['id']}", headers=headers_a).status_code == 200


def test_spending_alerts_across_create_confirm_update_and_read_endpoints(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Crossing 80% & 100% triggers warning & exceeded alerts on POST, /confirm, and PUT."""
    _disable_external_ai(monkeypatch)
    headers_a, _, cats_a = _register_and_get_context(client, "alerts_a@example.com")
    headers_b, _, _ = _register_and_get_context(client, "alerts_b@example.com")

    # 1. POST /api/expenses path (Month 2026-11, Groceries limit 1000 @ 80%)
    client.put(
        "/api/budgets",
        json={
            "category_id": cats_a["Groceries"],
            "month_key": "2026-11",
            "amount_limit": 1000.0,
            "warning_pct": 80,
        },
        headers=headers_a,
    )
    _create_expense(
        client,
        headers_a,
        merchant_name="Fresh Mart",
        invoice_date="2026-11-02",
        category_id=cats_a["Groceries"],
        subtotal=800.0,
        total_amount=800.0,
    )
    alerts_1 = client.get("/api/alerts", headers=headers_a).json()
    assert len(alerts_1) == 1
    assert alerts_1[0]["level"] == "warning"
    assert alerts_1[0]["is_read"] is False
    assert client.get("/api/alerts/unread-count", headers=headers_a).json() == {"unread_count": 1}

    _create_expense(
        client,
        headers_a,
        merchant_name="Fresh Mart",
        invoice_date="2026-11-04",
        category_id=cats_a["Groceries"],
        subtotal=250.0,
        total_amount=250.0,
    )
    alerts_2 = client.get("/api/alerts", headers=headers_a).json()
    assert len(alerts_2) == 2
    assert {a["level"] for a in alerts_2} == {"warning", "exceeded"}
    assert client.get("/api/alerts/unread-count", headers=headers_a).json() == {"unread_count": 2}

    # 2. POST /api/expenses/confirm path (Month 2026-10, Dining & Food limit 1000 @ 80%)
    client.put(
        "/api/budgets",
        json={
            "category_id": cats_a["Dining & Food"],
            "month_key": "2026-10",
            "amount_limit": 1000.0,
            "warning_pct": 80,
        },
        headers=headers_a,
    )
    pdf_warn = _make_digital_pdf("Swiggy Bistro", "SB-1", "2026-10-10", 850.0)
    ext_warn = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("warn.pdf", pdf_warn, "application/pdf"))],
        headers=headers_a,
    )
    assert ext_warn.status_code == 200
    d_warn = ext_warn.json()[0]
    conf_warn = client.post(
        "/api/expenses/confirm",
        json={
            "draft_id": d_warn["draft_id"],
            "merchant_name": d_warn["merchant_name"],
            "invoice_number": d_warn["invoice_number"],
            "invoice_date": "2026-10-10",
            "currency": "INR",
            "category_id": cats_a["Dining & Food"],
            "subtotal": 850.0,
            "total_amount": 850.0,
            "line_items": d_warn["line_items"],
        },
        headers=headers_a,
    )
    assert conf_warn.status_code == 201
    oct_alerts_1 = [
        a for a in client.get("/api/alerts", headers=headers_a).json() if a["month_key"] == "2026-10"
    ]
    assert len(oct_alerts_1) == 1
    assert oct_alerts_1[0]["level"] == "warning"

    pdf_exc = _make_digital_pdf("Zomato Dinner", "ZD-2", "2026-10-15", 200.0)
    ext_exc = client.post(
        "/api/ocr/extract-batch",
        params={"use_ai": "false"},
        files=[("files", ("exc.pdf", pdf_exc, "application/pdf"))],
        headers=headers_a,
    )
    assert ext_exc.status_code == 200
    d_exc = ext_exc.json()[0]
    conf_exc = client.post(
        "/api/expenses/confirm",
        json={
            "draft_id": d_exc["draft_id"],
            "merchant_name": d_exc["merchant_name"],
            "invoice_number": d_exc["invoice_number"],
            "invoice_date": "2026-10-15",
            "currency": "INR",
            "category_id": cats_a["Dining & Food"],
            "subtotal": 200.0,
            "total_amount": 200.0,
            "line_items": d_exc["line_items"],
        },
        headers=headers_a,
    )
    assert conf_exc.status_code == 201
    oct_alerts_2 = [
        a for a in client.get("/api/alerts", headers=headers_a).json() if a["month_key"] == "2026-10"
    ]
    assert {a["level"] for a in oct_alerts_2} == {"warning", "exceeded"}
    assert client.get("/api/alerts/unread-count", headers=headers_a).json() == {"unread_count": 4}

    # 3. PUT /api/expenses/{id} path (Month 2026-09, Travel & Fuel limit 1000 @ 80%)
    client.put(
        "/api/budgets",
        json={
            "category_id": cats_a["Travel & Fuel"],
            "month_key": "2026-09",
            "amount_limit": 1000.0,
            "warning_pct": 80,
        },
        headers=headers_a,
    )
    travel_exp = _create_expense(
        client,
        headers_a,
        merchant_name="Uber Rides",
        invoice_date="2026-09-08",
        category_id=cats_a["Travel & Fuel"],
        subtotal=500.0,
        total_amount=500.0,
    )
    # 50% -> still 0 alerts in 2026-09
    assert [
        a for a in client.get("/api/alerts", headers=headers_a).json() if a["month_key"] == "2026-09"
    ] == []

    # Update to 850 (85%) -> warning alert
    put_warn = client.put(
        f"/api/expenses/{travel_exp['id']}",
        json={
            "merchant_name": "Uber Rides",
            "invoice_date": "2026-09-08",
            "currency": "INR",
            "category_id": cats_a["Travel & Fuel"],
            "subtotal": 850.0,
            "total_amount": 850.0,
        },
        headers=headers_a,
    )
    assert put_warn.status_code == 200
    sep_alerts_1 = [
        a for a in client.get("/api/alerts", headers=headers_a).json() if a["month_key"] == "2026-09"
    ]
    assert len(sep_alerts_1) == 1
    assert sep_alerts_1[0]["level"] == "warning"

    # Update to 1100 (110%) -> exceeded alert
    put_exc = client.put(
        f"/api/expenses/{travel_exp['id']}",
        json={
            "merchant_name": "Uber Rides",
            "invoice_date": "2026-09-08",
            "currency": "INR",
            "category_id": cats_a["Travel & Fuel"],
            "subtotal": 1100.0,
            "total_amount": 1100.0,
        },
        headers=headers_a,
    )
    assert put_exc.status_code == 200
    sep_alerts_2 = [
        a for a in client.get("/api/alerts", headers=headers_a).json() if a["month_key"] == "2026-09"
    ]
    assert {a["level"] for a in sep_alerts_2} == {"warning", "exceeded"}

    # Read endpoints & isolation
    all_alerts = client.get("/api/alerts", headers=headers_a).json()
    assert len(all_alerts) == 6
    assert client.get("/api/alerts/unread-count", headers=headers_a).json() == {"unread_count": 6}

    # User B cannot see or mark User A's alerts read
    assert client.get("/api/alerts", headers=headers_b).json() == []
    assert client.post(f"/api/alerts/{all_alerts[0]['id']}/read", headers=headers_b).status_code == 404

    # Mark single alert read
    read_one = client.post(f"/api/alerts/{all_alerts[0]['id']}/read", headers=headers_a)
    assert read_one.status_code == 200
    assert read_one.json()["is_read"] is True
    assert client.get("/api/alerts/unread-count", headers=headers_a).json() == {"unread_count": 5}

    # Mark all remaining alerts read
    read_all = client.post("/api/alerts/read-all", headers=headers_a)
    assert read_all.status_code == 200
    assert read_all.json() == {"updated": 5}
    assert client.get("/api/alerts/unread-count", headers=headers_a).json() == {"unread_count": 0}
    assert client.get("/api/alerts", params={"unread_only": True}, headers=headers_a).json() == []


# ---------------------------------------------------------------------------
# Analytics & Multi-Currency Isolation Tests
# ---------------------------------------------------------------------------


def test_analytics_endpoints_and_multicurrency_isolation(client: TestClient) -> None:
    """Verify /currencies, /summary, /timeseries, /categories, /tax, /merchants and currency isolation."""
    headers_a, _, cats_a = _register_and_get_context(
        client, "analytics_a@example.com", default_currency="INR"
    )
    headers_b, _, cats_b = _register_and_get_context(
        client, "analytics_b@example.com", default_currency="INR"
    )

    # User A INR expenses:
    # 1) 2026-10-05 (W41): Alpha Mart, Groceries, sub=1000, cgst=90, sgst=90, total=1180, GSTIN present
    # 2) 2026-10-06 (W41): Alpha Mart, Groceries, sub=500, cgst=25, sgst=25, total=550, no GSTIN (tax > 0 -> GST invoice)
    # 3) 2026-10-14 (W42): Beta Bistro, Dining & Food, sub=800, igst=144, total=944, GSTIN present
    # 4) 2026-11-03 (W45): Gamma Local, Uncategorized (None), sub=300, no tax, total=300, no GSTIN
    _create_expense(
        client,
        headers_a,
        merchant_name="Alpha Mart",
        invoice_number="AM-1",
        invoice_date="2026-10-05",
        currency="INR",
        category_id=cats_a["Groceries"],
        subtotal=1000.0,
        cgst_amount=90.0,
        sgst_amount=90.0,
        total_amount=1180.0,
        gstin="29ALPHA1111A1Z1",
    )
    _create_expense(
        client,
        headers_a,
        merchant_name="Alpha Mart",
        invoice_number="AM-2",
        invoice_date="2026-10-06",
        currency="INR",
        category_id=cats_a["Groceries"],
        subtotal=500.0,
        cgst_amount=25.0,
        sgst_amount=25.0,
        total_amount=550.0,
        gstin=None,
    )
    _create_expense(
        client,
        headers_a,
        merchant_name="Beta Bistro",
        invoice_number="BB-3",
        invoice_date="2026-10-14",
        currency="INR",
        category_id=cats_a["Dining & Food"],
        subtotal=800.0,
        igst_amount=144.0,
        total_amount=944.0,
        gstin="27BETAB2222B1Z2",
    )
    _create_expense(
        client,
        headers_a,
        merchant_name="Gamma Local",
        invoice_number="GL-4",
        invoice_date="2026-11-03",
        currency="INR",
        category_id=None,
        subtotal=300.0,
        total_tax=0.0,
        total_amount=300.0,
        gstin=None,
    )

    # User A USD expenses (must NEVER be mixed into INR analytics sums)
    _create_expense(
        client,
        headers_a,
        merchant_name="AWS Cloud",
        invoice_number="AWS-USD-1",
        invoice_date="2026-10-20",
        currency="USD",
        category_id=cats_a["Office & Education"],
        subtotal=100.0,
        other_tax_amount=8.0,
        total_amount=108.0,
    )
    _create_expense(
        client,
        headers_a,
        merchant_name="Figma Inc",
        invoice_number="FIG-USD-2",
        invoice_date="2026-10-22",
        currency="USD",
        category_id=cats_a["Office & Education"],
        subtotal=50.0,
        total_tax=0.0,
        total_amount=50.0,
    )

    # User B INR expense (must NEVER leak into User A)
    _create_expense(
        client,
        headers_b,
        merchant_name="User B Secret",
        invoice_date="2026-10-10",
        currency="INR",
        category_id=cats_b["Shopping"],
        subtotal=99999.0,
        total_amount=99999.0,
    )

    # 1. /currencies (default INR always first)
    currencies = client.get("/api/analytics/currencies", headers=headers_a).json()
    assert currencies == ["INR", "USD"]

    # 2. /summary (default INR excludes USD)
    summary_inr = client.get("/api/analytics/summary", headers=headers_a).json()
    assert summary_inr["currency"] == "INR"
    assert summary_inr["expense_count"] == 4
    assert summary_inr["total_spend"] == pytest.approx(2974.0)  # 1180 + 550 + 944 + 300
    assert summary_inr["total_tax"] == pytest.approx(374.0)  # 180 + 50 + 144 + 0
    assert summary_inr["average_expense"] == pytest.approx(743.5)
    assert summary_inr["highest_expense"] == pytest.approx(1180.0)
    assert summary_inr["top_category"] == "Groceries"
    assert summary_inr["top_merchant"] == "Alpha Mart"
    assert summary_inr["period_start"] == "2026-10-05"
    assert summary_inr["period_end"] == "2026-11-03"

    # /summary with currency=USD returns only USD expenses
    summary_usd = client.get(
        "/api/analytics/summary", params={"currency": "usd"}, headers=headers_a
    ).json()
    assert summary_usd["currency"] == "USD"
    assert summary_usd["expense_count"] == 2
    assert summary_usd["total_spend"] == pytest.approx(158.0)
    assert summary_usd["total_tax"] == pytest.approx(8.0)
    assert summary_usd["top_merchant"] == "AWS Cloud"

    # 3. /timeseries: daily, weekly, monthly
    ts_daily = client.get(
        "/api/analytics/timeseries", params={"granularity": "daily"}, headers=headers_a
    ).json()
    assert [p["period"] for p in ts_daily] == [
        "2026-10-05",
        "2026-10-06",
        "2026-10-14",
        "2026-11-03",
    ]
    assert sum(p["total_amount"] for p in ts_daily) == pytest.approx(2974.0)

    ts_weekly = client.get(
        "/api/analytics/timeseries", params={"granularity": "weekly"}, headers=headers_a
    ).json()
    assert [p["period"] for p in ts_weekly] == ["2026-W41", "2026-W42", "2026-W45"]
    assert ts_weekly[0]["expense_count"] == 2
    assert ts_weekly[0]["total_amount"] == pytest.approx(1730.0)
    assert ts_weekly[0]["label"] == "W41 (Oct 5)"

    ts_monthly = client.get(
        "/api/analytics/timeseries", params={"granularity": "monthly"}, headers=headers_a
    ).json()
    assert [p["period"] for p in ts_monthly] == ["2026-10", "2026-11"]
    assert [p["label"] for p in ts_monthly] == ["Oct 2026", "Nov 2026"]
    assert ts_monthly[0]["total_amount"] == pytest.approx(2674.0)
    assert ts_monthly[1]["total_amount"] == pytest.approx(300.0)

    # 4. /categories (sorted descending, includes Uncategorized with #64748b)
    cats_inr = client.get("/api/analytics/categories", headers=headers_a).json()
    assert [c["category_name"] for c in cats_inr] == [
        "Groceries",
        "Dining & Food",
        "Uncategorized",
    ]
    assert cats_inr[0]["total_amount"] == pytest.approx(1730.0)
    assert cats_inr[0]["expense_count"] == 2
    assert cats_inr[2]["category_id"] is None
    assert cats_inr[2]["category_color"] == "#64748b"
    assert sum(c["share_pct"] for c in cats_inr) == pytest.approx(100.0, abs=0.05)

    # 5. /tax
    tax_inr = client.get("/api/analytics/tax", headers=headers_a).json()
    assert tax_inr["subtotal"] == pytest.approx(2600.0)
    assert tax_inr["cgst_amount"] == pytest.approx(115.0)
    assert tax_inr["sgst_amount"] == pytest.approx(115.0)
    assert tax_inr["igst_amount"] == pytest.approx(144.0)
    assert tax_inr["other_tax_amount"] == pytest.approx(0.0)
    assert tax_inr["total_tax"] == pytest.approx(374.0)
    assert tax_inr["total_amount"] == pytest.approx(2974.0)
    assert tax_inr["effective_tax_rate_pct"] == pytest.approx(round((374.0 / 2600.0) * 100.0, 2))
    assert tax_inr["gst_invoice_count"] == 3
    assert tax_inr["total_invoice_count"] == 4

    # 6. /merchants (with limit)
    merchants_top2 = client.get(
        "/api/analytics/merchants", params={"limit": 2}, headers=headers_a
    ).json()
    assert len(merchants_top2) == 2
    assert merchants_top2[0]["merchant_name"] == "Alpha Mart"
    assert merchants_top2[0]["total_amount"] == pytest.approx(1730.0)
    assert merchants_top2[0]["total_tax"] == pytest.approx(230.0)
    assert merchants_top2[0]["expense_count"] == 2
    assert merchants_top2[0]["average_amount"] == pytest.approx(865.0)
    assert merchants_top2[0]["last_invoice_date"] == "2026-10-06"
    assert merchants_top2[1]["merchant_name"] == "Beta Bistro"


# ---------------------------------------------------------------------------
# Excel & PDF Export Tests
# ---------------------------------------------------------------------------


def test_export_excel_and_pdf_reports_with_filters_and_inr_symbols(
    client: TestClient,
) -> None:
    """GET /api/exports/excel & /pdf generate valid styled reports honoring filters and INR symbols."""
    headers_a, _, cats_a = _register_and_get_context(
        client, "export_a@example.com", full_name="Priya Nair", default_currency="INR"
    )
    headers_b, _, cats_b = _register_and_get_context(
        client, "export_b@example.com", full_name="Other User", default_currency="INR"
    )

    _create_expense(
        client,
        headers_a,
        merchant_name="Café ₹ Express",
        invoice_number="CFE-101",
        invoice_date="2026-11-10",
        currency="INR",
        category_id=cats_a["Dining & Food"],
        subtotal=1000.0,
        cgst_amount=90.0,
        sgst_amount=90.0,
        total_amount=1180.0,
        gstin="29CAFE1234A1Z5",
        notes="Paid ₹1,180 via UPI",
        line_items=[
            {
                "description": "Filter Coffee Pack",
                "quantity": 2.0,
                "unit_price": 250.0,
                "tax_rate": 18.0,
                "total_price": 500.0,
            },
            {
                "description": "Artisan Snacks Box",
                "quantity": 1.0,
                "unit_price": 500.0,
                "tax_rate": 18.0,
                "total_price": 500.0,
            },
        ],
    )
    _create_expense(
        client,
        headers_a,
        merchant_name="DMart Superstore",
        invoice_number="DM-202",
        invoice_date="2026-11-12",
        currency="INR",
        category_id=cats_a["Groceries"],
        subtotal=400.0,
        total_tax=0.0,
        total_amount=400.0,
        notes="Exempt groceries",
        line_items=[
            {
                "description": "Organic Rice 5kg",
                "quantity": 1.0,
                "unit_price": 400.0,
                "tax_rate": 0.0,
                "total_price": 400.0,
            }
        ],
    )
    _create_expense(
        client,
        headers_a,
        merchant_name="AWS Global",
        invoice_number="AWS-303",
        invoice_date="2026-11-15",
        currency="USD",
        category_id=cats_a["Office & Education"],
        subtotal=50.0,
        other_tax_amount=5.0,
        total_amount=55.0,
        notes="Cloud billing USD",
    )
    # User B expense must never appear in User A's exports
    _create_expense(
        client,
        headers_b,
        merchant_name="User B Confidential Vendor",
        invoice_number="SEC-999",
        invoice_date="2026-11-12",
        currency="INR",
        category_id=cats_b["Shopping"],
        subtotal=7777.0,
        total_amount=7777.0,
    )

    # Unauthenticated access rejected
    assert client.get("/api/exports/excel").status_code == 401
    assert client.get("/api/exports/pdf").status_code == 401

    # 1. Unfiltered Excel workbook: verify all 3 sheets and rows
    xl_all_resp = client.get("/api/exports/excel", headers=headers_a)
    assert xl_all_resp.status_code == 200
    assert xl_all_resp.headers["content-type"].startswith(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    assert "attachment" in xl_all_resp.headers["content-disposition"]
    assert ".xlsx" in xl_all_resp.headers["content-disposition"]

    wb_all = openpyxl.load_workbook(io.BytesIO(xl_all_resp.content), data_only=True)
    assert wb_all.sheetnames == ["Summary & Tax", "Expenses Ledger", "Line Items"]

    ws_summary = wb_all["Summary & Tax"]
    summary_text = " ".join(
        str(cell.value) for row in ws_summary.iter_rows() for cell in row if cell.value is not None
    )
    assert "Priya Nair" in summary_text
    assert "INR" in summary_text
    assert "USD" in summary_text

    ws_ledger = wb_all["Expenses Ledger"]
    assert ws_ledger.freeze_panes == "A2"
    ledger_headers = [ws_ledger.cell(row=1, column=c).value for c in range(1, 18)]
    assert ledger_headers == [
        "ID",
        "Date",
        "Merchant",
        "Invoice No",
        "Category",
        "Currency",
        "Subtotal",
        "CGST",
        "SGST",
        "IGST",
        "Other Tax",
        "Total Tax",
        "Total Amount",
        "GSTIN",
        "Payment Method",
        "OCR Source",
        "Notes",
    ]
    ledger_merchants = [
        ws_ledger.cell(row=r, column=3).value
        for r in range(2, ws_ledger.max_row + 1)
        if ws_ledger.cell(row=r, column=1).value != "TOTAL"
    ]
    assert set(ledger_merchants) == {"AWS Global", "DMart Superstore", "Café ₹ Express"}
    assert "User B Confidential Vendor" not in ledger_merchants

    ws_items = wb_all["Line Items"]
    assert ws_items.freeze_panes == "A2"
    item_headers = [ws_items.cell(row=1, column=c).value for c in range(1, 9)]
    assert item_headers == [
        "Expense ID",
        "Date",
        "Merchant",
        "Description",
        "Quantity",
        "Unit Price",
        "Tax Rate (%)",
        "Total Price",
    ]
    item_descriptions = [ws_items.cell(row=r, column=4).value for r in range(2, ws_items.max_row + 1)]
    assert set(item_descriptions) == {
        "Filter Coffee Pack",
        "Artisan Snacks Box",
        "Organic Rice 5kg",
    }

    # 2. Filtered Excel workbook (currency=INR & has_tax=True -> only Café ₹ Express)
    xl_filtered_resp = client.get(
        "/api/exports/excel",
        params={"currency": "INR", "has_tax": True, "start_date": "2026-11-01", "end_date": "2026-11-30"},
        headers=headers_a,
    )
    assert xl_filtered_resp.status_code == 200
    wb_flt = openpyxl.load_workbook(io.BytesIO(xl_filtered_resp.content), data_only=True)
    ws_flt_ledger = wb_flt["Expenses Ledger"]
    flt_merchants = [
        ws_flt_ledger.cell(row=r, column=3).value
        for r in range(2, ws_flt_ledger.max_row + 1)
        if ws_flt_ledger.cell(row=r, column=1).value != "TOTAL"
    ]
    assert flt_merchants == ["Café ₹ Express"]
    ws_flt_items = wb_flt["Line Items"]
    flt_item_descs = [
        ws_flt_items.cell(row=r, column=4).value for r in range(2, ws_flt_items.max_row + 1)
    ]
    assert flt_item_descs == ["Filter Coffee Pack", "Artisan Snacks Box"]

    # 3. Unfiltered PDF export: %PDF- header + pdfplumber extracted text + INR/Rs. sanitization
    pdf_all_resp = client.get("/api/exports/pdf", headers=headers_a)
    assert pdf_all_resp.status_code == 200
    assert pdf_all_resp.headers["content-type"].startswith("application/pdf")
    assert pdf_all_resp.content.startswith(PDF_MAGIC)

    with pdfplumber.open(io.BytesIO(pdf_all_resp.content)) as pdf:
        assert len(pdf.pages) >= 1
        full_pdf_text = "\n".join((page.extract_text() or "") for page in pdf.pages)

    assert "Expense & GST Tax Report" in full_pdf_text
    assert "Priya Nair" in full_pdf_text
    assert "Currency & GST Tax Summary" in full_pdf_text
    assert "Category Breakdown" in full_pdf_text
    assert "Itemized Expenses" in full_pdf_text
    assert "INR" in full_pdf_text
    assert "Rs." in full_pdf_text  # '₹' safely converted to 'Rs. ' for Helvetica Latin-1
    assert "DMart Superstore" in full_pdf_text
    assert "AWS Global" in full_pdf_text
    assert "Page 1 of" in full_pdf_text
    assert "User B Confidential Vendor" not in full_pdf_text

    # 4. Filtered PDF export (category_id=Dining & Food, currency=INR, has_tax=True)
    pdf_flt_resp = client.get(
        "/api/exports/pdf",
        params={
            "category_id": cats_a["Dining & Food"],
            "currency": "INR",
            "has_tax": True,
            "q": "CFE-101",
        },
        headers=headers_a,
    )
    assert pdf_flt_resp.status_code == 200
    assert pdf_flt_resp.content.startswith(PDF_MAGIC)

    with pdfplumber.open(io.BytesIO(pdf_flt_resp.content)) as pdf_flt:
        flt_pdf_text = "\n".join((page.extract_text() or "") for page in pdf_flt.pages)

    assert "Category: Dining & Food" in flt_pdf_text
    assert "Currency: INR" in flt_pdf_text
    assert "Taxable Only (Tax > 0)" in flt_pdf_text
    assert "1,180.00" in flt_pdf_text
    assert "DMart Superstore" not in flt_pdf_text
    assert "AWS Global" not in flt_pdf_text
