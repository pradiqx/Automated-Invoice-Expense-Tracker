"""OCR batch extraction, staging draft preview/cleanup, and duplicate recheck endpoints."""

from __future__ import annotations

import json
import uuid
from datetime import date
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile, status
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from backend.database import get_db
from backend.models import User
from backend.schemas import (
    DuplicateMatchOut,
    LineItemSchema,
    OcrDraftResponse,
    RecheckDuplicateRequest,
)
from backend.services.auth import get_current_user
from backend.services.categorizer import predict_category
from backend.services.duplicate_detector import check_duplicates
from backend.services.invoice_parser import parse_invoice
from backend.services.ocr_engine import extract_text_from_file
from backend.services.storage import (
    _sanitize_draft_id,
    delete_staging_draft,
    resolve_storage_path,
    save_staging_file,
)

router = APIRouter(prefix="/api/ocr", tags=["ocr"])


def _normalize_original_filename(filename: str | None, fallback: str) -> str:
    """Return a clean display filename stripped of any client directory prefix."""
    cleaned = (filename or "").replace("\\", "/").split("/")[-1].strip()
    return cleaned or fallback


def _cleanup_drafts(user_id: int, draft_ids: list[str]) -> None:
    """Remove all specified staging draft directories for the given user."""
    for draft_id in draft_ids:
        delete_staging_draft(user_id, draft_id)


def _normalize_draft_fields(parsed: dict[str, Any], default_currency: str) -> dict[str, Any]:
    """Normalize parsed invoice scalar fields for response assembly and downstream checks."""
    raw_inv_num = parsed.get("invoice_number")
    invoice_number = str(raw_inv_num).strip() if raw_inv_num is not None else None
    if invoice_number == "":
        invoice_number = None

    raw_gstin = parsed.get("gstin")
    gstin = str(raw_gstin).strip().upper() if raw_gstin is not None else None
    if gstin == "":
        gstin = None

    currency = str(parsed.get("currency") or default_currency or "INR").strip().upper() or "INR"
    merchant_name = str(parsed.get("merchant_name") or "").strip() or "Unknown Merchant"
    invoice_date = parsed.get("invoice_date") or date.today()
    total_amount = float(parsed.get("total_amount") or 0.0)
    return {
        "merchant_name": merchant_name,
        "invoice_number": invoice_number,
        "invoice_date": invoice_date,
        "currency": currency,
        "gstin": gstin,
        "total_amount": total_amount,
    }


def _build_draft_response(
    *,
    draft_id: str,
    original_filename: str,
    file_hash: str,
    raw_ocr_text: str,
    ocr_source: str,
    parsed: dict[str, Any],
    default_currency: str,
    normalized: dict[str, Any] | None = None,
    suggested_category_id: int | None = None,
    suggested_category_name: str | None = None,
    category_confidence: float = 0.0,
    category_source: str = "pending",
    duplicate_matches: list[DuplicateMatchOut] | None = None,
) -> OcrDraftResponse:
    """Assemble an OcrDraftResponse without persisting anything to expense tables."""
    fields = normalized or _normalize_draft_fields(parsed, default_currency)
    line_items = [LineItemSchema.model_validate(item) for item in (parsed.get("line_items") or [])]

    return OcrDraftResponse(
        draft_id=draft_id,
        original_filename=original_filename,
        preview_url=f"/api/ocr/drafts/{draft_id}/preview",
        ocr_source=ocr_source,
        raw_ocr_text=raw_ocr_text,
        merchant_name=fields["merchant_name"],
        invoice_number=fields["invoice_number"],
        invoice_date=fields["invoice_date"],
        currency=fields["currency"],
        subtotal=float(parsed.get("subtotal") or 0.0),
        cgst_amount=float(parsed.get("cgst_amount") or 0.0),
        sgst_amount=float(parsed.get("sgst_amount") or 0.0),
        igst_amount=float(parsed.get("igst_amount") or 0.0),
        other_tax_amount=float(parsed.get("other_tax_amount") or 0.0),
        total_tax=float(parsed.get("total_tax") or 0.0),
        total_amount=fields["total_amount"],
        gstin=fields["gstin"],
        suggested_category_id=suggested_category_id,
        suggested_category_name=suggested_category_name,
        category_confidence=category_confidence,
        category_source=category_source,
        line_items=line_items,
        confidences=parsed.get("confidences") or {},
        warnings=[str(w) for w in (parsed.get("warnings") or [])],
        duplicate_matches=duplicate_matches or [],
        file_hash=file_hash,
    )


@router.post("/extract-batch", response_model=list[OcrDraftResponse])
async def extract_batch(
    files: list[UploadFile] = File(...),
    use_ai: bool = Query(default=True),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[OcrDraftResponse]:
    """Stage uploaded invoices, run OCR + parsing, and return reviewable drafts (never persisted to DB)."""
    if not files:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="At least one file must be uploaded",
        )

    user_id = current_user.id
    default_currency = current_user.default_currency
    drafts: list[OcrDraftResponse] = []
    created_draft_ids: list[str] = []

    for upload in files:
        draft_id = uuid.uuid4().hex
        upload_name = (upload.filename or "").strip() or "upload.png"
        try:
            data = await upload.read()
            orig_path, _preview_path, file_hash = save_staging_file(
                user_id,
                draft_id,
                upload_name,
                data,
            )
            original_filename = _normalize_original_filename(upload.filename, orig_path.name)

            ocr_res = await run_in_threadpool(extract_text_from_file, orig_path, use_ai=use_ai)
            parsed = await run_in_threadpool(
                parse_invoice,
                ocr_res,
                default_currency=default_currency,
            )

            raw_ocr_text = str(getattr(ocr_res, "raw_text", "") or "")
            ocr_source = str(getattr(ocr_res, "ocr_source", "") or "rapidocr")
            normalized = _normalize_draft_fields(parsed, default_currency)

            suggested_category_id, suggested_category_name, category_confidence, category_source = (
                await run_in_threadpool(
                    predict_category,
                    db,
                    user_id,
                    normalized["merchant_name"],
                    raw_ocr_text,
                    parsed.get("line_items"),
                )
            )
            duplicate_matches = await run_in_threadpool(
                check_duplicates,
                db,
                user_id,
                merchant_name=normalized["merchant_name"],
                invoice_number=normalized["invoice_number"],
                invoice_date=normalized["invoice_date"],
                total_amount=normalized["total_amount"],
                file_hash=file_hash,
            )

            meta_payload = {
                "original_filename": original_filename,
                "orig_path": str(orig_path),
                "raw_ocr_text": raw_ocr_text,
                "ocr_source": ocr_source,
                "file_hash": file_hash,
            }
            meta_path = orig_path.parent / "draft_meta.json"
            meta_path.write_text(
                json.dumps(meta_payload, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )

            draft = _build_draft_response(
                draft_id=draft_id,
                original_filename=original_filename,
                file_hash=file_hash,
                raw_ocr_text=raw_ocr_text,
                ocr_source=ocr_source,
                parsed=parsed,
                default_currency=default_currency,
                normalized=normalized,
                suggested_category_id=suggested_category_id,
                suggested_category_name=suggested_category_name,
                category_confidence=category_confidence,
                category_source=category_source,
                duplicate_matches=duplicate_matches,
            )
            drafts.append(draft)
            created_draft_ids.append(draft_id)
        except HTTPException:
            _cleanup_drafts(user_id, [*created_draft_ids, draft_id])
            raise
        except Exception as exc:
            _cleanup_drafts(user_id, [*created_draft_ids, draft_id])
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Failed to process '{upload_name}': {exc}",
            ) from exc
        finally:
            await upload.close()

    return drafts


@router.get("/drafts/{draft_id}/preview")
def get_draft_preview(
    draft_id: str,
    current_user: User = Depends(get_current_user),
) -> FileResponse:
    """Serve the PNG preview image for an owned staging draft."""
    safe_draft = _sanitize_draft_id(draft_id)
    resolved = resolve_storage_path(
        f"staging/{current_user.id}/{safe_draft}/preview.png",
        current_user.id,
    )
    return FileResponse(path=resolved)


@router.delete("/drafts/{draft_id}")
def delete_draft(
    draft_id: str,
    current_user: User = Depends(get_current_user),
) -> dict[str, bool | str]:
    """Delete an unconfirmed staging draft owned by the current user."""
    safe_draft = _sanitize_draft_id(draft_id)
    delete_staging_draft(current_user.id, safe_draft)
    return {"deleted": True, "draft_id": safe_draft}


@router.post("/recheck-duplicate", response_model=list[DuplicateMatchOut])
def recheck_duplicate(
    payload: RecheckDuplicateRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[DuplicateMatchOut]:
    """Recheck potential duplicate expenses against the current user's saved expenses."""
    return check_duplicates(
        db,
        current_user.id,
        merchant_name=payload.merchant_name,
        invoice_number=payload.invoice_number,
        invoice_date=payload.invoice_date,
        total_amount=payload.total_amount,
        file_hash=payload.file_hash,
    )
