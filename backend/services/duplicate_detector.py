"""3-tier invoice duplicate detection service using file hashes, invoice numbers, and fuzzy matching."""

from __future__ import annotations

import re
from datetime import date, datetime

from rapidfuzz import fuzz
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.models import Expense
from backend.schemas import DuplicateMatchOut

_INV_STRIP_RE = re.compile(r"[\s\-]+")
_NON_WORD_RE = re.compile(r"[^\w\s]|_")

_TIER1_REASON = "Exact file match (SHA-256)"
_TIER2_REASON = "Matching invoice number"
_TIER3_REASON = "Similar vendor, date & total amount"


def _normalize_invoice_number(value: str | None) -> str:
    """Normalize an invoice number by stripping spaces/hyphens and lowercasing."""
    if not value:
        return ""
    return _INV_STRIP_RE.sub("", value).lower()


def _normalize_merchant(value: str | None) -> str:
    """Normalize a merchant name for fuzzy comparison."""
    if not value:
        return ""
    cleaned = _NON_WORD_RE.sub(" ", value.lower())
    return " ".join(cleaned.split())


def _is_blank_or_unknown_merchant(norm_merchant: str) -> bool:
    """Return True when a normalized merchant name is empty or placeholder 'unknown merchant'."""
    return not norm_merchant or norm_merchant == "unknown merchant"


def _coerce_date(value: date | datetime) -> date:
    """Convert a datetime to a date if needed."""
    return value.date() if isinstance(value, datetime) else value


def _to_match_out(expense: Expense, reason: str, similarity: float) -> DuplicateMatchOut:
    """Build a DuplicateMatchOut schema from an Expense row and match metadata."""
    return DuplicateMatchOut(
        expense_id=expense.id,
        reason=reason,
        similarity=similarity,
        merchant_name=expense.merchant_name,
        invoice_number=expense.invoice_number,
        invoice_date=_coerce_date(expense.invoice_date),
        total_amount=float(expense.total_amount),
        currency=expense.currency,
    )


def check_duplicates(
    db: Session,
    user_id: int,
    *,
    merchant_name: str,
    invoice_number: str | None,
    invoice_date: date,
    total_amount: float,
    file_hash: str | None = None,
    exclude_expense_id: int | None = None,
) -> list[DuplicateMatchOut]:
    """Detect potential duplicate expenses for a user across three confidence tiers.

    Tier 1: Exact SHA-256 file_hash match.
    Tier 2: Normalized invoice_number match with matching or blank/Unknown merchant.
    Tier 3: Fuzzy merchant (>= 85) + total_amount within 1.0 + invoice_date within 1 day.
    """
    stmt = select(Expense).where(Expense.user_id == user_id)
    if exclude_expense_id is not None:
        stmt = stmt.where(Expense.id != exclude_expense_id)
    expenses = list(db.scalars(stmt).all())

    norm_hash = file_hash.strip().lower() if file_hash and file_hash.strip() else ""
    norm_inv = _normalize_invoice_number(invoice_number)
    norm_merchant = _normalize_merchant(merchant_name)
    merchant_is_blank = _is_blank_or_unknown_merchant(norm_merchant)
    target_date = _coerce_date(invoice_date)
    target_amount = float(total_amount)

    # Map expense_id -> (severity_rank, similarity, DuplicateMatchOut)
    best_matches: dict[int, tuple[int, float, DuplicateMatchOut]] = {}

    def _record(exp: Expense, rank: int, similarity: float, reason: str) -> None:
        existing = best_matches.get(exp.id)
        if existing is None or (rank, similarity) > (existing[0], existing[1]):
            best_matches[exp.id] = (rank, similarity, _to_match_out(exp, reason, similarity))

    for exp in expenses:
        # Tier 1: Exact SHA-256 file hash match
        exp_hash = exp.file_hash.strip().lower() if exp.file_hash and exp.file_hash.strip() else ""
        if norm_hash and exp_hash and norm_hash == exp_hash:
            _record(exp, 3, 1.0, _TIER1_REASON)
            continue

        exp_norm_merchant = _normalize_merchant(exp.merchant_name)
        exp_merchant_blank = _is_blank_or_unknown_merchant(exp_norm_merchant)

        # Tier 2: Matching normalized invoice number with matching or blank/unknown merchant
        exp_norm_inv = _normalize_invoice_number(exp.invoice_number)
        if norm_inv and exp_norm_inv and norm_inv == exp_norm_inv:
            if merchant_is_blank or exp_merchant_blank:
                _record(exp, 2, 0.9, _TIER2_REASON)
                continue
            merchant_score = float(fuzz.token_sort_ratio(norm_merchant, exp_norm_merchant))
            if merchant_score >= 75.0:
                sim = round(0.90 + ((merchant_score - 75.0) / 25.0) * 0.08, 4)
                _record(exp, 2, sim, _TIER2_REASON)
                continue

        # Tier 3: Similar vendor + total amount within 1.0 + date within 1 day
        if not merchant_is_blank and not exp_merchant_blank:
            exp_date = _coerce_date(exp.invoice_date)
            if (
                abs(float(exp.total_amount) - target_amount) <= 1.0
                and abs((exp_date - target_date).days) <= 1
            ):
                merchant_score = float(fuzz.token_sort_ratio(norm_merchant, exp_norm_merchant))
                if merchant_score >= 85.0:
                    sim = round(0.85 + ((merchant_score - 85.0) / 15.0) * 0.10, 4)
                    _record(exp, 1, sim, _TIER3_REASON)

    ordered = sorted(
        best_matches.values(),
        key=lambda entry: (-entry[0], -entry[1], -entry[2].expense_id),
    )
    return [entry[2] for entry in ordered]
