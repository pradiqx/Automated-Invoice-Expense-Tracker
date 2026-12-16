"""Secure file storage, validation, preview rendering, and path resolution."""

from __future__ import annotations

import hashlib
import re
import shutil
import uuid
from pathlib import Path

import pypdfium2 as pdfium
from fastapi import HTTPException, status
from PIL import Image, ImageOps, UnidentifiedImageError

from backend.config import settings

_PREVIEW_MAX_WIDTH = 1600
_PDF_RENDER_SCALE = 2.0


def compute_sha256(data: bytes) -> str:
    """Return the lowercase SHA-256 hex digest for raw file bytes."""
    return hashlib.sha256(data).hexdigest()


def _extract_basename(filename: str) -> str:
    """Strip any directory components from an uploaded filename."""
    return filename.replace("\\", "/").split("/")[-1].strip()


def validate_upload_filename(filename: str, size_bytes: int) -> str:
    """Validate upload extension and size against runtime settings, returning lowercase ext."""
    basename = _extract_basename(filename)
    if not basename:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Filename is required",
        )

    ext = Path(basename).suffix.lower()
    allowed = {item.lower() for item in settings.ALLOWED_EXTENSIONS}
    if not ext or ext not in allowed:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unsupported file type '{ext or 'none'}'. Allowed: {', '.join(sorted(allowed))}",
        )

    max_bytes = settings.MAX_UPLOAD_MB * 1024 * 1024
    if size_bytes < 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid file size",
        )
    if size_bytes > max_bytes:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail=f"File size exceeds {settings.MAX_UPLOAD_MB} MB limit",
        )

    return ext


def _sanitize_filename(filename: str, normalized_ext: str) -> str:
    """Build a filesystem-safe filename preserving the validated extension."""
    basename = _extract_basename(filename)
    stem = Path(basename).stem
    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._-")
    if not safe_stem:
        safe_stem = "upload"
    candidate = f"{safe_stem}{normalized_ext}"
    if candidate.lower() == "preview.png":
        candidate = f"original_{candidate}"
    return candidate


def _sanitize_draft_id(draft_id: str) -> str:
    """Validate that a staging draft_id is a safe single path segment."""
    cleaned = draft_id.strip()
    if (
        not cleaned
        or ".." in cleaned
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", cleaned)
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid draft identifier",
        )
    return cleaned


def _resize_to_max_width(image: Image.Image, max_width: int = _PREVIEW_MAX_WIDTH) -> Image.Image:
    """Downscale an image proportionally if its width exceeds max_width."""
    if image.width <= max_width:
        return image
    new_height = max(1, round(image.height * (max_width / image.width)))
    return image.resize((max_width, new_height), Image.Resampling.LANCZOS)


def _normalize_image_mode(image: Image.Image) -> Image.Image:
    """Convert exotic Pillow image modes to PNG-compatible RGB or RGBA."""
    if image.mode == "RGBA":
        return image
    if image.mode in ("LA", "PA"):
        return image.convert("RGBA")
    if image.mode == "P":
        return image.convert("RGBA" if "transparency" in image.info else "RGB")
    if image.mode != "RGB":
        return image.convert("RGB")
    return image


def _render_pdf_page_zero(source_path: Path, dest_preview_path: Path) -> None:
    """Render page 0 of a PDF to a PNG preview using pypdfium2 without holding file locks."""
    pdf_bytes = source_path.read_bytes()
    doc = None
    page = None
    bitmap = None
    try:
        doc = pdfium.PdfDocument(pdf_bytes)
        if len(doc) == 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="PDF file contains no pages",
            )
        page = doc[0]
        bitmap = page.render(scale=_PDF_RENDER_SCALE)
        pil_image = bitmap.to_pil()
        normalized = _normalize_image_mode(pil_image)
        resized = _resize_to_max_width(normalized)
        resized.save(dest_preview_path, format="PNG", optimize=True)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid or unreadable PDF file",
        ) from exc
    finally:
        if bitmap is not None:
            bitmap.close()
        if page is not None:
            page.close()
        if doc is not None:
            doc.close()


def _render_image_preview(source_path: Path, dest_preview_path: Path) -> None:
    """Normalize EXIF orientation, downscale if needed, and save an image as PNG."""
    try:
        with Image.open(source_path) as raw_img:
            transposed = ImageOps.exif_transpose(raw_img)
            normalized = _normalize_image_mode(transposed)
            resized = _resize_to_max_width(normalized)
            resized.save(dest_preview_path, format="PNG", optimize=True)
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid or unreadable image file",
        ) from exc


def generate_preview_png(source_path: Path, dest_preview_path: Path) -> Path:
    """Generate a normalized PNG preview for an uploaded image or first PDF page."""
    dest_preview_path.parent.mkdir(parents=True, exist_ok=True)
    if source_path.suffix.lower() == ".pdf":
        _render_pdf_page_zero(source_path, dest_preview_path)
    else:
        _render_image_preview(source_path, dest_preview_path)
    return dest_preview_path


def _relative_storage_posix(path: Path) -> str:
    """Return a POSIX path relative to the dynamically configured STORAGE_DIR."""
    storage_root = Path(settings.STORAGE_DIR).resolve()
    return path.resolve().relative_to(storage_root).as_posix()


def save_staging_file(
    user_id: int,
    draft_id: str,
    filename: str,
    data: bytes,
) -> tuple[Path, Path, str]:
    """Save an uploaded draft into STAGING_DIR/<user_id>/<draft_id>/ with preview.png."""
    ext = validate_upload_filename(filename, len(data))
    if not data:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded file is empty",
        )

    safe_draft = _sanitize_draft_id(draft_id)
    safe_name = _sanitize_filename(filename, ext)
    file_hash = compute_sha256(data)

    draft_dir = Path(settings.STAGING_DIR) / str(user_id) / safe_draft
    draft_dir.mkdir(parents=True, exist_ok=True)
    orig_path = draft_dir / safe_name
    preview_path = draft_dir / "preview.png"

    orig_path.write_bytes(data)
    try:
        generate_preview_png(orig_path, preview_path)
    except Exception:
        shutil.rmtree(draft_dir, ignore_errors=True)
        raise

    return orig_path, preview_path, file_hash


def save_upload_file(user_id: int, filename: str, data: bytes) -> tuple[str, str, str]:
    """Save an uploaded file and PNG preview under UPLOADS_DIR/<user_id>/."""
    ext = validate_upload_filename(filename, len(data))
    if not data:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded file is empty",
        )

    file_hash = compute_sha256(data)
    file_uuid = uuid.uuid4().hex
    user_dir = Path(settings.UPLOADS_DIR) / str(user_id)
    user_dir.mkdir(parents=True, exist_ok=True)

    orig_path = user_dir / f"{file_uuid}{ext}"
    preview_path = user_dir / f"preview_{file_uuid}.png"

    orig_path.write_bytes(data)
    try:
        generate_preview_png(orig_path, preview_path)
    except Exception:
        orig_path.unlink(missing_ok=True)
        preview_path.unlink(missing_ok=True)
        raise

    return (
        _relative_storage_posix(orig_path),
        _relative_storage_posix(preview_path),
        file_hash,
    )


def _locate_staged_original(target: Path, original_filename: str) -> tuple[Path, Path, Path]:
    """Locate (draft_dir, orig_src, preview_src) from either a staging dir or file path."""
    if not target.exists():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Staging draft not found",
        )

    if target.is_file():
        draft_dir = target.parent
        return draft_dir, target, draft_dir / "preview.png"

    draft_dir = target
    preview_src = draft_dir / "preview.png"
    candidates = [
        item for item in sorted(draft_dir.iterdir())
        if item.is_file() and item.name != "preview.png"
    ]
    if not candidates:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Staged invoice file not found",
        )

    desired_ext = Path(_extract_basename(original_filename)).suffix.lower()
    matching = [item for item in candidates if item.suffix.lower() == desired_ext]
    orig_src = matching[0] if matching else candidates[0]
    return draft_dir, orig_src, preview_src


def move_staging_to_upload(
    user_id: int,
    staging_dir_or_file: Path,
    original_filename: str,
) -> tuple[str, str, str]:
    """Move staged invoice file and preview to UPLOADS_DIR/<user_id>/ and clean staging."""
    draft_dir, orig_src, preview_src = _locate_staged_original(
        Path(staging_dir_or_file), original_filename
    )

    staging_root = Path(settings.STAGING_DIR).resolve()
    resolved_draft = draft_dir.resolve()
    if staging_root in resolved_draft.parents:
        expected_user_dir = (staging_root / str(user_id)).resolve()
        if expected_user_dir not in resolved_draft.parents and resolved_draft != expected_user_dir:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Access denied to staging draft",
            )

    ext = Path(_extract_basename(original_filename)).suffix.lower() or orig_src.suffix.lower()
    file_hash = compute_sha256(orig_src.read_bytes())

    file_uuid = uuid.uuid4().hex
    user_dir = Path(settings.UPLOADS_DIR) / str(user_id)
    user_dir.mkdir(parents=True, exist_ok=True)
    dest_file = user_dir / f"{file_uuid}{ext}"
    dest_preview = user_dir / f"preview_{file_uuid}.png"

    shutil.move(str(orig_src), str(dest_file))
    if preview_src.exists() and preview_src.is_file() and preview_src != orig_src:
        shutil.move(str(preview_src), str(dest_preview))
    else:
        generate_preview_png(dest_file, dest_preview)

    shutil.rmtree(draft_dir, ignore_errors=True)
    return (
        _relative_storage_posix(dest_file),
        _relative_storage_posix(dest_preview),
        file_hash,
    )


def resolve_storage_path(relative_path: str, expected_user_id: int | None = None) -> Path:
    """Resolve a storage-relative path safely, blocking traversal and checking ownership."""
    if not relative_path or not relative_path.strip():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Stored file not found",
        )

    normalized = relative_path.strip().replace("\\", "/")
    first_segment = normalized.split("/", 1)[0]
    if normalized.startswith("/") or ":" in first_segment or Path(relative_path).is_absolute():
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Invalid storage path",
        )

    storage_root = Path(settings.STORAGE_DIR).resolve()
    candidate = (storage_root / normalized).resolve()
    if not candidate.is_relative_to(storage_root) or candidate == storage_root:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied",
        )

    if expected_user_id is not None:
        uploads_user_dir = (Path(settings.UPLOADS_DIR) / str(expected_user_id)).resolve()
        staging_user_dir = (Path(settings.STAGING_DIR) / str(expected_user_id)).resolve()
        in_user_uploads = candidate.is_relative_to(uploads_user_dir) and candidate != uploads_user_dir
        in_user_staging = candidate.is_relative_to(staging_user_dir) and candidate != staging_user_dir
        if not (in_user_uploads or in_user_staging):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Access denied",
            )

    if not candidate.exists() or not candidate.is_file():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Stored file not found",
        )

    return candidate


def delete_stored_file(relative_path: str | None) -> None:
    """Delete a stored file relative to STORAGE_DIR if it exists inside STORAGE_DIR."""
    if not relative_path or not relative_path.strip():
        return

    normalized = relative_path.strip().replace("\\", "/")
    first_segment = normalized.split("/", 1)[0]
    if normalized.startswith("/") or ":" in first_segment or Path(relative_path).is_absolute():
        return

    storage_root = Path(settings.STORAGE_DIR).resolve()
    candidate = (storage_root / normalized).resolve()
    if not candidate.is_relative_to(storage_root) or candidate == storage_root:
        return

    if candidate.exists() and candidate.is_file():
        candidate.unlink(missing_ok=True)


def delete_staging_draft(user_id: int, draft_id: str) -> None:
    """Delete a user's staging draft directory if it exists inside STAGING_DIR/<user_id>/."""
    if not draft_id or not draft_id.strip():
        return

    user_dir = (Path(settings.STAGING_DIR) / str(user_id)).resolve()
    draft_dir = (user_dir / draft_id.strip()).resolve()
    if not draft_dir.is_relative_to(user_dir) or draft_dir == user_dir:
        return

    if draft_dir.exists() and draft_dir.is_dir():
        shutil.rmtree(draft_dir, ignore_errors=True)
