"""Application configuration powered by pydantic-settings."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

BASE_DIR = Path(__file__).resolve().parent.parent
_DEFAULT_DATABASE_URL = f"sqlite:///{(BASE_DIR / 'storage' / 'tracker.db').as_posix()}"


class Settings(BaseSettings):
    """Runtime settings loaded from environment variables and optional .env file."""

    BASE_DIR: Path = BASE_DIR
    STORAGE_DIR: Path = BASE_DIR / "storage"
    STAGING_DIR: Path = BASE_DIR / "storage" / "staging"
    UPLOADS_DIR: Path = BASE_DIR / "storage" / "uploads"
    FRONTEND_DIR: Path = BASE_DIR / "frontend"

    DATABASE_URL: str = _DEFAULT_DATABASE_URL

    JWT_SECRET: str = "change-me-in-production"
    JWT_ALGORITHM: str = "HS256"
    JWT_EXPIRE_MINUTES: int = 10080

    MAX_UPLOAD_MB: int = 15
    ALLOWED_EXTENSIONS: set[str] = {".jpg", ".jpeg", ".png", ".webp", ".pdf"}
    DEFAULT_CURRENCY: str = "INR"

    GEMINI_API_KEY: str = ""
    OPENAI_API_KEY: str = ""

    SMTP_HOST: str = ""
    SMTP_PORT: int = 587
    SMTP_USER: str = ""
    SMTP_PASSWORD: str = ""
    SMTP_FROM: str = ""

    model_config = SettingsConfigDict(
        env_file=str(BASE_DIR / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    @field_validator("DATABASE_URL", mode="before")
    @classmethod
    def _default_database_url_if_blank(cls, value: Any) -> str:
        if value is None or (isinstance(value, str) and not value.strip()):
            return _DEFAULT_DATABASE_URL
        return str(value).strip()

    @field_validator("JWT_SECRET", mode="before")
    @classmethod
    def _default_jwt_secret_if_blank(cls, value: Any) -> str:
        if value is None or (isinstance(value, str) and not value.strip()):
            return "change-me-in-production"
        return str(value)

    @field_validator("DEFAULT_CURRENCY", mode="before")
    @classmethod
    def _default_currency_if_blank(cls, value: Any) -> str:
        if value is None or (isinstance(value, str) and not value.strip()):
            return "INR"
        return str(value).strip().upper()

    @field_validator("SMTP_PORT", mode="before")
    @classmethod
    def _default_smtp_port_if_blank(cls, value: Any) -> int | Any:
        if value is None or (isinstance(value, str) and not value.strip()):
            return 587
        return value

    @field_validator(
        "GEMINI_API_KEY",
        "OPENAI_API_KEY",
        "SMTP_HOST",
        "SMTP_USER",
        "SMTP_PASSWORD",
        "SMTP_FROM",
        mode="before",
    )
    @classmethod
    def _coerce_none_to_empty_str(cls, value: Any) -> str:
        if value is None:
            return ""
        return str(value)


settings = Settings()


def ensure_directories(cfg: Settings | None = None) -> None:
    """Create storage, staging, and upload directories if they do not exist."""
    target = cfg or settings
    for directory in (target.STORAGE_DIR, target.STAGING_DIR, target.UPLOADS_DIR):
        Path(directory).mkdir(parents=True, exist_ok=True)
