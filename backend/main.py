"""FastAPI application entrypoint, lifespan startup, routers, and static frontend."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from backend import database
from backend import models  # noqa: F401 - register all ORM models on Base.metadata
from backend.config import ensure_directories, settings
from backend.database import Base
from backend.routers import (
    analytics_router,
    auth_router,
    budgets_router,
    categories_router,
    expenses_router,
    exports_router,
    ocr_router,
    utils_router,
)
from backend.services.demo_seeder import seed_demo_user


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Initialize storage directories, database schema, and idempotent demo account."""
    ensure_directories(settings)
    Path(settings.FRONTEND_DIR).mkdir(parents=True, exist_ok=True)
    Base.metadata.create_all(bind=database.engine)
    with database.SessionLocal() as db:
        seed_demo_user(db)
    yield


app = FastAPI(
    title="Automated Invoice Expense Tracker",
    version="1.0.0",
    lifespan=lifespan,
)

app.include_router(auth_router.router)
app.include_router(categories_router.router)
app.include_router(expenses_router.router)
app.include_router(ocr_router.router)
app.include_router(budgets_router.router)
app.include_router(analytics_router.router)
app.include_router(exports_router.router)
app.include_router(utils_router.router)

Path(settings.FRONTEND_DIR).mkdir(parents=True, exist_ok=True)
app.mount("/static", StaticFiles(directory=str(settings.FRONTEND_DIR)), name="static")


@app.get("/")
def serve_index() -> FileResponse:
    """Serve the single-page frontend shell."""
    return FileResponse(Path(settings.FRONTEND_DIR) / "index.html")
