"""Budgets CRUD and threshold alerts endpoints."""

from __future__ import annotations

from datetime import date, datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from backend.database import get_db
from backend.models import Alert, Budget, Category, User
from backend.schemas import AlertOut, BudgetOut, BudgetUpsertRequest
from backend.services.auth import get_current_user
from backend.services.budget_alerts import (
    evaluate_budgets_for_month,
    list_budgets_with_progress,
)

router = APIRouter(prefix="/api", tags=["budgets", "alerts"])


def _validate_category_ownership(db: Session, category_id: int | None, user_id: int) -> None:
    """Verify that a non-null category_id exists and belongs to user_id."""
    if category_id is None:
        return
    category = db.scalar(
        select(Category).where(Category.id == category_id, Category.user_id == user_id)
    )
    if category is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Category not found",
        )


@router.get("/budgets", response_model=list[BudgetOut])
def list_budgets(
    month_key: str | None = Query(default=None, pattern=r"^\d{4}-(0[1-9]|1[0-2])$"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[BudgetOut]:
    """List overall and category budgets for a month with live spend progress."""
    resolved_month = month_key or date.today().strftime("%Y-%m")
    return list_budgets_with_progress(db, current_user.id, resolved_month)


@router.put("/budgets", response_model=BudgetOut)
def upsert_budget(
    payload: BudgetUpsertRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> BudgetOut:
    """Create or update an overall or category monthly budget and evaluate alerts."""
    _validate_category_ownership(db, payload.category_id, current_user.id)

    if payload.category_id is None:
        existing = db.scalar(
            select(Budget).where(
                Budget.user_id == current_user.id,
                Budget.category_id.is_(None),
                Budget.month_key == payload.month_key,
            )
        )
    else:
        existing = db.scalar(
            select(Budget).where(
                Budget.user_id == current_user.id,
                Budget.category_id == payload.category_id,
                Budget.month_key == payload.month_key,
            )
        )

    if existing is None:
        budget = Budget(
            user_id=current_user.id,
            category_id=payload.category_id,
            month_key=payload.month_key,
            amount_limit=float(payload.amount_limit),
            warning_pct=int(payload.warning_pct),
        )
        db.add(budget)
    else:
        budget = existing
        budget.amount_limit = float(payload.amount_limit)
        budget.warning_pct = int(payload.warning_pct)
        budget.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)

    db.commit()
    db.refresh(budget)

    evaluate_budgets_for_month(db, current_user.id, payload.month_key)

    budgets = list_budgets_with_progress(db, current_user.id, payload.month_key)
    for item in budgets:
        if item.id == budget.id:
            return item

    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="Budget not found after upsert",
    )


@router.delete("/budgets/{budget_id}")
def delete_budget(
    budget_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, bool | int]:
    """Delete an owned budget and its cascaded alerts."""
    budget = db.scalar(
        select(Budget).where(Budget.id == budget_id, Budget.user_id == current_user.id)
    )
    if budget is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Budget not found",
        )

    db.delete(budget)
    db.commit()
    return {"deleted": True, "id": budget_id}


@router.get("/alerts", response_model=list[AlertOut])
def list_alerts(
    unread_only: bool = False,
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[AlertOut]:
    """List budget alerts for the current user, newest first."""
    stmt = select(Alert).where(Alert.user_id == current_user.id)
    if unread_only:
        stmt = stmt.where(Alert.is_read.is_(False))
    stmt = stmt.order_by(Alert.created_at.desc(), Alert.id.desc()).limit(limit)
    alerts = list(db.scalars(stmt).all())
    return [AlertOut.model_validate(alert) for alert in alerts]


@router.get("/alerts/unread-count")
def get_unread_alert_count(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, int]:
    """Return the count of unread alerts for the current user."""
    count = db.scalar(
        select(func.count(Alert.id)).where(
            Alert.user_id == current_user.id,
            Alert.is_read.is_(False),
        )
    )
    return {"unread_count": int(count or 0)}


@router.post("/alerts/read-all")
def mark_all_alerts_read(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, int]:
    """Mark all unread alerts for the current user as read."""
    result = db.execute(
        update(Alert)
        .where(Alert.user_id == current_user.id, Alert.is_read.is_(False))
        .values(is_read=True)
    )
    db.commit()
    return {"updated": int(result.rowcount or 0)}


@router.post("/alerts/{alert_id}/read", response_model=AlertOut)
def mark_alert_read(
    alert_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> AlertOut:
    """Mark a single owned alert as read."""
    alert = db.scalar(
        select(Alert).where(Alert.id == alert_id, Alert.user_id == current_user.id)
    )
    if alert is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Alert not found",
        )

    if not alert.is_read:
        alert.is_read = True
        db.commit()
        db.refresh(alert)

    return AlertOut.model_validate(alert)
