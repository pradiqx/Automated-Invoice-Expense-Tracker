"""Tests for authentication, demo seeding idempotency, and category CRUD."""

from __future__ import annotations

import io
from typing import Any

from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy.orm import Session

from backend.services.auth import DEFAULT_CATEGORIES
from backend.services.demo_seeder import DEMO_EMAIL, seed_demo_user

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def _register_user(
    client: TestClient,
    *,
    full_name: str = "Alice Sharma",
    email: str = "alice@example.com",
    password: str = "StrongPass123!",
    default_currency: str = "inr",
) -> dict[str, Any]:
    response = client.post(
        "/api/auth/register",
        json={
            "full_name": full_name,
            "email": email,
            "password": password,
            "default_currency": default_currency,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def test_register_seeds_default_categories_and_rejects_duplicate_email(
    client: TestClient,
) -> None:
    """Registration returns 201 + JWT, seeds 9 defaults, and rejects duplicate emails with 409."""
    body = _register_user(client, email="Alice.Sharma@Example.com", default_currency="inr")

    assert body["token_type"] == "bearer"
    assert isinstance(body["access_token"], str) and body["access_token"]
    user = body["user"]
    assert user["email"] == "alice.sharma@example.com"
    assert user["full_name"] == "Alice Sharma"
    assert user["default_currency"] == "INR"
    assert user["is_demo"] is False

    cats_resp = client.get("/api/categories/", headers=_auth_headers(body["access_token"]))
    assert cats_resp.status_code == 200
    categories = cats_resp.json()
    assert len(categories) == 9
    assert all(cat["is_default"] is True for cat in categories)
    expected_names = {name for name, _, _ in DEFAULT_CATEGORIES}
    assert {cat["name"] for cat in categories} == expected_names

    dup_resp = client.post(
        "/api/auth/register",
        json={
            "full_name": "Another Alice",
            "email": "alice.sharma@example.com",
            "password": "AnotherPassword123",
            "default_currency": "USD",
        },
    )
    assert dup_resp.status_code == 409


def test_login_valid_and_invalid_credentials(client: TestClient) -> None:
    """Valid login returns 200 + JWT; wrong password or nonexistent email returns 401."""
    long_password = "P" * 80 + "xyz!"
    reg = _register_user(client, email="bob@example.com", password=long_password)

    ok_resp = client.post(
        "/api/auth/login",
        json={"email": "  BOB@EXAMPLE.COM ", "password": long_password},
    )
    assert ok_resp.status_code == 200
    ok_body = ok_resp.json()
    assert ok_body["token_type"] == "bearer"
    assert isinstance(ok_body["access_token"], str) and ok_body["access_token"]
    assert ok_body["user"]["id"] == reg["user"]["id"]
    assert ok_body["user"]["email"] == "bob@example.com"

    wrong_pw_resp = client.post(
        "/api/auth/login",
        json={"email": "bob@example.com", "password": "wrong-password"},
    )
    assert wrong_pw_resp.status_code == 401

    missing_email_resp = client.post(
        "/api/auth/login",
        json={"email": "nobody@example.com", "password": long_password},
    )
    assert missing_email_resp.status_code == 401


def test_auth_me_bearer_query_and_unauthorized_cases(client: TestClient) -> None:
    """/api/auth/me accepts Bearer header or ?token=, and rejects missing/invalid tokens with 401."""
    reg = _register_user(client, email="me_user@example.com")
    token = reg["access_token"]

    bearer_resp = client.get("/api/auth/me", headers=_auth_headers(token))
    assert bearer_resp.status_code == 200
    assert bearer_resp.json()["email"] == "me_user@example.com"

    query_resp = client.get("/api/auth/me", params={"token": token})
    assert query_resp.status_code == 200
    assert query_resp.json()["id"] == reg["user"]["id"]

    assert client.get("/api/auth/me").status_code == 401
    assert client.get("/api/auth/me", headers={"Authorization": "Bearer invalid.jwt.token"}).status_code == 401
    assert client.get("/api/auth/me", headers={"Authorization": f"Basic {token}"}).status_code == 401
    assert client.get("/api/auth/me", params={"token": "not-a-valid-token"}).status_code == 401


def test_demo_endpoint_idempotency_and_readable_png_previews(
    client: TestClient,
    db_session: Session,
) -> None:
    """Calling /api/auth/demo twice returns the same demo user and 15 expenses with valid PNG previews."""
    first = client.post("/api/auth/demo")
    assert first.status_code == 200
    first_body = first.json()

    second = client.post("/api/auth/demo")
    assert second.status_code == 200
    second_body = second.json()

    assert first_body["user"]["id"] == second_body["user"]["id"]
    assert first_body["user"]["email"] == DEMO_EMAIL
    assert first_body["user"]["is_demo"] is True

    # Calling seed_demo_user directly again must remain strictly idempotent
    same_user = seed_demo_user(db_session)
    assert same_user.id == first_body["user"]["id"]

    token = second_body["access_token"]
    expenses_resp = client.get(
        "/api/expenses",
        params={"page_size": 50},
        headers=_auth_headers(token),
    )
    assert expenses_resp.status_code == 200
    expenses_data = expenses_resp.json()
    assert expenses_data["total"] == 15
    assert len(expenses_data["items"]) == 15

    for item in expenses_data["items"]:
        assert item["has_file"] is True
        assert item["preview_url"]
        preview_resp = client.get(item["preview_url"], params={"token": token})
        assert preview_resp.status_code == 200
        assert preview_resp.content.startswith(PNG_MAGIC)
        with Image.open(io.BytesIO(preview_resp.content)) as img:
            assert img.format == "PNG"
            assert img.width > 0 and img.height > 0


def test_custom_categories_crud_and_isolation(client: TestClient) -> None:
    """Custom categories support create/list/delete, block duplicates & default/cross-user deletes."""
    user_a = _register_user(client, email="cata@example.com")
    user_b = _register_user(client, email="catb@example.com")
    headers_a = _auth_headers(user_a["access_token"])
    headers_b = _auth_headers(user_b["access_token"])

    create_resp = client.post(
        "/api/categories",
        json={"name": "Cloud Hosting", "color": "#0ea5e9", "icon": "cloud"},
        headers=headers_a,
    )
    assert create_resp.status_code == 201, create_resp.text
    custom_cat = create_resp.json()
    assert custom_cat["name"] == "Cloud Hosting"
    assert custom_cat["color"] == "#0ea5e9"
    assert custom_cat["icon"] == "cloud"
    assert custom_cat["is_default"] is False

    # Case-insensitive duplicate custom category -> 409
    dup_custom_resp = client.post(
        "/api/categories",
        json={"name": "cloud hosting", "color": "#111111", "icon": "server"},
        headers=headers_a,
    )
    assert dup_custom_resp.status_code == 409

    # Case-insensitive duplicate against seeded default category -> 409
    dup_default_resp = client.post(
        "/api/categories",
        json={"name": "groceries"},
        headers=headers_a,
    )
    assert dup_default_resp.status_code == 409

    # User B should not see User A's custom category
    cats_b = client.get("/api/categories/", headers=headers_b).json()
    assert all(cat["id"] != custom_cat["id"] for cat in cats_b)

    # Cross-user DELETE -> 404
    cross_del_resp = client.delete(
        f"/api/categories/{custom_cat['id']}",
        headers=headers_b,
    )
    assert cross_del_resp.status_code == 404

    # Deleting a default category -> 400
    cats_a = client.get("/api/categories/", headers=headers_a).json()
    default_cat = next(cat for cat in cats_a if cat["is_default"])
    del_default_resp = client.delete(
        f"/api/categories/{default_cat['id']}",
        headers=headers_a,
    )
    assert del_default_resp.status_code == 400

    # Deleting own custom category -> 200
    del_custom_resp = client.delete(
        f"/api/categories/{custom_cat['id']}",
        headers=headers_a,
    )
    assert del_custom_resp.status_code == 200
    assert del_custom_resp.json() == {"deleted": True, "id": custom_cat["id"]}

    remaining_ids = {
        cat["id"] for cat in client.get("/api/categories/", headers=headers_a).json()
    }
    assert custom_cat["id"] not in remaining_ids


def test_update_profile_and_change_password(client: TestClient) -> None:
    """Authenticated users can update name/currency and change password; demo password is locked."""
    reg = _register_user(client, email="profile_user@example.com", password="OldPassword1")
    token = reg["access_token"]
    headers = _auth_headers(token)

    # Unauthenticated PATCH rejected
    assert (
        client.patch(
            "/api/auth/me",
            json={"full_name": "Nope", "default_currency": "USD"},
        ).status_code
        == 401
    )

    # Blank name rejected
    assert (
        client.patch(
            "/api/auth/me",
            json={"full_name": "   ", "default_currency": "USD"},
            headers=headers,
        ).status_code
        == 422
    )

    # Valid profile update persists
    patch_resp = client.patch(
        "/api/auth/me",
        json={"full_name": "Priya Nair", "default_currency": "usd"},
        headers=headers,
    )
    assert patch_resp.status_code == 200, patch_resp.text
    updated = patch_resp.json()
    assert updated["full_name"] == "Priya Nair"
    assert updated["default_currency"] == "USD"
    assert updated["email"] == "profile_user@example.com"

    # Wrong current password -> 400
    wrong_pw = client.post(
        "/api/auth/change-password",
        json={"current_password": "WrongPassword", "new_password": "NewPassword2"},
        headers=headers,
    )
    assert wrong_pw.status_code == 400

    # Valid password change -> login works with new password only
    ok_pw = client.post(
        "/api/auth/change-password",
        json={"current_password": "OldPassword1", "new_password": "NewPassword2"},
        headers=headers,
    )
    assert ok_pw.status_code == 200
    assert ok_pw.json() == {"status": "ok"}

    assert (
        client.post(
            "/api/auth/login",
            json={"email": "profile_user@example.com", "password": "OldPassword1"},
        ).status_code
        == 401
    )
    assert (
        client.post(
            "/api/auth/login",
            json={"email": "profile_user@example.com", "password": "NewPassword2"},
        ).status_code
        == 200
    )

    # Demo account cannot change password -> 403
    demo_token = client.post("/api/auth/demo").json()["access_token"]
    demo_pw = client.post(
        "/api/auth/change-password",
        json={"current_password": "Demo@1234", "new_password": "NewPassword2"},
        headers=_auth_headers(demo_token),
    )
    assert demo_pw.status_code == 403
