"""Image and PDF page loading plus OpenCV preprocessing for invoice OCR."""

from __future__ import annotations

import logging
import math
from pathlib import Path

import cv2
import numpy as np
import pypdfium2 as pdfium
from PIL import Image, ImageOps, UnidentifiedImageError

logger = logging.getLogger(__name__)

_SUPPORTED_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp"}
_MAX_PDF_PAGES = 3
_PDF_RENDER_SCALE = 1.6
_FAST_MAX_DIM = 1280
_UPSCALE_TRIGGER_WIDTH = 1200
_UPSCALE_TARGET_WIDTH = 1600
_MIN_DESKEW_DEGREES = 0.5
_MAX_DESKEW_DEGREES = 12.0


def _pil_to_bgr(image: Image.Image) -> np.ndarray:
    """Convert a Pillow Image (handling transparency on white) to a contiguous BGR uint8 array."""
    if image.mode in ("RGBA", "LA", "PA") or (
        image.mode == "P" and "transparency" in image.info
    ):
        rgba = image.convert("RGBA")
        background = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        composited = Image.alpha_composite(background, rgba)
        rgb = composited.convert("RGB")
    elif image.mode != "RGB":
        rgb = image.convert("RGB")
    else:
        rgb = image

    rgb_arr = np.asarray(rgb, dtype=np.uint8)
    return cv2.cvtColor(rgb_arr, cv2.COLOR_RGB2BGR)


def load_images_for_ocr(file_path: Path) -> list[np.ndarray]:
    """Load an image or up to first 3 PDF pages into BGR uint8 numpy arrays without file locks."""
    path = Path(file_path)
    if not path.exists() or not path.is_file():
        raise FileNotFoundError(f"OCR input file not found: {path}")

    ext = path.suffix.lower()
    if ext == ".pdf":
        pdf_bytes = path.read_bytes()
        if not pdf_bytes:
            raise ValueError(f"PDF file is empty: {path}")

        images: list[np.ndarray] = []
        doc = None
        try:
            doc = pdfium.PdfDocument(pdf_bytes)
            page_count = min(len(doc), _MAX_PDF_PAGES)
            for page_idx in range(page_count):
                page = doc[page_idx]
                bitmap = None
                try:
                    bitmap = page.render(scale=_PDF_RENDER_SCALE)
                    pil_img = bitmap.to_pil()
                    images.append(_pil_to_bgr(pil_img))
                finally:
                    if bitmap is not None:
                        bitmap.close()
                    page.close()
        except Exception as exc:
            raise ValueError(f"Failed to render PDF for OCR: {path}") from exc
        finally:
            if doc is not None:
                doc.close()

        return images

    if ext in _SUPPORTED_IMAGE_EXTS:
        try:
            with Image.open(path) as raw_img:
                transposed = ImageOps.exif_transpose(raw_img)
                return [_pil_to_bgr(transposed)]
        except (UnidentifiedImageError, OSError, ValueError) as exc:
            raise ValueError(f"Failed to decode image for OCR: {path}") from exc

    raise ValueError(f"Unsupported file extension for OCR: '{ext or 'none'}'")


def downscale_image(image_bgr: np.ndarray, max_dim: int = _FAST_MAX_DIM) -> np.ndarray:
    """Downscale large images so max(height, width) <= max_dim using INTER_AREA for crisp text."""
    if image_bgr is None or not isinstance(image_bgr, np.ndarray) or image_bgr.size == 0:
        return image_bgr
    height, width = image_bgr.shape[:2]
    largest = max(height, width)
    if largest <= max_dim or largest <= 0:
        return image_bgr
    scale = max_dim / float(largest)
    new_w = max(1, int(round(width * scale)))
    new_h = max(1, int(round(height * scale)))
    return cv2.resize(image_bgr, (new_w, new_h), interpolation=cv2.INTER_AREA)


def _ensure_bgr_uint8(image_bgr: np.ndarray) -> np.ndarray:
    """Normalize input array to 3-channel BGR uint8."""
    if image_bgr is None or not isinstance(image_bgr, np.ndarray) or image_bgr.size == 0:
        raise ValueError("Input image for OCR preprocessing is empty")

    img = image_bgr
    if img.dtype != np.uint8:
        img = np.clip(img, 0, 255).astype(np.uint8)

    if img.ndim == 2:
        return cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    if img.ndim == 3 and img.shape[2] == 4:
        return cv2.cvtColor(img, cv2.COLOR_BGRA2BGR)
    if img.ndim == 3 and img.shape[2] == 1:
        return cv2.cvtColor(img[:, :, 0], cv2.COLOR_GRAY2BGR)
    if img.ndim == 3 and img.shape[2] == 3:
        return np.ascontiguousarray(img)

    raise ValueError(f"Unsupported image shape for OCR preprocessing: {img.shape}")


def _upscale_if_small(image_bgr: np.ndarray) -> np.ndarray:
    """Proportionally upscale narrow images (<1200px width) to ~1600px width using bicubic."""
    height, width = image_bgr.shape[:2]
    if width <= 0 or height <= 0 or width >= _UPSCALE_TRIGGER_WIDTH:
        return image_bgr

    scale = _UPSCALE_TARGET_WIDTH / float(width)
    new_width = _UPSCALE_TARGET_WIDTH
    new_height = max(1, int(round(height * scale)))
    return cv2.resize(image_bgr, (new_width, new_height), interpolation=cv2.INTER_CUBIC)


def _weighted_median(values: list[float], weights: list[float]) -> float:
    """Compute weighted median of values given positive weights."""
    paired = sorted(zip(values, weights), key=lambda item: item[0])
    total_w = sum(weights)
    if total_w <= 0:
        return float(np.median(values))
    half = total_w / 2.0
    cum = 0.0
    for val, w in paired:
        cum += w
        if cum >= half:
            return float(val)
    return float(paired[-1][0])


def _estimate_skew_angle(gray: np.ndarray) -> float | None:
    """Estimate mild document skew angle in degrees using dilated text lines and Hough fallback."""
    height, width = gray.shape[:2]
    if width < 100 or height < 100:
        return None

    blurred = cv2.GaussianBlur(gray, (5, 5), 0)
    _, binary_inv = cv2.threshold(blurred, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)

    # Connect characters horizontally into text-line blobs to measure horizontal slope cleanly.
    kernel_w = max(21, min(49, width // 30))
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (kernel_w, 3))
    dilated = cv2.dilate(binary_inv, kernel, iterations=1)

    contours, _ = cv2.findContours(dilated, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    min_line_span = max(80.0, width * 0.10)

    mar_angles: list[float] = []
    mar_weights: list[float] = []
    for contour in contours:
        if len(contour) < 5:
            continue
        rect = cv2.minAreaRect(contour)
        (_, _), (rw, rh), _ = rect
        long_side = max(rw, rh)
        short_side = max(1.0, min(rw, rh))
        if long_side < min_line_span or (long_side / short_side) < 2.5:
            continue

        box = cv2.boxPoints(rect)
        edge_01 = box[1] - box[0]
        edge_12 = box[2] - box[1]
        vec = edge_01 if np.linalg.norm(edge_01) >= np.linalg.norm(edge_12) else edge_12
        if vec[0] < 0:
            vec = -vec
        angle = math.degrees(math.atan2(float(vec[1]), float(vec[0])))
        if -15.0 <= angle <= 15.0:
            mar_angles.append(angle)
            mar_weights.append(float(long_side))

    if len(mar_angles) >= 3:
        arr = np.asarray(mar_angles, dtype=np.float64)
        median_angle = _weighted_median(mar_angles, mar_weights)
        mad = float(np.median(np.abs(arr - median_angle)))
        if mad <= 2.5 and _MIN_DESKEW_DEGREES <= abs(median_angle) <= _MAX_DESKEW_DEGREES:
            return median_angle
        if mad <= 2.5 and abs(median_angle) < _MIN_DESKEW_DEGREES:
            return None

    # Fallback: probabilistic Hough transform on edges.
    edges = cv2.Canny(blurred, 50, 150)
    min_len = max(60, width // 10)
    lines = cv2.HoughLinesP(
        edges,
        rho=1,
        theta=np.pi / 1800.0,
        threshold=60,
        minLineLength=min_len,
        maxLineGap=20,
    )
    if lines is None or len(lines) < 4:
        return None

    h_angles: list[float] = []
    h_weights: list[float] = []
    for x1, y1, x2, y2 in lines[:, 0]:
        if x2 < x1:
            x1, y1, x2, y2 = x2, y2, x1, y1
        angle = math.degrees(math.atan2(float(y2 - y1), float(x2 - x1)))
        if -15.0 <= angle <= 15.0:
            h_angles.append(angle)
            h_weights.append(math.hypot(float(x2 - x1), float(y2 - y1)))

    if len(h_angles) < 4:
        return None

    h_arr = np.asarray(h_angles, dtype=np.float64)
    median_h = _weighted_median(h_angles, h_weights)
    mad_h = float(np.median(np.abs(h_arr - median_h)))
    if mad_h <= 2.5 and _MIN_DESKEW_DEGREES <= abs(median_h) <= _MAX_DESKEW_DEGREES:
        return median_h

    return None


def _deskew_gray(gray: np.ndarray, angle_deg: float) -> np.ndarray:
    """Rotate a grayscale image around its center to correct mild skew without clipping corners."""
    height, width = gray.shape[:2]
    center = (width / 2.0, height / 2.0)
    matrix = cv2.getRotationMatrix2D(center, angle_deg, 1.0)

    cos_val = abs(matrix[0, 0])
    sin_val = abs(matrix[0, 1])
    new_w = max(width, int(math.ceil((height * sin_val) + (width * cos_val))))
    new_h = max(height, int(math.ceil((height * cos_val) + (width * sin_val))))

    matrix[0, 2] += (new_w / 2.0) - center[0]
    matrix[1, 2] += (new_h / 2.0) - center[1]

    return cv2.warpAffine(
        gray,
        matrix,
        (new_w, new_h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE,
    )


def preprocess_for_ocr(image_bgr: np.ndarray) -> np.ndarray:
    """Upscale narrow images, denoise, apply CLAHE contrast enhancement, and mildly deskew."""
    normalized = _ensure_bgr_uint8(image_bgr)
    upscaled = _upscale_if_small(normalized)

    gray = cv2.cvtColor(upscaled, cv2.COLOR_BGR2GRAY)
    denoised = cv2.bilateralFilter(gray, d=5, sigmaColor=50, sigmaSpace=50)
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    enhanced = clahe.apply(denoised)

    try:
        skew_angle = _estimate_skew_angle(enhanced)
        if skew_angle is not None:
            enhanced = _deskew_gray(enhanced, skew_angle)
    except Exception:
        logger.debug("Deskew step skipped due to unexpected geometry", exc_info=True)

    result_bgr = cv2.cvtColor(enhanced, cv2.COLOR_GRAY2BGR)
    return np.ascontiguousarray(result_bgr, dtype=np.uint8)
