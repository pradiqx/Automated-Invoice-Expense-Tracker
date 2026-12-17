"""CRUD, search/filter, and attachment download endpoints for expenses."""

from __future__ import annotations

from datetime import date, datetime, timezone
import json
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import FileResponse
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session, joinedload, selectinload

from backend.config import settings
from backend.database import get_db
from backend.models import Category, Expense, ExpenseLineItem, User
from backend.schemas import (
    ExpenseBase,
    ExpenseConfirmRequest,
    ExpenseCreateRequest,
    ExpenseOut,
    ExpenseUpdateRequest,
    LineItemSchema,
    PaginatedExpensesOut,
)
from backend.services.auth import get_current_user
from backend.services.budget_alerts import evaluate_budgets_for_month
from backend.services.categorizer import record_category_feedback
from backend.services.storage import (
    _sanitize_draft_id,
    delete_stored_file,
    move_staging_to_upload,
    resolve_storage_path,
)

router = APIRouter(prefix="/api/expenses", tags=["expenses"])

_IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}

_SORT_COLUMNS = {
    "invoice_date": Expense.invoice_date,
    "total_amount": Expense.total_amount,
    "total_tax": Expense.total_tax,
    "subtotal": Expense.subtotal,
    "merchant_name": func.lower(Expense.merchant_name),
    "currency": Expense.currency,
    "created_at": Expense.created_at,
    "updated_at": Expense.updated_at,
    "id": Expense.id,
}


def expense_to_out(expense: Expense) -> ExpenseOut:
    """Convert an Expense ORM instance into an ExpenseOut response schema."""
    base = ExpenseOut.model_validate(expense)
    has_file = bool(expense.file_path)
    return base.model_copy(
        update={
            "category_name": expense.category.name if expense.category is not None else None,
            "category_color": expense.category.color if expense.category is not None else None,
            "has_file": has_file,
            "file_url": f"/api/expenses/{expense.id}/file" if has_file else None,
            "preview_url": f"/api/expenses/{expense.id}/preview" if expense.preview_path else None,
        }
    )


def _get_owned_expense(db: Session, expense_id: int, user_id: int) -> Expense:
    """Fetch an expense with category and line items loaded, or raise 404."""
    stmt = (
        select(Expense)
        .options(joinedload(Expense.category), selectinload(Expense.line_items))
        .where(Expense.id == expense_id, Expense.user_id == user_id)
    )
    expense = db.scalar(stmt)
    if expense is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Expense not found")
    return expense


def _validate_category_ownership(db: Session, category_id: int | None, user_id: int) -> None:
    """Verify that category_id, when provided, exists and belongs to user_id."""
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


def _resolve_total_tax(payload: ExpenseBase) -> float:
    """Auto-sum tax breakdown components when total_tax is omitted/zero."""
    tax_sum = round(
        float(payload.cgst_amount)
        + float(payload.sgst_amount)
        + float(payload.igst_amount)
        + float(payload.other_tax_amount),
        6,
    )
    if payload.total_tax == 0 and tax_sum > 0:
        return tax_sum
    return float(payload.total_tax)


def _apply_expense_fields(expense: Expense, payload: ExpenseBase, fallback_currency: str) -> None:
    """Populate mutable scalar attributes on an Expense from a request payload."""
    currency = (payload.currency or fallback_currency or "INR").strip().upper() or "INR"
    expense.merchant_name = payload.merchant_name.strip() or payload.merchant_name
    expense.invoice_number = (
        payload.invoice_number.strip()
        if payload.invoice_number and payload.invoice_number.strip()
        else None
    )
    expense.invoice_date = payload.invoice_date
    expense.currency = currency
    expense.category_id = payload.category_id
    expense.subtotal = float(payload.subtotal)
    expense.cgst_amount = float(payload.cgst_amount)
    expense.sgst_amount = float(payload.sgst_amount)
    expense.igst_amount = float(payload.igst_amount)
    expense.other_tax_amount = float(payload.other_tax_amount)
    expense.total_tax = _resolve_total_tax(payload)
    expense.total_amount = float(payload.total_amount)
    expense.gstin = (
        payload.gstin.strip().upper() if payload.gstin and payload.gstin.strip() else None
    )
    expense.payment_method = (payload.payment_method or "UPI").strip() or "UPI"
    expense.notes = payload.notes


def _build_line_items(items: list[LineItemSchema]) -> list[ExpenseLineItem]:
    """Create ExpenseLineItem ORM instances preserving explicit order or list index."""
    has_explicit_order = any(item.sort_order != 0 for item in items)
    return [
        ExpenseLineItem(
            description=item.description,
            quantity=float(item.quantity),
            unit_price=float(item.unit_price),
            tax_rate=float(item.tax_rate),
            total_price=float(item.total_price),
            sort_order=item.sort_order if has_explicit_order else idx,
        )
        for idx, item in enumerate(items)
    ]


@router.get("", response_model=PaginatedExpensesOut)
@router.get("/", response_model=PaginatedExpensesOut, include_in_schema=False)
def list_expenses(
    q: str | None = None,
    category_id: int | None = None,
    start_date: date | None = None,
    end_date: date | None = None,
    currency: str | None = None,
    has_tax: bool | None = None,
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    sort_by: str = "invoice_date",
    sort_dir: str = "desc",
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> PaginatedExpensesOut:
    """List, search, filter, sort, and paginate the current user's expenses."""
    filters = [Expense.user_id == current_user.id]

    if q is not None and q.strip():
        pattern = f"%{q.strip()}%"
        filters.append(
            or_(
                Expense.merchant_name.ilike(pattern),
                Expense.invoice_number.ilike(pattern),
                Expense.notes.ilike(pattern),
                Expense.gstin.ilike(pattern),
            )
        )

    if category_id is not None:
        filters.append(Expense.category_id == category_id)

    if start_date is not None:
        filters.append(Expense.invoice_date >= start_date)

    if end_date is not None:
        filters.append(Expense.invoice_date <= end_date)

    if currency is not None and currency.strip():
        filters.append(func.upper(Expense.currency) == currency.strip().upper())

    if has_tax is True:
        filters.append(Expense.total_tax > 0)
    elif has_tax is False:
        filters.append(Expense.total_tax <= 0)

    agg_stmt = select(
        func.count(Expense.id),
        func.coalesce(func.sum(Expense.total_amount), 0.0),
        func.coalesce(func.sum(Expense.total_tax), 0.0),
    ).where(*filters)
    total_count, sum_amount, sum_tax = db.execute(agg_stmt).one()

    is_asc = (sort_dir or "desc").strip().lower() == "asc"
    order_col = _SORT_COLUMNS.get(sort_by, Expense.invoice_date)
    order_clauses = [order_col.asc() if is_asc else order_col.desc()]
    if order_col is not Expense.id:
        order_clauses.append(Expense.id.asc() if is_asc else Expense.id.desc())

    offset = (page - 1) * page_size
    items_stmt = (
        select(Expense)
        .options(joinedload(Expense.category), selectinload(Expense.line_items))
        .where(*filters)
        .order_by(*order_clauses)
        .offset(offset)
        .limit(page_size)
    )
    expenses = list(db.scalars(items_stmt).unique().all())

    return PaginatedExpensesOut(
        items=[expense_to_out(exp) for exp in expenses],
        total=int(total_count or 0),
        page=page,
        page_size=page_size,
        total_amount=round(float(sum_amount or 0.0), 6),
        total_tax=round(float(sum_tax or 0.0), 6),
    )


@router.post("", response_model=ExpenseOut, status_code=status.HTTP_201_CREATED)
@router.post("/", response_model=ExpenseOut, status_code=status.HTTP_201_CREATED, include_in_schema=False)
def create_expense(
    payload: ExpenseCreateRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> ExpenseOut:
    """Create a manual expense and its optional line items for the current user."""
    _validate_category_ownership(db, payload.category_id, current_user.id)

    expense = Expense(
        user_id=current_user.id,
        merchant_name="",
        invoice_date=payload.invoice_date,
        total_amount=0.0,
        ocr_source="manual",
    )
    _apply_expense_fields(expense, payload, current_user.default_currency)
    expense.line_items = _build_line_items(payload.line_items)

    db.add(expense)
    db.commit()
    expense_id = expense.id

    evaluate_budgets_for_month(db, current_user.id, payload.invoice_date.strftime("%Y-%m"))
    db.commit()

    created = _get_owned_expense(db, expense_id, current_user.id)
    return expense_to_out(created)


@router.post("/confirm", response_model=ExpenseOut, status_code=status.HTTP_201_CREATED)
def confirm_expense(
    payload: ExpenseConfirmRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> ExpenseOut:
    """Confirm an OCR staging draft, move its files to permanent uploads, and persist Expense."""
    safe_draft = _sanitize_draft_id(payload.draft_id)
    draft_dir = (Path(settings.STAGING_DIR) / str(current_user.id) / safe_draft).resolve()
    meta_path = draft_dir / "draft_meta.json"
    if not meta_path.is_file():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Staging draft not found",
        )

    _validate_category_ownership(db, payload.category_id, current_user.id)

    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        orig_path = Path(meta["orig_path"])
        original_filename = str(meta["original_filename"])
    except (OSError, json.JSONDecodeError, KeyError, TypeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid staging draft metadata",
        ) from exc

    if orig_path.resolve().parent != draft_dir:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied to staging draft",
        )

    rel_file_path, rel_preview_path, file_hash = move_staging_to_upload(
        current_user.id,
        orig_path,
        original_filename,
    )

    raw_ocr_text = meta.get("raw_ocr_text")
    ocr_source = str(meta.get("ocr_source") or "rapidocr")[:32]

    expense = Expense(
        user_id=current_user.id,
        merchant_name="",
        invoice_date=payload.invoice_date,
        total_amount=0.0,
        file_path=rel_file_path,
        preview_path=rel_preview_path,
        original_filename=original_filename[:255],
        file_hash=file_hash,
        raw_ocr_text=str(raw_ocr_text) if raw_ocr_text is not None else None,
        ocr_source=ocr_source,
        duplicate_override=payload.duplicate_override,
    )
    _apply_expense_fields(expense, payload, current_user.default_currency)
    expense.line_items = _build_line_items(payload.line_items)

    month_key = expense.invoice_date.strftime("%Y-%m")
    try:
        db.add(expense)
        db.flush()
        expense_id = expense.id
        record_category_feedback(
            db,
            current_user.id,
            expense.merchant_name,
            meta.get("raw_ocr_text") or "",
            payload.predicted_category_name,
            expense.category_id,
        )
        db.commit()
    except Exception:
        db.rollback()
        delete_stored_file(rel_file_path)
        if rel_preview_path != rel_file_path:
            delete_stored_file(rel_preview_path)
        raise

    evaluate_budgets_for_month(db, current_user.id, month_key)
    db.commit()

    created = _get_owned_expense(db, expense_id, current_user.id)
    return expense_to_out(created)


@router.get("/{expense_id}", response_model=ExpenseOut)
def get_expense(
    expense_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> ExpenseOut:
    """Return a single expense owned by the current user."""
    expense = _get_owned_expense(db, expense_id, current_user.id)
    return expense_to_out(expense)


@router.put("/{expense_id}", response_model=ExpenseOut)
def update_expense(
    expense_id: int,
    payload: ExpenseUpdateRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> ExpenseOut:
    """Update an owned expense and replace its line items."""
    expense = _get_owned_expense(db, expense_id, current_user.id)
    _validate_category_ownership(db, payload.category_id, current_user.id)

    old_month_key = expense.invoice_date.strftime("%Y-%m")

    _apply_expense_fields(expense, payload, current_user.default_currency)
    expense.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
    expense.line_items.clear()
    db.flush()
    expense.line_items.extend(_build_line_items(payload.line_items))

    db.commit()

    new_month_key = payload.invoice_date.strftime("%Y-%m")
    for month_key in dict.fromkeys((old_month_key, new_month_key)):
        evaluate_budgets_for_month(db, current_user.id, month_key)
    db.commit()

    db.expire_all()
    updated = _get_owned_expense(db, expense_id, current_user.id)
    return expense_to_out(updated)


@router.delete("/{expense_id}")
def delete_expense(
    expense_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, bool | int]:
    """Delete an owned expense and any stored invoice/preview files."""
    expense = _get_owned_expense(db, expense_id, current_user.id)
    file_path = expense.file_path
    preview_path = expense.preview_path
    month_key = expense.invoice_date.strftime("%Y-%m")

    db.delete(expense)
    db.commit()

    delete_stored_file(file_path)
    if preview_path and preview_path != file_path:
        delete_stored_file(preview_path)

    evaluate_budgets_for_month(db, current_user.id, month_key)
    db.commit()

    return {"deleted": True, "id": expense_id}


@router.get("/{expense_id}/file")
def download_expense_file(
    expense_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> FileResponse:
    """Serve the original uploaded invoice file as a download for the owner."""
    expense = _get_owned_expense(db, expense_id, current_user.id)
    if not expense.file_path:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No file attached to this expense",
        )

    resolved = resolve_storage_path(expense.file_path, current_user.id)
    if not resolved.is_file():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="File not found")

    download_name = expense.original_filename or resolved.name
    return FileResponse(path=resolved, filename=download_name)


@router.get("/{expense_id}/preview")
def get_expense_preview(
    expense_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> FileResponse:
    """Serve the PNG/image preview for an owned expense inline."""
    expense = _get_owned_expense(db, expense_id, current_user.id)

    target_rel_path: str | None = expense.preview_path
    if (
        not target_rel_path
        and expense.file_path
        and Path(expense.file_path).suffix.lower() in _IMAGE_EXTENSIONS
    ):
        target_rel_path = expense.file_path

    if not target_rel_path:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No preview available for this expense",
        )

    resolved = resolve_storage_path(target_rel_path, current_user.id)
    if not resolved.is_file():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Preview not found")

    return FileResponse(path=resolved)
