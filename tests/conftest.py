"""Shared pytest fixtures for isolated SQLite database, storage paths, and FastAPI TestClient."""

from __future__ import annotations

from collections.abc import Generator
from pathlib import Path

import pytest
from sqlalchemy import Engine
from sqlalchemy.orm import Session, sessionmaker

from backend import database
from backend.config import ensure_directories, settings
from backend.database import Base, create_db_engine


@pytest.fixture(autouse=True)
def isolated_storage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Redirect storage, staging, and upload directories into pytest tmp_path."""
    storage_dir = tmp_path / "storage"
    staging_dir = storage_dir / "staging"
    uploads_dir = storage_dir / "uploads"

    monkeypatch.setattr(settings, "STORAGE_DIR", storage_dir)
    monkeypatch.setattr(settings, "STAGING_DIR", staging_dir)
    monkeypatch.setattr(settings, "UPLOADS_DIR", uploads_dir)
    ensure_directories(settings)
    return storage_dir


@pytest.fixture()
def db_engine(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    isolated_storage: Path,
) -> Generator[Engine, None, None]:
    """Create an isolated SQLite engine with all ORM tables created for the test."""
    import backend.models  # noqa: F401 - register ORM models on Base.metadata

    db_path = tmp_path / "test_tracker.db"
    db_url = f"sqlite:///{db_path.as_posix()}"
    monkeypatch.setattr(settings, "DATABASE_URL", db_url)

    test_engine = create_db_engine(db_url)
    testing_session_local = sessionmaker(
        autocommit=False,
        autoflush=False,
        bind=test_engine,
    )
    monkeypatch.setattr(database, "engine", test_engine)
    monkeypatch.setattr(database, "SessionLocal", testing_session_local)

    Base.metadata.create_all(bind=test_engine)
    try:
        yield test_engine
    finally:
        Base.metadata.drop_all(bind=test_engine)
        test_engine.dispose()


@pytest.fixture()
def db_session(db_engine: Engine) -> Generator[Session, None, None]:
    """Provide a SQLAlchemy Session bound to the isolated test database."""
    testing_session_local = sessionmaker(
        autocommit=False,
        autoflush=False,
        bind=db_engine,
    )
    session = testing_session_local()
    try:
        yield session
    finally:
        session.close()


@pytest.fixture()
def client(
    db_engine: Engine,
    isolated_storage: Path,
) -> Generator[object, None, None]:
    """Provide a FastAPI TestClient with get_db overridden to the isolated test DB."""
    try:
        from backend.main import app
    except ModuleNotFoundError as exc:
        if exc.name == "backend.main":
            pytest.skip("backend.main is not implemented yet")
        raise

    from fastapi.testclient import TestClient

    from backend.database import get_db

    testing_session_local = sessionmaker(
        autocommit=False,
        autoflush=False,
        bind=db_engine,
    )

    def _override_get_db() -> Generator[Session, None, None]:
        db = testing_session_local()
        try:
            yield db
        finally:
            db.close()

    previous_override = app.dependency_overrides.get(get_db)
    app.dependency_overrides[get_db] = _override_get_db
    try:
        with TestClient(app) as test_client:
            yield test_client
    finally:
        if previous_override is None:
            app.dependency_overrides.pop(get_db, None)
        else:
            app.dependency_overrides[get_db] = previous_override
