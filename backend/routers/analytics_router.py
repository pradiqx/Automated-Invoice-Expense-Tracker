"""Spending analytics, trends, category/merchant breakdowns, and GST tax summary routes."""

from __future__ import annotations

from datetime import date
from typing import Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.orm import Session

from backend.database import get_db
from backend.models import Category, Expense, User
from backend.schemas import (
    AnalyticsSummaryOut,
    CategoryAnalyticsOut,
    MerchantAnalyticsOut,
    TaxSummaryOut,
    TimeseriesPointOut,
)
from backend.services.auth import get_current_user

router = APIRouter(prefix="/api/analytics", tags=["analytics"])

_MONTH_ABBR = (
    "",
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
)
_UNCATEGORIZED_NAME = "Uncategorized"
_UNCATEGORIZED_COLOR = "#64748b"


def _resolve_active_currency(currency: str | None, current_user: User) -> str:
    """Resolve explicit query currency or fall back to user's default currency, uppercased."""
    if currency is not None and currency.strip():
        return currency.strip().upper()
    fallback = (current_user.default_currency or "INR").strip().upper()
    return fallback or "INR"


def _build_expense_filters(
    user_id: int,
    active_currency: str,
    start_date: date | None = None,
    end_date: date | None = None,
    category_id: int | None = None,
) -> list:
    """Build common SQLAlchemy filter clauses scoped strictly to user and active currency."""
    filters = [
        Expense.user_id == user_id,
        func.upper(Expense.currency) == active_currency,
    ]
    if start_date is not None:
        filters.append(Expense.invoice_date >= start_date)
    if end_date is not None:
        filters.append(Expense.invoice_date <= end_date)
    if category_id is not None:
        filters.append(Expense.category_id == category_id)
    return filters


def _aggregate_categories(db: Session, filters: list) -> list[CategoryAnalyticsOut]:
    """Aggregate matching expenses by category, sorted descending by total_amount."""
    stmt = (
        select(
            Expense.category_id,
            Category.name,
            Category.color,
            func.coalesce(func.sum(Expense.total_amount), 0.0),
            func.coalesce(func.sum(Expense.total_tax), 0.0),
            func.count(Expense.id),
        )
        .outerjoin(Category, Expense.category_id == Category.id)
        .where(*filters)
        .group_by(Expense.category_id, Category.name, Category.color)
    )
    rows = db.execute(stmt).all()
    if not rows:
        return []

    grand_total = sum(float(total_amt or 0.0) for _, _, _, total_amt, _, _ in rows)

    items: list[CategoryAnalyticsOut] = []
    for cat_id, cat_name, cat_color, total_amt, total_tax, count in rows:
        amount_val = round(float(total_amt or 0.0), 6)
        tax_val = round(float(total_tax or 0.0), 6)
        exp_count = int(count or 0)
        share_pct = round((amount_val / grand_total) * 100.0, 2) if grand_total > 0 else 0.0

        if cat_id is None:
            resolved_name = _UNCATEGORIZED_NAME
            resolved_color = _UNCATEGORIZED_COLOR
        else:
            resolved_name = cat_name or _UNCATEGORIZED_NAME
            resolved_color = cat_color or "#4f46e5"

        items.append(
            CategoryAnalyticsOut(
                category_id=cat_id,
                category_name=resolved_name,
                category_color=resolved_color,
                total_amount=amount_val,
                total_tax=tax_val,
                expense_count=exp_count,
                share_pct=share_pct,
            )
        )

    items.sort(
        key=lambda item: (-item.total_amount, -item.expense_count, item.category_name.lower())
    )
    return items


def _aggregate_merchants(db: Session, filters: list) -> list[MerchantAnalyticsOut]:
    """Aggregate matching expenses by merchant name, sorted descending by total_amount."""
    stmt = select(
        Expense.merchant_name,
        Expense.total_amount,
        Expense.total_tax,
        Expense.invoice_date,
    ).where(*filters)
    rows = db.execute(stmt).all()
    if not rows:
        return []

    buckets: dict[str, dict[str, object]] = {}
    for raw_name, total_amt, total_tax, inv_date in rows:
        cleaned = (raw_name or "").strip()
        display_name = cleaned or "Unknown Merchant"
        key = display_name.lower()

        bucket = buckets.get(key)
        if bucket is None:
            buckets[key] = {
                "merchant_name": display_name,
                "total_amount": float(total_amt or 0.0),
                "total_tax": float(total_tax or 0.0),
                "expense_count": 1,
                "last_invoice_date": inv_date,
            }
        else:
            bucket["total_amount"] = float(bucket["total_amount"]) + float(total_amt or 0.0)
            bucket["total_tax"] = float(bucket["total_tax"]) + float(total_tax or 0.0)
            bucket["expense_count"] = int(bucket["expense_count"]) + 1
            prev_date = bucket["last_invoice_date"]
            if inv_date is not None and (prev_date is None or inv_date >= prev_date):  # type: ignore[operator]
                bucket["last_invoice_date"] = inv_date
            current_name = str(bucket["merchant_name"])
            if cleaned and (
                current_name == "Unknown Merchant"
                or (current_name.islower() and not display_name.islower())
            ):
                bucket["merchant_name"] = display_name

    items: list[MerchantAnalyticsOut] = []
    for bucket in buckets.values():
        total_amt = round(float(bucket["total_amount"]), 6)
        total_tax = round(float(bucket["total_tax"]), 6)
        count = int(bucket["expense_count"])
        avg_amt = round(total_amt / count, 2) if count > 0 else 0.0
        items.append(
            MerchantAnalyticsOut(
                merchant_name=str(bucket["merchant_name"]),
                total_amount=total_amt,
                total_tax=total_tax,
                expense_count=count,
                average_amount=avg_amt,
                last_invoice_date=bucket["last_invoice_date"],  # type: ignore[arg-type]
            )
        )

    items.sort(
        key=lambda item: (
            -item.total_amount,
            -item.expense_count,
            -(item.last_invoice_date.toordinal() if item.last_invoice_date else 0),
            item.merchant_name.lower(),
        )
    )
    return items


def _timeseries_bucket(
    inv_date: date,
    granularity: Literal["daily", "weekly", "monthly"],
) -> tuple[tuple[int, ...], str, str]:
    """Compute chronological sort key, ISO period key, and human-readable label for a date."""
    if granularity == "daily":
        period = inv_date.isoformat()
        label = f"{inv_date.day} {_MONTH_ABBR[inv_date.month]}"
        sort_key = (inv_date.year, inv_date.month, inv_date.day)
        return sort_key, period, label

    if granularity == "weekly":
        iso_year, iso_week, _ = inv_date.isocalendar()
        week_monday = date.fromisocalendar(iso_year, iso_week, 1)
        period = f"{iso_year:04d}-W{iso_week:02d}"
        label = f"W{iso_week:02d} ({_MONTH_ABBR[week_monday.month]} {week_monday.day})"
        sort_key = (iso_year, iso_week)
        return sort_key, period, label

    period = f"{inv_date.year:04d}-{inv_date.month:02d}"
    label = f"{_MONTH_ABBR[inv_date.month]} {inv_date.year}"
    sort_key = (inv_date.year, inv_date.month)
    return sort_key, period, label


@router.get("/currencies", response_model=list[str])
def list_currencies(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[str]:
    """Return distinct expense currencies for the user, with default_currency always first."""
    default_curr = _resolve_active_currency(None, current_user)
    raw_currencies = db.scalars(
        select(func.upper(Expense.currency))
        .where(Expense.user_id == current_user.id)
        .distinct()
    ).all()

    other_currencies: set[str] = set()
    for raw_curr in raw_currencies:
        if raw_curr and str(raw_curr).strip():
            normalized = str(raw_curr).strip().upper()
            if normalized != default_curr:
                other_currencies.add(normalized)

    return [default_curr, *sorted(other_currencies)]


@router.get("/summary", response_model=AnalyticsSummaryOut)
def get_summary(
    start_date: date | None = None,
    end_date: date | None = None,
    currency: str | None = None,
    category_id: int | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> AnalyticsSummaryOut:
    """Return KPI summary totals, averages, top category/merchant, and active currency."""
    active_currency = _resolve_active_currency(currency, current_user)
    filters = _build_expense_filters(
        current_user.id,
        active_currency,
        start_date=start_date,
        end_date=end_date,
        category_id=category_id,
    )

    agg_stmt = select(
        func.coalesce(func.sum(Expense.total_amount), 0.0),
        func.coalesce(func.sum(Expense.total_tax), 0.0),
        func.count(Expense.id),
        func.max(Expense.total_amount),
        func.min(Expense.invoice_date),
        func.max(Expense.invoice_date),
    ).where(*filters)
    total_spend_raw, total_tax_raw, count_raw, highest_raw, min_date, max_date = db.execute(
        agg_stmt
    ).one()

    expense_count = int(count_raw or 0)
    total_spend = round(float(total_spend_raw or 0.0), 6)
    total_tax = round(float(total_tax_raw or 0.0), 6)
    average_expense = round(total_spend / expense_count, 2) if expense_count > 0 else 0.0
    highest_expense = (
        round(float(highest_raw), 6) if expense_count > 0 and highest_raw is not None else 0.0
    )

    top_category: str | None = None
    top_merchant: str | None = None
    if expense_count > 0:
        categories = _aggregate_categories(db, filters)
        if categories:
            top_category = categories[0].category_name
        merchants = _aggregate_merchants(db, filters)
        if merchants:
            top_merchant = merchants[0].merchant_name

    return AnalyticsSummaryOut(
        total_spend=total_spend,
        total_tax=total_tax,
        expense_count=expense_count,
        average_expense=average_expense,
        highest_expense=highest_expense,
        top_category=top_category,
        top_merchant=top_merchant,
        currency=active_currency,
        period_start=start_date if start_date is not None else min_date,
        period_end=end_date if end_date is not None else max_date,
    )


@router.get("/timeseries", response_model=list[TimeseriesPointOut])
def get_timeseries(
    granularity: Literal["daily", "weekly", "monthly"] = "monthly",
    start_date: date | None = None,
    end_date: date | None = None,
    currency: str | None = None,
    category_id: int | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[TimeseriesPointOut]:
    """Return chronologically sorted spend/tax timeseries buckets (daily, weekly, or monthly)."""
    active_currency = _resolve_active_currency(currency, current_user)
    filters = _build_expense_filters(
        current_user.id,
        active_currency,
        start_date=start_date,
        end_date=end_date,
        category_id=category_id,
    )

    rows = db.execute(
        select(Expense.invoice_date, Expense.total_amount, Expense.total_tax).where(*filters)
    ).all()
    if not rows:
        return []

    buckets: dict[tuple[int, ...], dict[str, object]] = {}
    for inv_date, total_amt, total_tax in rows:
        sort_key, period, label = _timeseries_bucket(inv_date, granularity)
        bucket = buckets.get(sort_key)
        if bucket is None:
            buckets[sort_key] = {
                "period": period,
                "label": label,
                "total_amount": float(total_amt or 0.0),
                "total_tax": float(total_tax or 0.0),
                "expense_count": 1,
            }
        else:
            bucket["total_amount"] = float(bucket["total_amount"]) + float(total_amt or 0.0)
            bucket["total_tax"] = float(bucket["total_tax"]) + float(total_tax or 0.0)
            bucket["expense_count"] = int(bucket["expense_count"]) + 1

    return [
        TimeseriesPointOut(
            period=str(buckets[sort_key]["period"]),
            label=str(buckets[sort_key]["label"]),
            total_amount=round(float(buckets[sort_key]["total_amount"]), 6),
            total_tax=round(float(buckets[sort_key]["total_tax"]), 6),
            expense_count=int(buckets[sort_key]["expense_count"]),
        )
        for sort_key in sorted(buckets)
    ]


@router.get("/categories", response_model=list[CategoryAnalyticsOut])
def get_category_breakdown(
    start_date: date | None = None,
    end_date: date | None = None,
    currency: str | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[CategoryAnalyticsOut]:
    """Return spend, tax, count, and share percentage grouped by category."""
    active_currency = _resolve_active_currency(currency, current_user)
    filters = _build_expense_filters(
        current_user.id,
        active_currency,
        start_date=start_date,
        end_date=end_date,
    )
    return _aggregate_categories(db, filters)


@router.get("/tax", response_model=TaxSummaryOut)
def get_tax_summary(
    start_date: date | None = None,
    end_date: date | None = None,
    currency: str | None = None,
    category_id: int | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> TaxSummaryOut:
    """Return GST component totals, effective tax rate, and GST invoice counts."""
    active_currency = _resolve_active_currency(currency, current_user)
    filters = _build_expense_filters(
        current_user.id,
        active_currency,
        start_date=start_date,
        end_date=end_date,
        category_id=category_id,
    )

    is_gst_expr = or_(
        and_(Expense.gstin.is_not(None), func.trim(Expense.gstin) != ""),
        Expense.cgst_amount > 0,
        Expense.sgst_amount > 0,
        Expense.igst_amount > 0,
    )

    stmt = select(
        func.coalesce(func.sum(Expense.subtotal), 0.0),
        func.coalesce(func.sum(Expense.cgst_amount), 0.0),
        func.coalesce(func.sum(Expense.sgst_amount), 0.0),
        func.coalesce(func.sum(Expense.igst_amount), 0.0),
        func.coalesce(func.sum(Expense.other_tax_amount), 0.0),
        func.coalesce(func.sum(Expense.total_tax), 0.0),
        func.coalesce(func.sum(Expense.total_amount), 0.0),
        func.coalesce(func.sum(case((is_gst_expr, 1), else_=0)), 0),
        func.count(Expense.id),
    ).where(*filters)

    (
        subtotal_raw,
        cgst_raw,
        sgst_raw,
        igst_raw,
        other_tax_raw,
        total_tax_raw,
        total_amount_raw,
        gst_count_raw,
        total_count_raw,
    ) = db.execute(stmt).one()

    subtotal = round(float(subtotal_raw or 0.0), 6)
    total_tax = round(float(total_tax_raw or 0.0), 6)
    effective_rate = round((total_tax / subtotal) * 100.0, 2) if subtotal > 0 else 0.0

    return TaxSummaryOut(
        subtotal=subtotal,
        cgst_amount=round(float(cgst_raw or 0.0), 6),
        sgst_amount=round(float(sgst_raw or 0.0), 6),
        igst_amount=round(float(igst_raw or 0.0), 6),
        other_tax_amount=round(float(other_tax_raw or 0.0), 6),
        total_tax=total_tax,
        total_amount=round(float(total_amount_raw or 0.0), 6),
        effective_tax_rate_pct=effective_rate,
        gst_invoice_count=int(gst_count_raw or 0),
        total_invoice_count=int(total_count_raw or 0),
    )


@router.get("/merchants", response_model=list[MerchantAnalyticsOut])
def get_top_merchants(
    limit: int = Query(8, ge=1, le=25),
    start_date: date | None = None,
    end_date: date | None = None,
    currency: str | None = None,
    category_id: int | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[MerchantAnalyticsOut]:
    """Return top merchants ordered by total spend."""
    active_currency = _resolve_active_currency(currency, current_user)
    filters = _build_expense_filters(
        current_user.id,
        active_currency,
        start_date=start_date,
        end_date=end_date,
        category_id=category_id,
    )
    return _aggregate_merchants(db, filters)[:limit]
