"""Excel and PDF report download endpoints for filtered user expenses."""

from __future__ import annotations

from datetime import date

from fastapi import APIRouter, Depends, Response
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session, joinedload, selectinload

from backend.database import get_db
from backend.models import Category, Expense, User
from backend.services.auth import get_current_user
from backend.services.exporter import build_excel_report, build_pdf_report

router = APIRouter(prefix="/api/exports", tags=["exports"])


def _query_filtered_expenses(
    db: Session,
    current_user: User,
    *,
    q: str | None = None,
    category_id: int | None = None,
    start_date: date | None = None,
    end_date: date | None = None,
    currency: str | None = None,
    has_tax: bool | None = None,
) -> tuple[list[Expense], str]:
    """Query expenses matching /api/expenses filters and build a filter summary string."""
    filters = [Expense.user_id == current_user.id]
    desc_parts: list[str] = []

    if q is not None and q.strip():
        cleaned_q = q.strip()
        pattern = f"%{cleaned_q}%"
        filters.append(
            or_(
                Expense.merchant_name.ilike(pattern),
                Expense.invoice_number.ilike(pattern),
                Expense.notes.ilike(pattern),
                Expense.gstin.ilike(pattern),
            )
        )
        desc_parts.append(f'Search: "{cleaned_q}"')

    if category_id is not None:
        filters.append(Expense.category_id == category_id)
        category = db.scalar(
            select(Category).where(
                Category.id == category_id,
                Category.user_id == current_user.id,
            )
        )
        cat_label = category.name if category is not None else f"ID {category_id}"
        desc_parts.append(f"Category: {cat_label}")

    if start_date is not None:
        filters.append(Expense.invoice_date >= start_date)
    if end_date is not None:
        filters.append(Expense.invoice_date <= end_date)
    if start_date is not None and end_date is not None:
        desc_parts.append(f"Dates: {start_date.isoformat()} to {end_date.isoformat()}")
    elif start_date is not None:
        desc_parts.append(f"From: {start_date.isoformat()}")
    elif end_date is not None:
        desc_parts.append(f"To: {end_date.isoformat()}")

    if currency is not None and currency.strip():
        norm_curr = currency.strip().upper()
        filters.append(func.upper(Expense.currency) == norm_curr)
        desc_parts.append(f"Currency: {norm_curr}")

    if has_tax is True:
        filters.append(Expense.total_tax > 0)
        desc_parts.append("Taxable Only (Tax > 0)")
    elif has_tax is False:
        filters.append(Expense.total_tax <= 0)
        desc_parts.append("No Tax (Tax <= 0)")

    stmt = (
        select(Expense)
        .options(joinedload(Expense.category), selectinload(Expense.line_items))
        .where(*filters)
        .order_by(Expense.invoice_date.desc(), Expense.id.desc())
    )
    expenses = list(db.scalars(stmt).unique().all())
    filters_desc = " | ".join(desc_parts) if desc_parts else "All Expenses"
    return expenses, filters_desc


@router.get("/excel")
def export_excel(
    q: str | None = None,
    category_id: int | None = None,
    start_date: date | None = None,
    end_date: date | None = None,
    currency: str | None = None,
    has_tax: bool | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> Response:
    """Download filtered expenses as a multi-sheet styled Excel (.xlsx) workbook."""
    expenses, filters_desc = _query_filtered_expenses(
        db,
        current_user,
        q=q,
        category_id=category_id,
        start_date=start_date,
        end_date=end_date,
        currency=currency,
        has_tax=has_tax,
    )
    xlsx_bytes = build_excel_report(expenses, current_user, filters_desc=filters_desc)
    filename = f"expense_report_{date.today().isoformat()}.xlsx"
    return Response(
        content=xlsx_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/pdf")
def export_pdf(
    q: str | None = None,
    category_id: int | None = None,
    start_date: date | None = None,
    end_date: date | None = None,
    currency: str | None = None,
    has_tax: bool | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> Response:
    """Download filtered expenses as a styled A4 Landscape PDF report."""
    expenses, filters_desc = _query_filtered_expenses(
        db,
        current_user,
        q=q,
        category_id=category_id,
        start_date=start_date,
        end_date=end_date,
        currency=currency,
        has_tax=has_tax,
    )
    pdf_bytes = build_pdf_report(expenses, current_user, filters_desc=filters_desc)
    filename = f"expense_report_{date.today().isoformat()}.pdf"
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
