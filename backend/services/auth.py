"""Authentication, password hashing, JWT utilities, and default category seeding."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

import bcrypt
import jwt
from fastapi import Depends, HTTPException, Query, Request, status
from sqlalchemy.orm import Session

from backend.config import settings
from backend.database import get_db
from backend.models import Category, User

DEFAULT_CATEGORIES: list[tuple[str, str, str]] = [
    ("Groceries", "#10b981", "shopping-cart"),
    ("Dining & Food", "#f59e0b", "utensils"),
    ("Shopping", "#ec4899", "shopping-bag"),
    ("Travel & Fuel", "#3b82f6", "car"),
    ("Bills & Utilities", "#8b5cf6", "zap"),
    ("Healthcare", "#ef4444", "heart-pulse"),
    ("Entertainment", "#6366f1", "film"),
    ("Office & Education", "#14b8a6", "book-open"),
    ("Other", "#64748b", "tag"),
]

_BCRYPT_MAX_BYTES = 72


def _truncate_password_bytes(password: str) -> bytes:
    """Encode password as UTF-8 truncated to bcrypt's 72-byte hard limit."""
    return password.encode("utf-8")[:_BCRYPT_MAX_BYTES]


def hash_password(password: str) -> str:
    """Hash a plaintext password using bcrypt."""
    hashed = bcrypt.hashpw(_truncate_password_bytes(password), bcrypt.gensalt())
    return hashed.decode("utf-8")


def verify_password(plain: str, hashed: str) -> bool:
    """Verify a plaintext password against a stored bcrypt hash."""
    if not hashed or not isinstance(plain, str):
        return False
    try:
        return bcrypt.checkpw(_truncate_password_bytes(plain), hashed.encode("utf-8"))
    except (ValueError, TypeError):
        return False


def create_access_token(user_id: int, email: str) -> str:
    """Create a signed JWT access token for the given user."""
    now = datetime.now(timezone.utc)
    expires_at = now + timedelta(minutes=settings.JWT_EXPIRE_MINUTES)
    payload: dict[str, Any] = {
        "sub": str(user_id),
        "user_id": user_id,
        "email": email,
        "iat": now,
        "exp": expires_at,
    }
    return jwt.encode(payload, settings.JWT_SECRET, algorithm=settings.JWT_ALGORITHM)


def decode_access_token(token: str) -> dict[str, Any]:
    """Decode and validate a JWT access token using runtime settings."""
    return jwt.decode(
        token,
        settings.JWT_SECRET,
        algorithms=[settings.JWT_ALGORITHM],
    )


def seed_default_categories(db: Session, user_id: int) -> list[Category]:
    """Idempotently create the 9 default categories for a user and return them."""
    existing_by_name = {
        category.name: category
        for category in db.query(Category).filter(Category.user_id == user_id).all()
    }
    categories: list[Category] = []
    created_any = False

    for name, color, icon in DEFAULT_CATEGORIES:
        category = existing_by_name.get(name)
        if category is None:
            category = Category(
                user_id=user_id,
                name=name,
                color=color,
                icon=icon,
                is_default=True,
            )
            db.add(category)
            created_any = True
        categories.append(category)

    if created_any:
        db.commit()
        for category in categories:
            db.refresh(category)

    return categories


def _extract_token(request: Request, query_token: str | None) -> str:
    """Extract JWT from Authorization Bearer header or query token parameter."""
    auth_header = request.headers.get("authorization")
    if auth_header:
        scheme, _, credentials = auth_header.strip().partition(" ")
        if scheme.lower() != "bearer" or not credentials.strip():
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid authentication credentials",
                headers={"WWW-Authenticate": "Bearer"},
            )
        return credentials.strip()

    if query_token and query_token.strip():
        return query_token.strip()

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Not authenticated",
        headers={"WWW-Authenticate": "Bearer"},
    )


def get_current_user(
    request: Request,
    db: Session = Depends(get_db),
    token: str | None = Query(default=None),
) -> User:
    """FastAPI dependency resolving the authenticated User from Bearer header or ?token=."""
    raw_token = _extract_token(request, token)
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Invalid or expired authentication token",
        headers={"WWW-Authenticate": "Bearer"},
    )

    try:
        payload = decode_access_token(raw_token)
        subject = payload.get("sub")
        if subject is None:
            raise credentials_exception
        user_id = int(subject)
    except (jwt.PyJWTError, ValueError, TypeError):
        raise credentials_exception

    user = db.query(User).filter(User.id == user_id).first()
    if user is None:
        raise credentials_exception
    return user
