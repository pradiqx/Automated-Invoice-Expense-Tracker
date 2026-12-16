"""Tests for manual expense CRUD, search/filter/pagination, isolation, storage security, and utils."""

from __future__ import annotations

import io
from pathlib import Path
from typing import Any

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy.orm import Session

from backend.config import settings
from backend.models import Expense, ExpenseLineItem
from backend.services.storage import resolve_storage_path, save_upload_file

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def _register_and_get_context(
    client: TestClient,
    email: str,
    full_name: str = "Test User",
) -> tuple[dict[str, str], int, dict[str, int]]:
    reg_resp = client.post(
        "/api/auth/register",
        json={
            "full_name": full_name,
            "email": email,
            "password": "Password123!",
            "default_currency": "INR",
        },
    )
    assert reg_resp.status_code == 201, reg_resp.text
    reg_data = reg_resp.json()
    headers = {"Authorization": f"Bearer {reg_data['access_token']}"}
    cats_resp = client.get("/api/categories/", headers=headers)
    assert cats_resp.status_code == 200
    cat_map = {cat["name"]: cat["id"] for cat in cats_resp.json()}
    return headers, reg_data["user"]["id"], cat_map


def _make_sample_png_bytes(color: tuple[int, int, int] = (30, 120, 200)) -> bytes:
    img = Image.new("RGB", (120, 80), color=color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _create_expense(
    client: TestClient,
    headers: dict[str, str],
    **overrides: Any,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "merchant_name": "Default Merchant",
        "invoice_number": "INV-001",
        "invoice_date": "2026-10-15",
        "currency": "INR",
        "category_id": None,
        "subtotal": 1000.0,
        "cgst_amount": 90.0,
        "sgst_amount": 90.0,
        "igst_amount": 0.0,
        "other_tax_amount": 0.0,
        "total_tax": 0.0,
        "total_amount": 1180.0,
        "gstin": "29ABCDE1234F1Z5",
        "payment_method": "UPI",
        "notes": "Standard office purchase",
        "line_items": [],
    }
    payload.update(overrides)
    resp = client.post("/api/expenses", json=payload, headers=headers)
    return {"status_code": resp.status_code, "data": resp.json()}


def test_create_manual_expense_tax_autosum_line_items_and_category_validation(
    client: TestClient,
) -> None:
    """Manual POST /api/expenses auto-sums total_tax, persists line items, and rejects invalid/foreign categories."""
    headers_a, _, cats_a = _register_and_get_context(client, "exp_a@example.com")
    _, _, cats_b = _register_and_get_context(client, "exp_b@example.com")

    created_res = _create_expense(
        client,
        headers_a,
        merchant_name="Cloudflare India",
        invoice_number="CF-2026-11",
        invoice_date="2026-11-05",
        category_id=cats_a["Office & Education"],
        subtotal=2000.0,
        cgst_amount=180.0,
        sgst_amount=180.0,
        igst_amount=0.0,
        other_tax_amount=15.5,
        total_tax=0.0,  # omitted/zero triggers auto-sum
        total_amount=2375.5,
        line_items=[
            {
                "description": "Pro DNS Plan",
                "quantity": 1,
                "unit_price": 1500.0,
                "tax_rate": 18.0,
                "total_price": 1770.0,
            },
            {
                "description": "Workers Add-on",
                "quantity": 2,
                "unit_price": 250.0,
                "tax_rate": 18.0,
                "total_price": 590.0,
            },
        ],
    )
    assert created_res["status_code"] == 201
    exp = created_res["data"]
    assert exp["merchant_name"] == "Cloudflare India"
    assert exp["category_id"] == cats_a["Office & Education"]
    assert exp["category_name"] == "Office & Education"
    assert exp["total_tax"] == pytest.approx(375.5)
    assert exp["ocr_source"] == "manual"
    assert exp["has_file"] is False
    assert len(exp["line_items"]) == 2
    assert [li["description"] for li in exp["line_items"]] == ["Pro DNS Plan", "Workers Add-on"]
    assert [li["sort_order"] for li in exp["line_items"]] == [0, 1]

    # Verify persistence via GET
    fetched = client.get(f"/api/expenses/{exp['id']}", headers=headers_a)
    assert fetched.status_code == 200
    assert len(fetched.json()["line_items"]) == 2

    # Explicit total_tax > 0 is preserved when tax breakdown fields are 0
    explicit_tax_res = _create_expense(
        client,
        headers_a,
        merchant_name="Explicit Tax Vendor",
        subtotal=500.0,
        cgst_amount=0.0,
        sgst_amount=0.0,
        igst_amount=0.0,
        other_tax_amount=0.0,
        total_tax=45.0,
        total_amount=545.0,
    )
    assert explicit_tax_res["status_code"] == 201
    assert explicit_tax_res["data"]["total_tax"] == pytest.approx(45.0)

    # Invalid nonexistent category_id -> 404
    bad_cat = _create_expense(client, headers_a, category_id=999999)
    assert bad_cat["status_code"] == 404

    # Foreign category_id belonging to User B -> 404
    foreign_cat = _create_expense(client, headers_a, category_id=cats_b["Groceries"])
    assert foreign_cat["status_code"] == 404


def test_list_expenses_search_filters_sorting_pagination_and_full_match_totals(
    client: TestClient,
) -> None:
    """GET /api/expenses supports q, filters, sorting, pagination, and full-match aggregate sums."""
    headers, _, cats = _register_and_get_context(client, "search_user@example.com")

    fixtures = [
        dict(
            merchant_name="Alpha Mart",
            invoice_number="INV-ALPHA-10",
            invoice_date="2026-09-05",
            currency="INR",
            category_id=cats["Groceries"],
            subtotal=500.0,
            cgst_amount=25.0,
            sgst_amount=25.0,
            total_amount=550.0,
            gstin="29ALPHA1111A1Z1",
            notes="Monthly staples",
        ),
        dict(
            merchant_name="Beta Bistro",
            invoice_number="INV-BETA-20",
            invoice_date="2026-09-12",
            currency="INR",
            category_id=cats["Dining & Food"],
            subtotal=1200.0,
            cgst_amount=30.0,
            sgst_amount=30.0,
            total_amount=1260.0,
            gstin="27BETAB2222B1Z2",
            notes="Team dinner celebration",
        ),
        dict(
            merchant_name="Gamma Cloud",
            invoice_number="USD-9001",
            invoice_date="2026-09-20",
            currency="USD",
            category_id=cats["Office & Education"],
            subtotal=100.0,
            cgst_amount=0.0,
            sgst_amount=0.0,
            total_tax=0.0,
            total_amount=100.0,
            gstin=None,
            notes="Zero tax SaaS subscription",
        ),
        dict(
            merchant_name="Delta Travels",
            invoice_number="DLT-7788",
            invoice_date="2026-10-02",
            currency="INR",
            category_id=cats["Travel & Fuel"],
            subtotal=2000.0,
            cgst_amount=0.0,
            sgst_amount=0.0,
            igst_amount=360.0,
            total_amount=2360.0,
            gstin="07DELTA3333C1Z9",
            notes="Flight booking",
        ),
        dict(
            merchant_name="Epsilon Bakery",
            invoice_number="EPS-404",
            invoice_date="2026-10-10",
            currency="INR",
            category_id=cats["Dining & Food"],
            subtotal=300.0,
            cgst_amount=0.0,
            sgst_amount=0.0,
            total_tax=0.0,
            total_amount=300.0,
            gstin="29EPSLN4444D1Z4",
            notes="Fresh bread exempt",
        ),
    ]
    for spec in fixtures:
        res = _create_expense(client, headers, **spec)
        assert res["status_code"] == 201

    # q matches merchant_name, invoice_number, notes, and gstin
    assert client.get("/api/expenses", params={"q": "alpha"}, headers=headers).json()["total"] == 1
    assert client.get("/api/expenses", params={"q": "BETA-20"}, headers=headers).json()["total"] == 1
    assert client.get("/api/expenses", params={"q": "celebration"}, headers=headers).json()["total"] == 1
    assert client.get("/api/expenses", params={"q": "07DELTA3333"}, headers=headers).json()["total"] == 1

    # category_id filter
    dining_res = client.get(
        "/api/expenses",
        params={"category_id": cats["Dining & Food"]},
        headers=headers,
    ).json()
    assert dining_res["total"] == 2
    assert dining_res["total_amount"] == pytest.approx(1560.0)
    assert dining_res["total_tax"] == pytest.approx(60.0)

    # start_date / end_date filter
    sept_res = client.get(
        "/api/expenses",
        params={"start_date": "2026-09-01", "end_date": "2026-09-30"},
        headers=headers,
    ).json()
    assert sept_res["total"] == 3
    assert sept_res["total_amount"] == pytest.approx(550.0 + 1260.0 + 100.0)

    # currency filter (case-insensitive)
    usd_res = client.get("/api/expenses", params={"currency": "usd"}, headers=headers).json()
    assert usd_res["total"] == 1
    assert usd_res["items"][0]["merchant_name"] == "Gamma Cloud"

    # has_tax filter
    taxed_res = client.get("/api/expenses", params={"has_tax": True}, headers=headers).json()
    assert taxed_res["total"] == 3
    untaxed_res = client.get("/api/expenses", params={"has_tax": False}, headers=headers).json()
    assert untaxed_res["total"] == 2

    # Pagination + sorting + full-match totals across ALL 5 matches
    page1 = client.get(
        "/api/expenses",
        params={"page": 1, "page_size": 2, "sort_by": "total_amount", "sort_dir": "desc"},
        headers=headers,
    ).json()
    page2 = client.get(
        "/api/expenses",
        params={"page": 2, "page_size": 2, "sort_by": "total_amount", "sort_dir": "desc"},
        headers=headers,
    ).json()

    expected_full_amount = 550.0 + 1260.0 + 100.0 + 2360.0 + 300.0
    expected_full_tax = 50.0 + 60.0 + 0.0 + 360.0 + 0.0

    assert page1["total"] == 5
    assert page1["page"] == 1
    assert page1["page_size"] == 2
    assert len(page1["items"]) == 2
    assert [item["merchant_name"] for item in page1["items"]] == ["Delta Travels", "Beta Bistro"]
    assert page1["total_amount"] == pytest.approx(expected_full_amount)
    assert page1["total_tax"] == pytest.approx(expected_full_tax)

    assert page2["total"] == 5
    assert len(page2["items"]) == 2
    assert [item["merchant_name"] for item in page2["items"]] == ["Alpha Mart", "Epsilon Bakery"]
    assert page2["total_amount"] == pytest.approx(expected_full_amount)
    assert page2["total_tax"] == pytest.approx(expected_full_tax)

    asc_resp = client.get(
        "/api/expenses",
        params={"sort_by": "invoice_date", "sort_dir": "asc"},
        headers=headers,
    ).json()
    assert [item["invoice_date"] for item in asc_resp["items"]] == [
        "2026-09-05",
        "2026-09-12",
        "2026-09-20",
        "2026-10-02",
        "2026-10-10",
    ]


def test_update_expense_replaces_scalars_and_line_items(
    client: TestClient,
    db_session: Session,
) -> None:
    """PUT /api/expenses/{id} updates scalar fields and replaces all line items."""
    headers, _, cats = _register_and_get_context(client, "update_user@example.com")
    _, _, other_cats = _register_and_get_context(client, "update_other@example.com")

    created = _create_expense(
        client,
        headers,
        merchant_name="Old Merchant",
        category_id=cats["Shopping"],
        subtotal=100.0,
        cgst_amount=9.0,
        sgst_amount=9.0,
        total_amount=118.0,
        line_items=[
            {"description": "Old Item 1", "quantity": 1, "unit_price": 50.0, "total_price": 59.0},
            {"description": "Old Item 2", "quantity": 1, "unit_price": 50.0, "total_price": 59.0},
        ],
    )["data"]

    updated_resp = client.put(
        f"/api/expenses/{created['id']}",
        json={
            "merchant_name": "Updated Vendor Pvt Ltd",
            "invoice_number": "UPD-999",
            "invoice_date": "2026-11-12",
            "currency": "USD",
            "category_id": cats["Healthcare"],
            "subtotal": 400.0,
            "cgst_amount": 0.0,
            "sgst_amount": 0.0,
            "igst_amount": 40.0,
            "other_tax_amount": 0.0,
            "total_tax": 0.0,
            "total_amount": 440.0,
            "gstin": "29UPDAT1234Z1Z5",
            "payment_method": "Credit Card",
            "notes": "Updated medical invoice",
            "line_items": [
                {
                    "description": "Replacement Lab Test",
                    "quantity": 1,
                    "unit_price": 400.0,
                    "tax_rate": 10.0,
                    "total_price": 440.0,
                }
            ],
        },
        headers=headers,
    )
    assert updated_resp.status_code == 200, updated_resp.text
    updated = updated_resp.json()
    assert updated["merchant_name"] == "Updated Vendor Pvt Ltd"
    assert updated["invoice_number"] == "UPD-999"
    assert updated["currency"] == "USD"
    assert updated["category_id"] == cats["Healthcare"]
    assert updated["total_tax"] == pytest.approx(40.0)
    assert updated["total_amount"] == pytest.approx(440.0)
    assert updated["notes"] == "Updated medical invoice"
    assert len(updated["line_items"]) == 1
    assert updated["line_items"][0]["description"] == "Replacement Lab Test"

    fetched = client.get(f"/api/expenses/{created['id']}", headers=headers).json()
    assert len(fetched["line_items"]) == 1
    assert fetched["line_items"][0]["description"] == "Replacement Lab Test"

    # Old line items were deleted from DB (no orphans)
    db_items = (
        db_session.query(ExpenseLineItem)
        .filter(ExpenseLineItem.expense_id == created["id"])
        .all()
    )
    assert len(db_items) == 1
    assert db_items[0].description == "Replacement Lab Test"

    # Foreign category on PUT is rejected with 404
    bad_put = client.put(
        f"/api/expenses/{created['id']}",
        json={
            "merchant_name": "Updated Vendor Pvt Ltd",
            "invoice_date": "2026-11-12",
            "category_id": other_cats["Groceries"],
            "total_amount": 440.0,
        },
        headers=headers,
    )
    assert bad_put.status_code == 404


def test_delete_expense_removes_row_and_stored_files(
    client: TestClient,
    db_session: Session,
) -> None:
    """DELETE /api/expenses/{id} deletes the DB row and removes stored original and preview files."""
    headers, user_id, cats = _register_and_get_context(client, "delete_user@example.com")

    created = _create_expense(
        client,
        headers,
        merchant_name="File Attached Vendor",
        category_id=cats["Other"],
    )["data"]
    expense_id = created["id"]

    rel_file, rel_preview, file_hash = save_upload_file(
        user_id, "receipt.png", _make_sample_png_bytes()
    )
    exp_row = db_session.get(Expense, expense_id)
    assert exp_row is not None
    exp_row.file_path = rel_file
    exp_row.preview_path = rel_preview
    exp_row.original_filename = "receipt.png"
    exp_row.file_hash = file_hash
    db_session.commit()

    abs_file = Path(settings.STORAGE_DIR) / rel_file
    abs_preview = Path(settings.STORAGE_DIR) / rel_preview
    assert abs_file.is_file()
    assert abs_preview.is_file()

    del_resp = client.delete(f"/api/expenses/{expense_id}", headers=headers)
    assert del_resp.status_code == 200
    assert del_resp.json() == {"deleted": True, "id": expense_id}

    assert client.get(f"/api/expenses/{expense_id}", headers=headers).status_code == 404
    db_session.expire_all()
    assert db_session.get(Expense, expense_id) is None
    assert not abs_file.exists()
    assert not abs_preview.exists()


def test_strict_user_isolation_and_storage_path_traversal(
    client: TestClient,
    db_session: Session,
) -> None:
    """User B cannot access/mutate User A's expense or files; resolve_storage_path blocks traversal."""
    headers_a, user_a_id, cats_a = _register_and_get_context(client, "iso_a@example.com")
    headers_b, user_b_id, _ = _register_and_get_context(client, "iso_b@example.com")

    created = _create_expense(
        client,
        headers_a,
        merchant_name="Private Receipt Co",
        category_id=cats_a["Shopping"],
    )["data"]
    expense_id = created["id"]

    rel_file, rel_preview, file_hash = save_upload_file(
        user_a_id, "private_invoice.png", _make_sample_png_bytes((200, 40, 40))
    )
    exp_row = db_session.get(Expense, expense_id)
    assert exp_row is not None
    exp_row.file_path = rel_file
    exp_row.preview_path = rel_preview
    exp_row.original_filename = "private_invoice.png"
    exp_row.file_hash = file_hash
    db_session.commit()

    # Owner A can retrieve file and preview
    assert client.get(f"/api/expenses/{expense_id}/file", headers=headers_a).status_code == 200
    preview_a = client.get(f"/api/expenses/{expense_id}/preview", headers=headers_a)
    assert preview_a.status_code == 200
    assert preview_a.content.startswith(PNG_MAGIC)

    # User B is strictly blocked on all endpoints
    assert client.get(f"/api/expenses/{expense_id}", headers=headers_b).status_code in (403, 404)
    assert (
        client.put(
            f"/api/expenses/{expense_id}",
            json={
                "merchant_name": "Hijacked",
                "invoice_date": "2026-10-15",
                "total_amount": 1.0,
            },
            headers=headers_b,
        ).status_code
        in (403, 404)
    )
    assert client.delete(f"/api/expenses/{expense_id}", headers=headers_b).status_code in (403, 404)
    assert client.get(f"/api/expenses/{expense_id}/file", headers=headers_b).status_code in (403, 404)
    assert client.get(f"/api/expenses/{expense_id}/preview", headers=headers_b).status_code in (403, 404)

    # User A's expense never leaks into User B's list
    list_b = client.get("/api/expenses", headers=headers_b).json()
    assert list_b["total"] == 0
    assert list_b["items"] == []

    # Storage path traversal & cross-user ownership checks
    outside_secret = Path(settings.STORAGE_DIR).parent / "secret.txt"
    outside_secret.write_text("sensitive", encoding="utf-8")

    for bad_path in (
        "../secret.txt",
        f"uploads/{user_a_id}/../../secret.txt",
        f"uploads\\{user_a_id}\\..\\..\\secret.txt",
        "/etc/passwd",
        str(outside_secret),
    ):
        with pytest.raises(HTTPException) as exc_info:
            resolve_storage_path(bad_path, expected_user_id=user_a_id)
        assert exc_info.value.status_code == 403

    with pytest.raises(HTTPException) as cross_exc:
        resolve_storage_path(rel_file, expected_user_id=user_b_id)
    assert cross_exc.value.status_code == 403

    resolved_ok = resolve_storage_path(rel_file, expected_user_id=user_a_id)
    assert resolved_ok.is_file()

    # Endpoint also rejects a tampered traversal path stored in DB with 403
    exp_row.file_path = "../secret.txt"
    exp_row.preview_path = "../secret.txt"
    db_session.commit()
    assert client.get(f"/api/expenses/{expense_id}/file", headers=headers_a).status_code == 403
    assert client.get(f"/api/expenses/{expense_id}/preview", headers=headers_a).status_code == 403


def test_utils_endpoints_and_static_frontend_shell(client: TestClient) -> None:
    """Health, LAN network info, PNG QR code, index HTML, and offline Chart.js bundle work."""
    health = client.get("/api/health")
    assert health.status_code == 200
    assert health.json() == {"status": "ok", "version": "1.0.0"}

    net_info = client.get("/api/utils/network-info", params={"port": 8443, "scheme": "https"})
    assert net_info.status_code == 200
    net_data = net_info.json()
    assert net_data["port"] == 8443
    assert net_data["scheme"] == "https"
    assert net_data["ip"]
    assert net_data["lan_url"] == f"https://{net_data['ip']}:8443"

    assert client.get("/api/utils/network-info", params={"scheme": "ftp"}).status_code == 400

    qr_resp = client.get("/api/utils/lan-qr", params={"port": 8000, "scheme": "http"})
    assert qr_resp.status_code == 200
    assert qr_resp.headers["content-type"].startswith("image/png")
    assert qr_resp.content.startswith(PNG_MAGIC)
    with Image.open(io.BytesIO(qr_resp.content)) as qr_img:
        assert qr_img.format == "PNG"
        assert qr_img.width > 0 and qr_img.height > 0

    index_resp = client.get("/")
    assert index_resp.status_code == 200
    assert "text/html" in index_resp.headers["content-type"]
    assert "/static/vendor/chart.umd.min.js" in index_resp.text

    chart_resp = client.get("/static/vendor/chart.umd.min.js")
    assert chart_resp.status_code == 200
    assert len(chart_resp.content) > 50_000
    assert "Chart" in chart_resp.text
