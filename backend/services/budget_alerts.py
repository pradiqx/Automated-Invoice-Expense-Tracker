"""Monthly budget progress calculation, threshold alert evaluation, and optional SMTP notifications."""

from __future__ import annotations

import calendar
from datetime import date
from email.message import EmailMessage
import logging
import re
import smtplib

from sqlalchemy import func, select
from sqlalchemy.orm import Session, joinedload

from backend.config import settings
from backend.models import Alert, Budget, Expense, User
from backend.schemas import BudgetOut

logger = logging.getLogger(__name__)

_MONTH_KEY_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
_OVERALL_BUDGET_LABEL = "Overall Monthly Budget"


def _month_date_range(month_key: str) -> tuple[date, date]:
    """Parse a YYYY-MM month key into inclusive (start_date, end_date) bounds."""
    if not _MONTH_KEY_RE.fullmatch(month_key):
        raise ValueError(f"Invalid month_key '{month_key}'; expected YYYY-MM")
    year_str, month_str = month_key.split("-", 1)
    year = int(year_str)
    month = int(month_str)
    last_day = calendar.monthrange(year, month)[1]
    return date(year, month, 1), date(year, month, last_day)


def compute_budget_status(spent: float, limit: float, warning_pct: int) -> tuple[float, str]:
    """Return (pct_used, status) where status is 'ok', 'warning', or 'exceeded'."""
    spent_val = float(spent or 0.0)
    limit_val = float(limit or 0.0)
    if limit_val <= 0.0:
        if spent_val > 0.0:
            return 100.0, "exceeded"
        return 0.0, "ok"

    pct_used = round((spent_val / limit_val) * 100.0, 1)
    if pct_used >= 100.0:
        return pct_used, "exceeded"
    if pct_used >= float(warning_pct):
        return pct_used, "warning"
    return pct_used, "ok"


def _get_user_and_monthly_spend(
    db: Session,
    user_id: int,
    month_key: str,
) -> tuple[User | None, str, float, dict[int, float]]:
    """Fetch user, default currency, total monthly spend, and spend grouped by category_id."""
    start_date, end_date = _month_date_range(month_key)
    user = db.scalar(select(User).where(User.id == user_id))
    currency = (
        user.default_currency.strip().upper()
        if user is not None and user.default_currency and user.default_currency.strip()
        else (settings.DEFAULT_CURRENCY or "INR").strip().upper()
    )

    rows = db.execute(
        select(Expense.category_id, func.coalesce(func.sum(Expense.total_amount), 0.0))
        .where(
            Expense.user_id == user_id,
            Expense.invoice_date >= start_date,
            Expense.invoice_date <= end_date,
            func.upper(Expense.currency) == currency,
        )
        .group_by(Expense.category_id)
    ).all()

    total_spent = 0.0
    spend_by_category: dict[int, float] = {}
    for category_id, amount_sum in rows:
        amount = float(amount_sum or 0.0)
        total_spent += amount
        if category_id is not None:
            spend_by_category[int(category_id)] = round(amount, 2)

    return user, currency, round(total_spent, 2), spend_by_category


def _load_month_budgets(db: Session, user_id: int, month_key: str) -> list[Budget]:
    """Load all Budget records for a user and month ordered with overall budget first."""
    budgets = list(
        db.scalars(
            select(Budget)
            .options(joinedload(Budget.category))
            .where(Budget.user_id == user_id, Budget.month_key == month_key)
        )
        .unique()
        .all()
    )
    budgets.sort(
        key=lambda b: (
            b.category_id is not None,
            b.category.name.lower() if b.category is not None else "",
            b.id,
        )
    )
    return budgets


def _budget_label(budget: Budget) -> str:
    """Return display label for an overall or category-specific budget."""
    if budget.category_id is None:
        return _OVERALL_BUDGET_LABEL
    if budget.category is not None:
        return budget.category.name
    return "Category"


def list_budgets_with_progress(db: Session, user_id: int, month_key: str) -> list[BudgetOut]:
    """Return all budgets for user_id and month_key enriched with spent, pct_used, and status."""
    _user, _currency, total_spent, spend_by_category = _get_user_and_monthly_spend(
        db, user_id, month_key
    )
    budgets = _load_month_budgets(db, user_id, month_key)

    result: list[BudgetOut] = []
    for budget in budgets:
        spent = (
            total_spent
            if budget.category_id is None
            else spend_by_category.get(budget.category_id, 0.0)
        )
        pct_used, status = compute_budget_status(spent, budget.amount_limit, budget.warning_pct)
        result.append(
            BudgetOut(
                id=budget.id,
                category_id=budget.category_id,
                category_name=_budget_label(budget),
                month_key=budget.month_key,
                amount_limit=round(float(budget.amount_limit), 2),
                warning_pct=int(budget.warning_pct),
                spent_amount=round(float(spent), 2),
                pct_used=pct_used,
                status=status,
            )
        )
    return result


def _send_budget_alert_email(to_email: str, subject: str, body: str) -> bool:
    """Send a best-effort non-blocking SMTP notification; never raises on failure."""
    host = (settings.SMTP_HOST or "").strip()
    sender = (settings.SMTP_FROM or "").strip()
    recipient = (to_email or "").strip()
    if not host or not sender or not recipient:
        return False

    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = sender
    msg["To"] = recipient
    msg.set_content(body)

    try:
        port = int(settings.SMTP_PORT or 587)
        if port == 465:
            with smtplib.SMTP_SSL(host, port, timeout=3) as server:
                if settings.SMTP_USER:
                    server.login(settings.SMTP_USER, settings.SMTP_PASSWORD)
                server.send_message(msg)
        else:
            with smtplib.SMTP(host, port, timeout=3) as server:
                server.ehlo()
                if port == 587:
                    try:
                        server.starttls()
                        server.ehlo()
                    except smtplib.SMTPNotSupportedError:
                        pass
                if settings.SMTP_USER:
                    server.login(settings.SMTP_USER, settings.SMTP_PASSWORD)
                server.send_message(msg)
        return True
    except Exception as exc:
        logger.warning("Failed to send budget alert email to %s: %s", recipient, exc)
        return False


def evaluate_budgets_for_month(db: Session, user_id: int, month_key: str) -> list[Alert]:
    """Evaluate every budget for a user's month, creating or updating warning/exceeded alerts."""
    user, currency, total_spent, spend_by_category = _get_user_and_monthly_spend(
        db, user_id, month_key
    )
    budgets = _load_month_budgets(db, user_id, month_key)
    if not budgets:
        return []

    newly_created: list[Alert] = []
    dirty = False

    for budget in budgets:
        spent = (
            total_spent
            if budget.category_id is None
            else spend_by_category.get(budget.category_id, 0.0)
        )
        pct_used, status = compute_budget_status(spent, budget.amount_limit, budget.warning_pct)
        if status == "ok":
            continue

        label = _budget_label(budget)
        limit_val = round(float(budget.amount_limit), 2)
        spent_val = round(float(spent), 2)

        if status == "exceeded":
            level = "exceeded"
            title = f"{label} budget exceeded ({pct_used:.1f}%)"
            message = (
                f"{label} spending for {month_key} reached {currency} {spent_val:,.2f}, "
                f"exceeding the limit of {currency} {limit_val:,.2f}."
            )
        else:
            level = "warning"
            title = f"{label} budget approaching limit ({pct_used:.1f}%)"
            message = (
                f"{label} spending for {month_key} reached {currency} {spent_val:,.2f} "
                f"({pct_used:.1f}% of {currency} {limit_val:,.2f})."
            )

        existing = db.scalar(
            select(Alert).where(
                Alert.user_id == user_id,
                Alert.budget_id == budget.id,
                Alert.month_key == month_key,
                Alert.level == level,
            )
        )

        if existing is not None:
            if (
                existing.spent_amount != spent_val
                or existing.limit_amount != limit_val
                or existing.title != title
                or existing.message != message
            ):
                existing.spent_amount = spent_val
                existing.limit_amount = limit_val
                existing.title = title
                existing.message = message
                dirty = True
            continue

        email_sent = False
        if level == "exceeded" and user is not None and user.email:
            email_sent = _send_budget_alert_email(
                user.email,
                f"[Expense Tracker] {title}",
                message,
            )

        alert = Alert(
            user_id=user_id,
            budget_id=budget.id,
            month_key=month_key,
            level=level,
            title=title,
            message=message,
            spent_amount=spent_val,
            limit_amount=limit_val,
            is_read=False,
            email_sent=email_sent,
        )
        db.add(alert)
        newly_created.append(alert)
        dirty = True

    if dirty:
        db.commit()
        for alert in newly_created:
            db.refresh(alert)

    return newly_created
