"""Structured invoice and Indian GST parser over OCR text, bounding boxes, and AI fields."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from datetime import date
from typing import Any

# ---------------------------------------------------------------------------
# Constants & Compiled Patterns
# ---------------------------------------------------------------------------

_GSTIN_STRICT_RE = re.compile(
    r"\b([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z])\b"
)
_GSTIN_LABEL_RE = re.compile(
    r"\b(?:G\.?\s*S\.?\s*T\.?\s*I\.?\s*N(?:\s*/\s*UIN)?|GST\s*(?:NO|NUM|NUMBER|REG|ID))\b",
    re.IGNORECASE,
)
_BUYER_GSTIN_CTX_RE = re.compile(
    r"\b(?:BUYER|CUSTOMER|RECIPIENT|BILL\s+TO|SHIP\s+TO|CONSIGNEE|CLIENT)\b",
    re.IGNORECASE,
)

_CURRENCY_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("INR", re.compile(r"(?:₹|\bINR\b|\bRs\.?(?=\s*[\d:/-]|\s*$)|\bRupees\b)", re.IGNORECASE)),
    ("USD", re.compile(r"(?:US\s*\$|\bUSD\b|(?<![A-Za-z0-9])\$(?=\s*\d))", re.IGNORECASE)),
    ("EUR", re.compile(r"(?:€|\bEUR\b)", re.IGNORECASE)),
    ("GBP", re.compile(r"(?:£|\bGBP\b)", re.IGNORECASE)),
)

_MERCHANT_EXPLICIT_LABEL_RE = re.compile(
    r"^\s*(?:SOLD\s+BY|SELLER|SUPPLIER|VENDOR|MERCHANT|BILLED\s+BY|STORE(?:\s+NAME)?)\s*[:\-]\s*(.+)$",
    re.IGNORECASE,
)
_MERCHANT_BOILERPLATE_PHRASES = (
    "TAX INVOICE / RETAIL RECEIPT",
    "TAX INVOICE",
    "RETAIL INVOICE",
    "PROFORMA INVOICE",
    "COMMERCIAL INVOICE",
    "BILL OF SUPPLY",
    "CASH MEMO",
    "RETAIL RECEIPT",
    "PAYMENT RECEIPT",
    "ORIGINAL FOR RECIPIENT",
    "DUPLICATE FOR TRANSPORTER",
    "TRIPLICATE FOR SUPPLIER",
    "ORIGINAL COPY",
    "CUSTOMER COPY",
    "MERCHANT COPY",
    "DUPLICATE COPY",
    "DELIVERY CHALLAN",
    "CREDIT NOTE",
    "DEBIT NOTE",
    "E-INVOICE",
    "INVOICE",
    "RECEIPT",
    "ESTIMATE",
    "QUOTATION",
    "CHALLAN",
    "ORIGINAL",
)
_MERCHANT_SKIP_RE = re.compile(
    r"(?:"
    r"^\s*(?:GSTIN|GST\s*NO|GST\b|PAN\b|CIN\b|TIN\b|FSSAI\b|TAN\b|UDYAM\b|MSME\b|DL\s*NO\b|IRN\b|ACK\b|HSN\b|SAC\b)"
    r"|^\s*(?:C\.?\s*G\.?\s*S\.?\s*T\b|S\.?\s*G\.?\s*S\.?\s*T\b|I\.?\s*G\.?\s*S\.?\s*T\b|U\.?\s*T\.?\s*G\.?\s*S\.?\s*T\b|VAT\b|CESS\b)"
    r"|^\s*(?:SUB\s*-?\s*TOTAL|TAXABLE\s+(?:VALUE|AMT|AMOUNT)|GRAND\s+TOTAL|NET\s+PAYABLE|ROUND\s*OFF)"
    r"|^\s*(?:TOTAL\s+(?:QTY|QUANTITY|ITEMS?|UNITS?|PCS|AMOUNT|TAX|GST|PAYABLE|DUE)|AMOUNT\s+(?:DUE|PAID|PAYABLE)|TOTAL\s*[:\-]|TOTAL$)"
    r"|^\s*(?:INVOICE\s*(?:NO|NUM|#|DATE|ID)|INV\.?\s*(?:NO|#)|BILL\s*(?:NO|DATE)|RECEIPT\s*(?:NO|DATE)|ORDER\s*(?:ID|NO)|DOC\s*(?:NO|ID))"
    r"|^\s*(?:DATE\b|DATED\b|TIME\b|TEL\b|PH\b|PHONE\b|MOB(?:ILE)?\b|FAX\b|EMAIL\b|E-MAIL\b|WEB(?:SITE)?\b|WWW\.|HTTP)"
    r"|^\s*(?:TO\b|BILL\s*TO|SHIP\s*TO|SOLD\s*TO|CUSTOMER|BUYER|RECIPIENT|CONSIGNEE|ADDRESS\b|BRANCH\b|REGD\.?\s*OFFICE)"
    r"|^\s*(?:PLACE\s+OF\s+SUPPLY|STATE\s+CODE|PAGE\s+\d|CASHIER|TERMINAL|COUNTER|TOKEN\s*NO)"
    r"|^\s*(?:ITEM\b|DESCRIPTION\b|PARTICULARS\b|SL\.?\s*NO|SR\.?\s*NO|S\.?\s*NO\b|QTY\b|RATE\b|AMOUNT\b)"
    r"|^\s*(?:THANK\s+YOU|THANKS\b|WELCOME\b|COMPUTER\s+GENERATED|AUTHORIZED\s+SIGNATORY|TERMS\s*(?:&|AND)\s*CONDITIONS)"
    r")",
    re.IGNORECASE,
)
_ADDRESS_LIKE_RE = re.compile(
    r"(?:\b\d{6}\b|^\s*(?:SHOP|PLOT|FLAT|DOOR|HOUSE|SY\.?|SURVEY|FLOOR|BLDG|BUILDING)\s*(?:NO\.?|#)?\s*\d|\bPIN\s*[:\-]?\s*\d{6}\b)",
    re.IGNORECASE,
)
_PHONE_LIKE_RE = re.compile(r"(?:\+?91[\s\-]?)?\b[6-9]\d{9}\b|\b0\d{2,4}[\s\-]\d{6,8}\b")
_TRAILING_META_SPLIT_RE = re.compile(
    r"\s+(?:GSTIN|INVOICE\s*NO|INV\.?\s*NO|BILL\s*NO|DATE|DATED|PH|PHONE|TEL|MOB)\b.*$",
    re.IGNORECASE,
)
_KNOWN_UPPER_TOKENS = {"LLP", "PVT", "LTD", "USA", "UK", "IT", "AI", "GST", "HP", "IBM", "KFC", "PVR", "LG"}

_INV_NO_TIERS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "high",
        re.compile(
            r"\b(?:TAX\s+INVOICE\s*(?:NO|NUM(?:BER)?|#)|INVOICE\s*(?:NO\.?|NUM(?:BER)?|#|ID)|INV\.?\s*(?:NO\.?|#|ID)|BILL\s*(?:NO\.?|NUM(?:BER)?|#)|RECEIPT\s*(?:NO\.?|NUM(?:BER)?|#)|RCPT\s*NO\.?)"
            r"(?:\s*(?:&|/|AND)\s*(?:DATE|DATED))?"
            r"(?=\s*[:\-=#]|\s|$)\s*[:\-=#]*\s*([^\s|,;]+)",
            re.IGNORECASE,
        ),
    ),
    (
        "medium",
        re.compile(
            r"\b(?:ORDER\s*(?:ID|NO\.?|NUM(?:BER)?|#)|DOC(?:UMENT)?\s*(?:NO\.?|NUM(?:BER)?|#)|VOUCHER\s*(?:NO\.?|#)|MEMO\s*(?:NO\.?|#)|TXN\s*ID|TRANSACTION\s*ID|REF(?:ERENCE)?\s*(?:NO\.?|ID))"
            r"(?=\s*[:\-=#]|\s|$)\s*[:\-=#]*\s*([^\s|,;]+)",
            re.IGNORECASE,
        ),
    ),
)
_INV_NO_STOPWORDS = frozenset(
    {
        "date",
        "dated",
        "amount",
        "total",
        "subtotal",
        "invoice",
        "inv",
        "bill",
        "receipt",
        "order",
        "doc",
        "document",
        "no",
        "number",
        "num",
        "id",
        "qty",
        "quantity",
        "gstin",
        "gst",
        "pan",
        "tax",
        "cgst",
        "sgst",
        "igst",
        "rate",
        "price",
        "item",
        "description",
        "na",
        "n/a",
        "nil",
        "none",
        "null",
        "cash",
        "upi",
        "card",
        "page",
        "copy",
        "original",
        "time",
        "hrs",
        "rs",
        "inr",
        "usd",
        "eur",
        "gbp",
        "details",
    }
)
_PURE_NUMERIC_DATE_RE = re.compile(r"^(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}[/-]\d{1,2}[/-]\d{1,2})$")

_MONTH_MAP = {
    "jan": 1,
    "january": 1,
    "feb": 2,
    "february": 2,
    "mar": 3,
    "march": 3,
    "apr": 4,
    "april": 4,
    "may": 5,
    "jun": 6,
    "june": 6,
    "jul": 7,
    "july": 7,
    "aug": 8,
    "august": 8,
    "sep": 9,
    "sept": 9,
    "september": 9,
    "oct": 10,
    "october": 10,
    "nov": 11,
    "november": 11,
    "dec": 12,
    "december": 12,
}
_DATE_PRIMARY_LABEL_RE = re.compile(
    r"\b(?:TAX\s+INVOICE\s+DATE|INVOICE\s+DATE|INV\.?\s*DATE|BILL\s+DATE|RECEIPT\s+DATE|ORDER\s+DATE|DATED)\b",
    re.IGNORECASE,
)
_DATE_SECONDARY_LABEL_RE = re.compile(
    r"(?<!DUE\s)(?<!EXPIRY\s)(?<!EXP\s)(?<!MFG\s)(?<!DELIVERY\s)(?<!BIRTH\s)(?<!PRINT\s)(?<!ACK\s)\b(?:DATE|DT)\b",
    re.IGNORECASE,
)
_DATE_AVOID_LINE_RE = re.compile(
    r"\b(?:DUE\s+DATE|EXPIRY\s+DATE|EXP\.?\s*DATE|MFG\.?\s*DATE|VALID\s+(?:TILL|UPTO)|DELIVERY\s+DATE|DOB)\b",
    re.IGNORECASE,
)
_DATE_TOKEN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("iso", re.compile(r"\b(\d{4})[/-](\d{1,2})[/-](\d{1,2})\b")),
    (
        "dmy_mon",
        re.compile(
            r"\b(\d{1,2})(?:st|nd|rd|th)?[\s,/-]+([A-Za-z]{3,9})[\s,/-]+(\d{2,4})\b",
            re.IGNORECASE,
        ),
    ),
    (
        "mon_dmy",
        re.compile(
            r"\b([A-Za-z]{3,9})[\s,/-]+(\d{1,2})(?:st|nd|rd|th)?[\s,/-]+(\d{2,4})\b",
            re.IGNORECASE,
        ),
    ),
    ("num_slash", re.compile(r"\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})\b")),
)

_TAX_LABEL_RE = re.compile(
    r"\b("
    r"TOTAL\s+C\.?\s*G\.?\s*S\.?\s*T"
    r"|C\.?\s*G\.?\s*S\.?\s*T\s+TOTAL"
    r"|C\.?\s*G\.?\s*S\.?\s*T"
    r"|CENTRAL\s+GST"
    r"|TOTAL\s+(?:S\.?\s*G\.?\s*S\.?\s*T|UTGST)"
    r"|(?:S\.?\s*G\.?\s*S\.?\s*T|STATE\s+GST)(?:\s*/\s*U\.?\s*T\.?\s*G\.?\s*S\.?\s*T)?"
    r"|U\.?\s*T\.?\s*G\.?\s*S\.?\s*T"
    r"|TOTAL\s+I\.?\s*G\.?\s*S\.?\s*T"
    r"|I\.?\s*G\.?\s*S\.?\s*T"
    r"|INTEGRATED\s+GST"
    r"|OTHER\s+TAX(?:\s*/\s*DUTY)?"
    r"|GST\s+CESS"
    r"|CESS"
    r"|SERVICE\s+TAX"
    r"|SERVICE\s+CHARGE"
    r"|VAT"
    r"|SALES\s+TAX"
    r"|TOTAL\s+TAX(?:\s+AMOUNT)?"
    r"|TOTAL\s+GST"
    r"|TAX\s+TOTAL"
    r"|GST\s+TOTAL"
    r"|GST"
    r"|TAX(?:\s+AMOUNT)?"
    r")\b",
    re.IGNORECASE,
)
_TAX_SKIP_LINE_RE = re.compile(
    r"\b(?:TAX\s+INVOICE|GSTIN|TAXABLE\s+(?:VALUE|AMT|AMOUNT)|EXCL\.?\s*TAX|BEFORE\s+TAX|INCL\.?\s*(?:OF\s*)?(?:ALL\s*)?TAX(?:ES)?|INCLUSIVE\s+OF\s+(?:ALL\s*)?(?:TAX|GST)|TAX\s+SUMMARY|GST\s+SUMMARY|TAX\s+RATE)\b",
    re.IGNORECASE,
)
_RATE_TOKEN_RE = re.compile(
    r"(?:\(\s*@?\s*\d+(?:\.\d+)?\s*%?\s*\)|@?\s*\d+(?:\.\d+)?\s*%|\@\s*\d+(?:\.\d+)?(?=\s|$|[:=\-]))"
)
_GST_SLAB_RATES = frozenset({0.0, 0.25, 1.5, 2.5, 5.0, 6.0, 9.0, 12.0, 14.0, 18.0, 28.0})

_MONEY_TOKEN_RE = re.compile(
    r"(?:(?:Rs\.?|INR|₹|\$|€|£)\s*)?(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?|\d+,\d{2})"
    r"(?!\s*%)",
    re.IGNORECASE,
)

_SUBTOTAL_LABEL_RE = re.compile(
    r"\b(?:SUB\s*-?\s*TOTAL|TAXABLE\s*(?:VALUE|AMOUNT|AMT)|TOTAL\s*TAXABLE(?:\s*VALUE)?|NET\s*AMOUNT|NET\s*VALUE|BASIC\s*AMOUNT|BASE\s*AMOUNT|ITEM\s*TOTAL)\b",
    re.IGNORECASE,
)
_TOTAL_TIER1_RE = re.compile(
    r"\b(?:GRAND\s*TOTAL|NET\s*PAYABLE|TOTAL\s*PAYABLE|AMOUNT\s*PAYABLE|PAYABLE\s*AMOUNT|BALANCE\s*DUE|TOTAL\s*INVOICE\s*VALUE|INVOICE\s*TOTAL|TOTAL\s*AMOUNT|BILL\s*TOTAL|FINAL\s*AMOUNT|TOTAL\s*\(\s*INCL\.?[^)]*\))\b",
    re.IGNORECASE,
)
_TOTAL_TIER2_RE = re.compile(
    r"\b(?:NET\s*TOTAL|ORDER\s*TOTAL|BILL\s*AMOUNT|AMOUNT\s*DUE|TOTAL\s*DUE|TO\s*PAY|AMOUNT\s*PAID|TOTAL\s*PAID)\b",
    re.IGNORECASE,
)
_TOTAL_TIER3_RE = re.compile(r"\bTOTAL\b", re.IGNORECASE)
_TOTAL_DISQUALIFIER_RE = re.compile(
    r"\b(?:SUB\s*-?\s*TOTAL|TOTAL\s+(?:TAX|GST|CGST|SGST|IGST|UTGST|CESS|QTY|QUANTITY|ITEMS?|UNITS?|PCS|PIECES|WEIGHT|DISCOUNT|SAVINGS|MRP|TAXABLE)|(?:TAX|GST|CGST|SGST|IGST|ITEM)\s+TOTAL)\b",
    re.IGNORECASE,
)
_FALLBACK_SKIP_RE = re.compile(
    r"\b(?:GSTIN|INVOICE\s*NO|INV\.?\s*NO|BILL\s*NO|RECEIPT\s*NO|ORDER\s*ID|DATE|TEL|PH|PHONE|MOB|MOBILE|PIN\b|HSN\b|SAC\b|IFSC|ACCOUNT|A/C|CARD|UPI|TENDERED|CHANGE|SAVINGS|DISCOUNT|MRP|QTY)\b",
    re.IGNORECASE,
)

_TABLE_HEADER_RE = re.compile(
    r"\b(?:ITEM|ITEMS|DESCRIPTION|PARTICULARS|PRODUCT|GOODS|SERVICE)\b.*\b(?:QTY|QUANTITY|RATE|PRICE|AMOUNT|TOTAL|VALUE)\b",
    re.IGNORECASE,
)
_ITEMS_DIVIDER_RE = re.compile(r"^[\-\=\*\s]*ITEMS[\-\=\*\s]*$", re.IGNORECASE)
_ITEM_STOP_LINE_RE = re.compile(
    r"^\s*(?:SUB\s*-?\s*TOTAL|TAXABLE\s*(?:VALUE|AMT|AMOUNT)|C\.?\s*G\.?\s*S\.?\s*T|S\.?\s*G\.?\s*S\.?\s*T|I\.?\s*G\.?\s*S\.?\s*T|UTGST|OTHER\s*TAX|GRAND\s*TOTAL|NET\s*PAYABLE|TOTAL\s*PAYABLE|INVOICE\s*TOTAL|TOTAL\s*AMOUNT|AMOUNT\s*DUE|TOTAL\s*TAX|TOTAL\s*GST|ROUND\s*OFF|ROUNDING|TOTAL\b)",
    re.IGNORECASE,
)
_ITEM_SKIP_ANYWHERE_RE = re.compile(
    r"\b(?:GSTIN|INVOICE\s*(?:NO|DATE|#)|INV\.?\s*NO|BILL\s*(?:NO|DATE)|RECEIPT\s*NO|ORDER\s*ID|DATED?\b|TEL\b|PHONE|MOBILE|MOB\b|EMAIL|WWW\.|HTTP|THANK\s+YOU|THANKS\b|COMPUTER\s+GENERATED|AUTHORIZED\s+SIGNATORY|CASHIER|TENDERED|CHANGE\s+DUE|BALANCE\s+DUE|PAYMENT\s+MODE|PAID\s+VIA|UPI\s+REF|ROUND\s*OFF|SUB\s*-?\s*TOTAL|TAXABLE\s*VALUE|GRAND\s*TOTAL|TOTAL\s*AMOUNT|CGST|SGST|IGST|UTGST|HSN\s+SUMMARY|TAX\s+SUMMARY|TERMS\s*(?:&|AND)\s*CONDITIONS|PAGE\s+\d)\b",
    re.IGNORECASE,
)
_RULE_ONLY_RE = re.compile(r"^[\s\-=_*.:|/\\~]+$")
_UNIT_WORDS = r"(?:nos?|pcs?|pieces?|kgs?|grams?|g|ltrs?|liters?|litres?|l|ml|units?|packs?|pkts?|box(?:es)?|bottles?|btls?|bags?|sets?|pairs?|hrs?|days?)"
_ITEM_PREFIX_QTY_RE = re.compile(
    rf"^\s*(?:\d{{1,3}}[.)]\s+)?(\d+(?:\.\d+)?)\s*(?:{_UNIT_WORDS}\s+)?[xX*×]\s+(.+)$",
    re.IGNORECASE,
)
_ITEM_INFIX_QTY_RE = re.compile(
    r"^(.+?)\s+[xX*×]\s*(\d+(?:\.\d+)?)\s*(?:=\s*)?(?:(?:Rs\.?|INR|₹|\$|€|£)\s*)?([0-9,]+(?:\.\d{1,2})?)\s*$",
    re.IGNORECASE,
)
_TRAILING_CELL_RE = re.compile(
    rf"(?:(?P<curr>Rs\.?|INR|₹|\$|€|£)\s*)?"
    rf"(?P<num>\d{{1,3}}(?:,\d{{2,3}})+(?:\.\d{{1,2}})?|\d+(?:\.\d{{1,2}})?|\d+,\d{{2}})"
    rf"(?P<pct>\s*%)?"
    rf"(?:\s*(?P<unit>{_UNIT_WORDS}))?\s*$",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class _ParsedLine:
    text: str
    confidence: float = 0.9
    y_ratio: float = 0.0


@dataclass(frozen=True)
class _BBoxItem:
    text: str
    confidence: float
    x_min: float
    y_min: float
    y_max: float
    y_mid: float
    height: float


# ---------------------------------------------------------------------------
# General Normalization & Input Reconstruction Helpers
# ---------------------------------------------------------------------------


def _normalize_whitespace(text: str) -> str:
    cleaned = text.replace("\xa0", " ").replace("\u200b", "")
    return re.sub(r"[ \t]+", " ", cleaned).strip()


def _parse_money_str(raw: str) -> float | None:
    """Parse an Indian/Western formatted numeric string into a safe float."""
    s = raw.strip()
    if not s:
        return None
    if re.fullmatch(r"\d+,\d{2}", s):
        s = s.replace(",", ".")
    else:
        s = s.replace(",", "")
    if re.fullmatch(r"\d{8,}", s):
        # Raw 8+ digit integer without commas or decimals (phone/barcode/ref ID)
        return None
    try:
        val = float(s)
    except ValueError:
        return None
    if not math.isfinite(val) or val < 0 or val > 100_000_000:
        return None
    return round(val, 2)


def _extract_money_candidates(text: str, *, allow_bare_6digit: bool = False) -> list[tuple[float, bool]]:
    """Return list of (amount, has_currency_or_decimal) found in text."""
    results: list[tuple[float, bool]] = []
    for match in _MONEY_TOKEN_RE.finditer(text):
        full = match.group(0)
        num_str = match.group(1)
        has_curr_or_dec = bool(
            re.search(r"(?:Rs\.?|INR|₹|\$|€|£|\.\d{1,2}|,\d{2}$)", full, re.IGNORECASE)
        )
        if not allow_bare_6digit and not has_curr_or_dec and re.fullmatch(r"\d{6}", num_str):
            # Avoid 6-digit Indian PIN codes when bare without currency/decimal
            continue
        val = _parse_money_str(num_str)
        if val is not None:
            results.append((val, has_curr_or_dec))
    return results


def _pick_best_money(text: str, *, prefer_last: bool = True, allow_bare_6digit: bool = False) -> float | None:
    candidates = _extract_money_candidates(text, allow_bare_6digit=allow_bare_6digit)
    if not candidates:
        return None
    marked = [val for val, is_marked in candidates if is_marked]
    if marked:
        return marked[-1] if prefer_last else marked[0]
    return candidates[-1][0] if prefer_last else candidates[0][0]


def _extract_bbox_coords(bbox: Any) -> tuple[float, float, float, float] | None:
    """Extract (x_min, y_min, x_max, y_max) from polygon or 4-number bbox."""
    if not bbox or not isinstance(bbox, (list, tuple)):
        return None
    if len(bbox) == 4 and all(isinstance(v, (int, float)) for v in bbox):
        x1, y1, x2, y2 = (float(v) for v in bbox)
        return min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)
    try:
        xs = [float(pt[0]) for pt in bbox]
        ys = [float(pt[1]) for pt in bbox]
    except (TypeError, ValueError, IndexError):
        return None
    if not xs or not ys:
        return None
    return min(xs), min(ys), max(xs), max(ys)


def _cluster_bbox_page(items: list[_BBoxItem]) -> list[tuple[str, float]]:
    """Group bounding-box detections on a single page into horizontal rows."""
    ordered = sorted(items, key=lambda it: (it.y_mid, it.x_min))
    rows: list[list[_BBoxItem]] = []
    for item in ordered:
        if not rows:
            rows.append([item])
            continue
        cur_row = rows[-1]
        ref_y_min = sum(r.y_min for r in cur_row) / len(cur_row)
        ref_y_max = sum(r.y_max for r in cur_row) / len(cur_row)
        ref_y_mid = (ref_y_min + ref_y_max) / 2.0
        ref_h = max(1.0, ref_y_max - ref_y_min)
        overlap = min(ref_y_max, item.y_max) - max(ref_y_min, item.y_min)
        min_h = max(1.0, min(ref_h, item.height))
        same_row = overlap >= 0.35 * min_h or abs(item.y_mid - ref_y_mid) <= 0.45 * min_h
        if same_row:
            cur_row.append(item)
        else:
            rows.append([item])

    merged: list[tuple[str, float]] = []
    for row in rows:
        row.sort(key=lambda it: it.x_min)
        row_text = "   ".join(_normalize_whitespace(it.text) for it in row if it.text.strip())
        if row_text:
            avg_conf = sum(it.confidence for it in row) / len(row)
            merged.append((row_text, avg_conf))
    return merged


def _reconstruct_lines(ocr_result: Any) -> tuple[list[_ParsedLine], dict[str, Any] | None]:
    """Build ordered logical lines from OcrResult (.lines with optional .bbox or .raw_text)."""
    if isinstance(ocr_result, str):
        raw_text = ocr_result
        ocr_lines: list[Any] = []
        ai_fields = None
    elif isinstance(ocr_result, dict):
        raw_text = str(ocr_result.get("raw_text") or "")
        ocr_lines = list(ocr_result.get("lines") or [])
        ai_fields = ocr_result.get("ai_fields")
    else:
        raw_text = str(getattr(ocr_result, "raw_text", "") or "")
        ocr_lines = list(getattr(ocr_result, "lines", None) or [])
        ai_fields = getattr(ocr_result, "ai_fields", None)

    if not isinstance(ai_fields, dict):
        ai_fields = None

    bbox_items: list[_BBoxItem] = []
    plain_lines: list[tuple[str, float]] = []

    for entry in ocr_lines:
        if isinstance(entry, dict):
            txt = str(entry.get("text") or "").strip()
            conf = float(entry.get("confidence", 0.9) or 0.9)
            bbox = entry.get("bbox")
        else:
            txt = str(getattr(entry, "text", "") or "").strip()
            conf = float(getattr(entry, "confidence", 0.9) or 0.9)
            bbox = getattr(entry, "bbox", None)
        if not txt:
            continue
        plain_lines.append((_normalize_whitespace(txt), conf))
        coords = _extract_bbox_coords(bbox)
        if coords is not None:
            x_min, y_min, x_max, y_max = coords
            bbox_items.append(
                _BBoxItem(
                    text=txt,
                    confidence=conf,
                    x_min=x_min,
                    y_min=y_min,
                    y_max=y_max,
                    y_mid=(y_min + y_max) / 2.0,
                    height=max(1.0, y_max - y_min),
                )
            )

    if len(bbox_items) >= 2 and len(bbox_items) >= len(plain_lines) // 2:
        heights = sorted(it.height for it in bbox_items)
        median_h = heights[len(heights) // 2]
        page_jump_thresh = max(80.0, median_h * 5.5)

        pages: list[list[_BBoxItem]] = [[bbox_items[0]]]
        for it in bbox_items[1:]:
            prev = pages[-1][-1]
            if prev.y_mid - it.y_mid > page_jump_thresh:
                pages.append([it])
            else:
                pages[-1].append(it)

        combined: list[tuple[str, float]] = []
        for page in pages:
            combined.extend(_cluster_bbox_page(page))
    elif raw_text.strip():
        conf_by_text = {txt: conf for txt, conf in plain_lines}
        raw_split = [_normalize_whitespace(ln) for ln in raw_text.splitlines() if ln.strip()]
        combined = []
        for idx, ln in enumerate(raw_split):
            if len(plain_lines) == len(raw_split):
                conf = plain_lines[idx][1]
            else:
                conf = conf_by_text.get(ln, 0.9)
            combined.append((ln, conf))
    else:
        combined = plain_lines

    total_n = max(1, len(combined))
    parsed = [
        _ParsedLine(text=txt, confidence=conf, y_ratio=idx / total_n)
        for idx, (txt, conf) in enumerate(combined)
        if txt
    ]
    return parsed, ai_fields


# ---------------------------------------------------------------------------
# Field Extractors
# ---------------------------------------------------------------------------


def _detect_currency(lines: list[_ParsedLine], default_currency: str) -> str:
    fallback = (default_currency or "INR").strip().upper() or "INR"
    full_text = "\n".join(line.text for line in lines)
    if not full_text:
        return fallback

    counts: dict[str, int] = {}
    for code, pattern in _CURRENCY_RULES:
        hits = len(pattern.findall(full_text))
        if hits > 0:
            counts[code] = hits

    if not counts:
        return fallback
    return max(counts.items(), key=lambda item: item[1])[0]


def _repair_gstin_candidate(raw_token: str) -> str | None:
    """Fix common OCR O/0 and I/1 confusions at fixed GSTIN positions."""
    token = re.sub(r"[^A-Za-z0-9]", "", raw_token).upper()
    if len(token) != 15:
        return None
    if _GSTIN_STRICT_RE.fullmatch(token):
        return token

    chars = list(token)
    digit_positions = (0, 1, 7, 8, 9, 10)
    letter_positions = (2, 3, 4, 5, 6, 11)
    for pos in digit_positions:
        if chars[pos] in {"O", "Q", "D"}:
            chars[pos] = "0"
        elif chars[pos] in {"I", "L"}:
            chars[pos] = "1"
    for pos in letter_positions:
        if chars[pos] == "0":
            chars[pos] = "O"
        elif chars[pos] == "1":
            chars[pos] = "I"

    repaired = "".join(chars)
    return repaired if _GSTIN_STRICT_RE.fullmatch(repaired) else None


def _extract_gstin(lines: list[_ParsedLine]) -> tuple[str | None, dict[str, str]]:
    strict_candidates: list[tuple[int, str, bool, bool]] = []
    repaired_candidates: list[tuple[int, str]] = []

    for idx, line in enumerate(lines):
        upper_line = line.text.upper()
        has_label = bool(_GSTIN_LABEL_RE.search(line.text))
        is_buyer_ctx = bool(_BUYER_GSTIN_CTX_RE.search(line.text))
        if (
            not is_buyer_ctx
            and idx > 0
            and _BUYER_GSTIN_CTX_RE.search(lines[idx - 1].text)
            and not _GSTIN_STRICT_RE.search(lines[idx - 1].text.upper())
        ):
            is_buyer_ctx = True

        for match in _GSTIN_STRICT_RE.finditer(upper_line):
            strict_candidates.append((idx, match.group(1), has_label, is_buyer_ctx))

        if has_label:
            search_windows = [upper_line]
            if idx + 1 < len(lines):
                search_windows.append(lines[idx + 1].text.upper())
            for window in search_windows:
                after_label = _GSTIN_LABEL_RE.split(window, maxsplit=1)[-1]
                # Try contiguous token or space-split 15-char GSTIN
                for tok in re.findall(r"[A-Z0-9][A-Z0-9\-]{12,18}[A-Z0-9]", after_label):
                    repaired = _repair_gstin_candidate(tok)
                    if repaired and not is_buyer_ctx:
                        repaired_candidates.append((idx, repaired))
                collapsed = re.sub(r"[\s\-:]+", "", after_label)
                for m in re.finditer(r"[A-Z0-9]{15}", collapsed):
                    repaired = _repair_gstin_candidate(m.group(0))
                    if repaired and not is_buyer_ctx:
                        repaired_candidates.append((idx, repaired))

    if strict_candidates:
        # Prefer seller (non-buyer) GSTIN, labeled near GSTIN, earliest in document
        strict_candidates.sort(key=lambda item: (item[3], not item[2], item[0]))
        _, gstin, has_label, _ = strict_candidates[0]
        if has_label:
            return gstin, {"level": "high", "reason": "Matched 15-char GSTIN near GSTIN label"}
        return gstin, {"level": "medium", "reason": "Matched 15-char GSTIN pattern in document"}

    if repaired_candidates:
        _, gstin = repaired_candidates[0]
        return gstin, {
            "level": "medium",
            "reason": "Matched GSTIN near label with OCR O/0 or I/1 normalization",
        }

    return None, {"level": "low", "reason": "No valid 15-character GSTIN found"}


def _clean_merchant_name(raw: str) -> str:
    text = _normalize_whitespace(raw)
    text = re.sub(r"^\s*M\s*/\s*S\.?\s+", "", text, flags=re.IGNORECASE)
    text = _TRAILING_META_SPLIT_RE.sub("", text).strip()

    for phrase in _MERCHANT_BOILERPLATE_PHRASES:
        text = re.sub(rf"(?<!\w){re.escape(phrase)}(?!\w)", " ", text, flags=re.IGNORECASE)

    text = re.sub(r"^[\s\-:|/*#.,]+|[\s\-:|/*#.,]+$", "", text)
    text = _normalize_whitespace(text)
    if not text:
        return ""

    letters = [ch for ch in text if ch.isalpha()]
    if len(letters) < 2:
        return ""

    if text.isupper() or text.islower():
        words = text.split(" ")
        formatted: list[str] = []
        for word in words:
            core = word.strip(".,&()/-")
            if core.upper() in _KNOWN_UPPER_TOKENS and len(core) <= 4:
                if core.upper() in {"PVT", "LTD"}:
                    formatted.append(word.capitalize())
                else:
                    formatted.append(word.upper())
            else:
                formatted.append(word.capitalize())
        text = " ".join(formatted)

    return text[:120]


def _extract_merchant_name(lines: list[_ParsedLine]) -> tuple[str, dict[str, str]]:
    if not lines:
        return "Unknown Merchant", {"level": "low", "reason": "No OCR text lines available"}

    top_limit = min(len(lines), 14)

    # Check explicit vendor labels first ("Sold By:", "Seller:", "Merchant:")
    for line in lines[: min(len(lines), 22)]:
        match = _MERCHANT_EXPLICIT_LABEL_RE.match(line.text)
        if match:
            candidate = _clean_merchant_name(match.group(1))
            if candidate and not _PHONE_LIKE_RE.search(candidate) and not _ADDRESS_LIKE_RE.search(candidate):
                return candidate, {"level": "high", "reason": "Extracted from explicit seller/merchant label"}

    for idx in range(top_limit):
        raw_line = lines[idx].text
        # If bbox merged two columns on header row, inspect left column segment too
        segments = [seg.strip() for seg in re.split(r"\s{3,}", raw_line) if seg.strip()]
        for seg in segments:
            if _RULE_ONLY_RE.match(seg):
                continue
            if _MERCHANT_SKIP_RE.match(seg):
                continue
            if _GSTIN_STRICT_RE.search(seg.upper()):
                continue
            if _PHONE_LIKE_RE.search(seg) and len(re.sub(r"[^A-Za-z]", "", seg)) < 6:
                continue
            if _ADDRESS_LIKE_RE.search(seg):
                continue
            if _PURE_NUMERIC_DATE_RE.match(seg):
                continue
            if "@" in seg and "." in seg:
                continue
            if re.search(r"(?:\d+\s*%|(?:Rs\.?|INR|₹|\$|€|£)\s*\d|\d+\.\d{2}\s*$)", seg, re.IGNORECASE):
                continue

            cleaned = _clean_merchant_name(seg)
            if not cleaned:
                continue
            # Reject lines that are mostly digits/punctuation
            alpha_count = sum(ch.isalpha() for ch in cleaned)
            digit_count = sum(ch.isdigit() for ch in cleaned)
            if alpha_count < 3 or digit_count > alpha_count:
                continue

            had_boilerplate = cleaned.lower() != _normalize_whitespace(seg).lower()
            conf_val = lines[idx].confidence
            if idx <= 3 and conf_val >= 0.7 and not had_boilerplate:
                return cleaned, {"level": "high", "reason": "Extracted from top header line"}
            return cleaned, {"level": "medium", "reason": "Extracted from upper invoice header after filtering boilerplate"}

    return "Unknown Merchant", {"level": "low", "reason": "No valid merchant header line detected"}


def _is_valid_invoice_no_token(token: str) -> bool:
    cleaned = token.strip(".,:;()[]{}")
    if len(cleaned) < 2 or len(cleaned) > 48:
        return False
    if cleaned.lower() in _INV_NO_STOPWORDS:
        return False
    if _PURE_NUMERIC_DATE_RE.match(cleaned):
        return False
    if _GSTIN_STRICT_RE.fullmatch(cleaned.upper()):
        return False
    if not any(ch.isdigit() for ch in cleaned):
        return False
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9/_.\-]*", cleaned):
        return False
    return True


def _extract_invoice_number(lines: list[_ParsedLine]) -> tuple[str | None, dict[str, str]]:
    for tier_conf, pattern in _INV_NO_TIERS:
        for idx, line in enumerate(lines):
            for match in pattern.finditer(line.text):
                token = match.group(1).strip(".,:;()[]{}")
                if _is_valid_invoice_no_token(token):
                    return token, {
                        "level": tier_conf,
                        "reason": "Matched invoice/bill number label",
                    }
            # Stacked header case: label at end of line, value on next line
            label_only = re.search(
                r"\b(?:INVOICE\s*(?:NO\.?|NUM(?:BER)?|#)|INV\.?\s*(?:NO\.?|#)|BILL\s*(?:NO\.?|#)|RECEIPT\s*(?:NO\.?|#)|ORDER\s*(?:ID|NO\.?)|DOC\s*(?:NO\.?|#))(?=\s*[:\-=#]|\s|$)\s*[:\-=#]*\s*$",
                line.text,
                re.IGNORECASE,
            )
            if label_only and idx + 1 < len(lines):
                next_tok = lines[idx + 1].text.split()[0].strip(".,:;()[]{}")
                if _is_valid_invoice_no_token(next_tok):
                    return next_tok, {
                        "level": "medium",
                        "reason": "Matched invoice number on line following label",
                    }

    return None, {"level": "low", "reason": "No invoice or receipt number detected"}


def _build_valid_date(year: int, month: int, day: int) -> date | None:
    max_year = max(date.today().year + 2, 2035)
    if year < 100:
        year = 2000 + year if year <= 49 else 1900 + year
    if year < 1995 or year > max_year:
        return None
    try:
        return date(year, month, day)
    except ValueError:
        return None


def _parse_date_from_text(text: str, *, prefer_day_first: bool) -> date | None:
    for kind, pattern in _DATE_TOKEN_PATTERNS:
        for match in pattern.finditer(text):
            if kind == "iso":
                parsed = _build_valid_date(int(match.group(1)), int(match.group(2)), int(match.group(3)))
                if parsed:
                    return parsed
            elif kind == "dmy_mon":
                month = _MONTH_MAP.get(match.group(2).lower())
                if month:
                    parsed = _build_valid_date(int(match.group(3)), month, int(match.group(1)))
                    if parsed:
                        return parsed
            elif kind == "mon_dmy":
                month = _MONTH_MAP.get(match.group(1).lower())
                if month:
                    parsed = _build_valid_date(int(match.group(3)), month, int(match.group(2)))
                    if parsed:
                        return parsed
            elif kind == "num_slash":
                a, b, year = int(match.group(1)), int(match.group(2)), int(match.group(3))
                if a > 12 >= b:
                    parsed = _build_valid_date(year, b, a)
                elif b > 12 >= a:
                    parsed = _build_valid_date(year, a, b)
                elif prefer_day_first:
                    parsed = _build_valid_date(year, b, a) or _build_valid_date(year, a, b)
                else:
                    parsed = _build_valid_date(year, a, b) or _build_valid_date(year, b, a)
                if parsed:
                    return parsed
    return None


def _extract_invoice_date(
    lines: list[_ParsedLine],
    currency: str,
    gstin: str | None,
    fallback_date: date | None,
) -> tuple[date, dict[str, str], bool]:
    prefer_day_first = not (currency == "USD" and gstin is None)

    # Pass 1: Primary invoice/bill/receipt date labels
    for idx, line in enumerate(lines):
        if _DATE_AVOID_LINE_RE.search(line.text) and not _DATE_PRIMARY_LABEL_RE.search(line.text):
            continue
        match = _DATE_PRIMARY_LABEL_RE.search(line.text)
        if match:
            tail = line.text[match.end() :]
            parsed = _parse_date_from_text(tail, prefer_day_first=prefer_day_first)
            if parsed is None and idx + 1 < len(lines):
                parsed = _parse_date_from_text(lines[idx + 1].text, prefer_day_first=prefer_day_first)
            if parsed is not None:
                return parsed, {"level": "high", "reason": "Matched labeled invoice date"}, False

    # Pass 2: Generic Date / Dt labels (excluding Due/Expiry/Mfg/etc.)
    for idx, line in enumerate(lines):
        if _DATE_AVOID_LINE_RE.search(line.text):
            continue
        match = _DATE_SECONDARY_LABEL_RE.search(line.text)
        if match:
            tail = line.text[match.end() :]
            parsed = _parse_date_from_text(tail, prefer_day_first=prefer_day_first)
            if parsed is None and idx + 1 < len(lines):
                parsed = _parse_date_from_text(lines[idx + 1].text, prefer_day_first=prefer_day_first)
            if parsed is not None:
                return parsed, {"level": "high", "reason": "Matched labeled date field"}, False

    # Pass 3: Unlabeled date anywhere (preferring upper half)
    for line in lines:
        if _DATE_AVOID_LINE_RE.search(line.text):
            continue
        parsed = _parse_date_from_text(line.text, prefer_day_first=prefer_day_first)
        if parsed is not None:
            return parsed, {"level": "medium", "reason": "Extracted unlabeled date from OCR text"}, False

    resolved_fallback = fallback_date if fallback_date is not None else date.today()
    return (
        resolved_fallback,
        {"level": "low", "reason": "Invoice date not found in OCR text; defaulted"},
        True,
    )


def _strip_rates_for_tax(segment: str) -> tuple[str, str | None]:
    """Remove percentage/rate expressions such as '@ 9%' or '2.5%' before extracting tax amounts."""
    rate_match = re.search(r"@?\s*(\d+(?:\.\d+)?)\s*%", segment)
    rate_key = rate_match.group(1) if rate_match else None
    cleaned = _RATE_TOKEN_RE.sub(" ", segment)
    return _normalize_whitespace(cleaned), rate_key


def _extract_tax_segment_amount(segment: str, next_line_text: str | None) -> tuple[float | None, str | None]:
    cleaned, rate_key = _strip_rates_for_tax(segment)
    # Guard against bare GST slab number when OCR dropped '%' and there is no amount after it
    amt = _pick_best_money(cleaned, prefer_last=True)
    if amt is not None:
        has_explicit_mark = bool(re.search(r"(?:Rs\.?|INR|₹|\$|€|£|\.|:|=)", cleaned, re.IGNORECASE))
        if not has_explicit_mark and rate_key is None and amt in _GST_SLAB_RATES:
            # Bare slab rate like "CGST 9" with no separator or decimal
            amt = None
    if amt is None and next_line_text:
        next_clean = _normalize_whitespace(next_line_text)
        if not _TAX_LABEL_RE.search(next_clean) and not _SUBTOTAL_LABEL_RE.search(next_clean):
            if re.fullmatch(r"(?:(?:Rs\.?|INR|₹|\$|€|£)\s*)?[0-9,]+(?:\.\d{1,2})?", next_clean, re.IGNORECASE):
                amt = _parse_money_str(re.sub(r"^(?:Rs\.?|INR|₹|\$|€|£)\s*", "", next_clean, flags=re.IGNORECASE))
    return amt, rate_key


def _classify_tax_label(label: str) -> tuple[str, bool]:
    """Map regex label to (bucket, is_summary_total)."""
    norm = re.sub(r"[\s.]+", " ", label.upper()).strip()
    is_summary = "TOTAL" in norm
    if "CGST" in norm or "C G S T" in norm or "CENTRAL GST" in norm:
        return "cgst", is_summary
    if "SGST" in norm or "S G S T" in norm or "STATE GST" in norm or "UTGST" in norm or "U T G S T" in norm:
        return "sgst", is_summary
    if "IGST" in norm or "I G S T" in norm or "INTEGRATED GST" in norm:
        return "igst", is_summary
    if any(tok in norm for tok in ("OTHER TAX", "CESS", "VAT", "SERVICE TAX", "SERVICE CHARGE", "SALES TAX")):
        return "other", is_summary
    return "generic", is_summary


def _aggregate_tax_hits(hits: list[tuple[float, str | None, bool]]) -> float:
    if not hits:
        return 0.0
    summary_vals = [amt for amt, _, is_summary in hits if is_summary]
    if summary_vals:
        return round(summary_vals[-1], 2)

    by_rate: dict[str, float] = {}
    unrated: list[float] = []
    for amt, rate_key, _ in hits:
        if rate_key is not None:
            by_rate[rate_key] = amt
        else:
            unrated.append(amt)

    if by_rate:
        # Distinct tax slab rates (e.g. 2.5% + 9%) sum cleanly
        return round(sum(by_rate.values()) + sum(unrated), 2)
    return round(unrated[-1], 2)


def _extract_taxes(
    lines: list[_ParsedLine],
) -> tuple[float, float, float, float, float, dict[str, str], float | None]:
    """Extract CGST, SGST, IGST, other tax, generic total tax, confidence, and explicit summary."""
    buckets: dict[str, list[tuple[float, str | None, bool]]] = {
        "cgst": [],
        "sgst": [],
        "igst": [],
        "other": [],
        "generic": [],
    }

    for idx, line in enumerate(lines):
        if _TAX_SKIP_LINE_RE.search(line.text) and not re.search(r"\b(?:CGST|SGST|IGST|UTGST)\b", line.text, re.IGNORECASE):
            continue

        matches = list(_TAX_LABEL_RE.finditer(line.text))
        if not matches:
            continue

        next_txt = lines[idx + 1].text if idx + 1 < len(lines) else None
        for m_idx, match in enumerate(matches):
            seg_end = matches[m_idx + 1].start() if m_idx + 1 < len(matches) else len(line.text)
            segment = line.text[match.end() : seg_end]
            # Stop segment before unrelated total/subtotal keywords on the same row
            stop_m = re.search(r"\b(?:GRAND\s+TOTAL|SUB\s*-?\s*TOTAL|TOTAL\s+AMOUNT|NET\s+PAYABLE)\b", segment, re.IGNORECASE)
            if stop_m:
                segment = segment[: stop_m.start()]
            # Avoid capturing taxable base before tax keyword if segment was blank and we look next line only for last match
            amt, rate_key = _extract_tax_segment_amount(
                segment,
                next_txt if m_idx == len(matches) - 1 else None,
            )
            if amt is None:
                continue
            bucket, is_summary = _classify_tax_label(match.group(1))
            buckets[bucket].append((amt, rate_key, is_summary))

    cgst = _aggregate_tax_hits(buckets["cgst"])
    sgst = _aggregate_tax_hits(buckets["sgst"])
    igst = _aggregate_tax_hits(buckets["igst"])
    explicit_other = _aggregate_tax_hits(buckets["other"])
    generic_tax = _aggregate_tax_hits(buckets["generic"]) if buckets["generic"] else None

    if cgst == 0.0 and sgst == 0.0 and igst == 0.0 and explicit_other == 0.0:
        if generic_tax is not None and generic_tax > 0.0:
            other_tax = round(generic_tax, 2)
            total_tax = other_tax
            conf = {"level": "medium", "reason": "Extracted generic GST/VAT/Tax into other_tax_amount"}
            return cgst, sgst, igst, other_tax, total_tax, conf, generic_tax
        return (
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            {"level": "low", "reason": "No GST or tax breakdown detected"},
            None,
        )

    other_tax = round(explicit_other, 2)
    total_tax = round(cgst + sgst + igst + other_tax, 2)
    parts = [name for name, val in (("CGST", cgst), ("SGST", sgst), ("IGST", igst), ("Other Tax", other_tax)) if val > 0]
    conf = {"level": "high", "reason": f"Extracted {', '.join(parts)} tax components"}
    return cgst, sgst, igst, other_tax, total_tax, conf, generic_tax


def _extract_amount_after_label(
    lines: list[_ParsedLine],
    idx: int,
    match: re.Match[str],
) -> float | None:
    tail = lines[idx].text[match.end() :]
    # Stop before another label on same row if any
    amt = _pick_best_money(tail, prefer_last=True)
    if amt is not None:
        return amt
    if idx + 1 < len(lines):
        nxt = lines[idx + 1].text.strip()
        if re.fullmatch(r"(?:(?:Rs\.?|INR|₹|\$|€|£)\s*)?[0-9,]+(?:\.\d{1,2})?", nxt, re.IGNORECASE):
            return _parse_money_str(re.sub(r"^(?:Rs\.?|INR|₹|\$|€|£)\s*", "", nxt, flags=re.IGNORECASE))
    return None


def _extract_subtotal_and_total(
    lines: list[_ParsedLine],
    total_tax: float,
) -> tuple[float, float, dict[str, str]]:
    subtotal_found: float | None = None
    for idx, line in enumerate(lines):
        m = _SUBTOTAL_LABEL_RE.search(line.text)
        if m:
            val = _extract_amount_after_label(lines, idx, m)
            if val is not None:
                subtotal_found = val

    total_found: float | None = None
    total_conf = {"level": "low", "reason": "Total amount could not be detected"}

    # Tier 1 & Tier 2 & Tier 3 scan (prefer bottom-most occurrence within highest matched tier)
    for tier_level, pattern, reason in (
        ("high", _TOTAL_TIER1_RE, "Matched primary invoice total label"),
        ("high", _TOTAL_TIER2_RE, "Matched payable/due total label"),
        ("medium", _TOTAL_TIER3_RE, "Matched generic Total label"),
    ):
        matches_in_tier: list[float] = []
        for idx, line in enumerate(lines):
            if pattern is _TOTAL_TIER3_RE and _TOTAL_DISQUALIFIER_RE.search(line.text):
                # Still check if a non-disqualified "Total" appears later on the same line
                stripped = _TOTAL_DISQUALIFIER_RE.sub(" ", line.text)
                m = pattern.search(stripped)
                if not m:
                    continue
                val = _pick_best_money(stripped[m.end() :], prefer_last=True)
            else:
                m = pattern.search(line.text)
                if not m:
                    continue
                val = _extract_amount_after_label(lines, idx, m)
            if val is not None and val > 0:
                matches_in_tier.append(val)
        if matches_in_tier:
            total_found = matches_in_tier[-1]
            total_conf = {"level": tier_level, "reason": reason}
            break

    # Fallback: largest plausible monetary amount in bottom half
    if total_found is None and lines:
        start_idx = 0 if len(lines) < 4 else len(lines) // 2
        plausible_marked: list[float] = []
        plausible_any: list[float] = []
        for line in lines[start_idx:]:
            if _FALLBACK_SKIP_RE.search(line.text) or _TOTAL_DISQUALIFIER_RE.search(line.text):
                continue
            cleaned_line = _RATE_TOKEN_RE.sub(" ", line.text)
            for val, is_marked in _extract_money_candidates(cleaned_line, allow_bare_6digit=False):
                if val <= 0:
                    continue
                if is_marked:
                    plausible_marked.append(val)
                elif val not in range(1990, 2040):
                    plausible_any.append(val)
        if plausible_marked:
            total_found = max(plausible_marked)
            total_conf = {
                "level": "medium",
                "reason": "Inferred from largest marked monetary amount in lower receipt",
            }
        elif plausible_any:
            total_found = max(plausible_any)
            total_conf = {
                "level": "low",
                "reason": "Inferred from largest numeric amount in lower receipt",
            }

    total_amount = round(total_found if total_found is not None else 0.0, 2)

    if subtotal_found is not None:
        subtotal = round(subtotal_found, 2)
    elif total_amount > total_tax and total_amount > 0:
        subtotal = round(total_amount - total_tax, 2)
    else:
        subtotal = 0.0

    return subtotal, total_amount, total_conf


def _peel_trailing_cells(text: str) -> tuple[str, list[tuple[float, bool, bool, bool]]]:
    """Peel trailing numeric/currency/percentage tokens from the right of an item row.

    Returns (remaining_description, [(value, is_pct, is_marked_money, has_curr), ...]) left-to-right.
    """
    cur = text.strip()
    cells: list[tuple[float, bool, bool, bool]] = []
    for _ in range(6):
        m = _TRAILING_CELL_RE.search(cur)
        if not m:
            break
        prefix = cur[: m.start()]
        # Must be separated from preceding word by whitespace or '='
        if prefix and not prefix[-1].isspace() and prefix[-1] != "=":
            break
        num_str = m.group("num")
        is_pct = bool(m.group("pct"))
        has_curr = bool(m.group("curr"))
        is_marked = bool(has_curr or "." in num_str or re.fullmatch(r"\d+,\d{2}", num_str))
        has_unit = bool(m.group("unit"))

        # Keep e.g. "2kg" or "500ml" inside description when it's the only numeric/unit size
        if has_unit and not cells:
            break

        val = _parse_money_str(num_str)
        if val is None:
            break

        cells.append((val, is_pct, is_marked, has_curr))
        cur = prefix.rstrip(" =|-\t")
        if not cur:
            break

    cells.reverse()
    return cur.strip(), cells


def _extract_line_items(lines: list[_ParsedLine]) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    start_idx = 0
    end_idx = len(lines)

    for idx, line in enumerate(lines):
        if _TABLE_HEADER_RE.search(line.text) or _ITEMS_DIVIDER_RE.match(line.text):
            start_idx = idx + 1
            break

    for idx in range(start_idx, len(lines)):
        if _ITEM_STOP_LINE_RE.match(lines[idx].text):
            end_idx = idx
            break

    for line in lines[start_idx:end_idx]:
        txt = line.text.strip()
        if not txt or _RULE_ONLY_RE.match(txt):
            continue
        if _TABLE_HEADER_RE.search(txt) or _ITEMS_DIVIDER_RE.match(txt):
            continue
        if _ITEM_SKIP_ANYWHERE_RE.search(txt):
            continue

        desc = ""
        qty = 1.0
        unit_price = 0.0
        tax_rate = 0.0
        total_price = 0.0

        # Format A: "2 x Latte 150.00 300.00"
        m_prefix = _ITEM_PREFIX_QTY_RE.match(txt)
        # Format B: "Tata Sampann Toor Dal 2kg x2 = Rs. 680.00"
        m_infix = _ITEM_INFIX_QTY_RE.match(txt)

        if m_infix:
            desc = re.sub(r"^\s*\d{1,3}[.)]\s+", "", m_infix.group(1)).strip()
            qty = float(m_infix.group(2))
            parsed_total = _parse_money_str(m_infix.group(3))
            if parsed_total is None or parsed_total <= 0 or qty <= 0:
                continue
            total_price = parsed_total
            unit_price = round(total_price / qty, 2)
        elif m_prefix:
            qty = float(m_prefix.group(1))
            rest = m_prefix.group(2).strip()
            desc, cells = _peel_trailing_cells(rest)
            pcts = [v for v, is_pct, _, _ in cells if is_pct]
            nums = [v for v, is_pct, _, _ in cells if not is_pct]
            if not nums or qty <= 0:
                continue
            if pcts:
                tax_rate = pcts[-1]
            total_price = nums[-1]
            if len(nums) >= 2:
                unit_price = nums[-2]
            else:
                unit_price = round(total_price / qty, 2)
        else:
            cleaned_txt = re.sub(r"^\s*\d{1,3}[.)]\s+", "", txt)
            desc, cells = _peel_trailing_cells(cleaned_txt)
            # Strip optional leading plain serial number if followed by description
            m_serial = re.match(r"^(\d{1,2})\s+([A-Za-z].*)$", desc)
            if m_serial and len(cells) >= 2:
                desc = m_serial.group(2).strip()

            pcts = [v for v, is_pct, _, _ in cells if is_pct]
            nums = [(v, is_marked, has_curr) for v, is_pct, is_marked, has_curr in cells if not is_pct]
            if not nums:
                continue
            if pcts:
                tax_rate = pcts[-1]

            # Filter out bare 6-digit PIN codes or single unmarked integers outside explicit table
            if len(nums) == 1:
                val, is_marked, _ = nums[0]
                if not is_marked and (start_idx == 0 or val >= 100000 or re.fullmatch(r"\d{6}", str(int(val)))):
                    continue
                total_price = val
                unit_price = val
            elif len(nums) == 2:
                v1, _, v1_curr = nums[0]
                v2, _, _ = nums[1]
                # Check if v1 is qty (must not carry currency prefix like "Rs.2") and v2 is total
                if not v1_curr and 0 < v1 <= 500 and v2 > 0:
                    qty = v1
                    total_price = v2
                    unit_price = round(total_price / qty, 2)
                else:
                    # Likely (unit_price, total_price) or OCR-split currency glitch
                    total_price = v2
                    unit_price = v2
            else:
                # 3+ trailing numeric columns: check (qty, unit_price, total_price) or (HSN, qty, unit_price, total_price)
                n_vals = [v for v, _, _ in nums]
                total_price = n_vals[-1]
                q_cand = n_vals[-3]
                u_cand = n_vals[-2]
                tol = max(0.05 * total_price, 1.0)
                if not nums[-3][2] and q_cand > 0 and (
                    abs(q_cand * u_cand - total_price) <= tol
                    or (tax_rate > 0 and abs(q_cand * u_cand * (1.0 + tax_rate / 100.0) - total_price) <= tol)
                ):
                    qty = q_cand
                    unit_price = u_cand
                elif not nums[-2][2] and n_vals[-2] > 0 and n_vals[-2] <= 500 and total_price > 0:
                    qty = n_vals[-2]
                    unit_price = round(total_price / qty, 2)
                elif not nums[-3][2] and 0 < n_vals[-3] <= 500 and nums[-2][2] and total_price > 0:
                    qty = n_vals[-3]
                    unit_price = round(total_price / qty, 2)
                else:
                    unit_price = total_price

        desc = re.sub(r"^[\s\-:|.]+|[\s\-:|.]+$", "", desc)
        if sum(ch.isalpha() for ch in desc) < 2 or total_price <= 0 or qty <= 0:
            continue

        items.append(
            {
                "description": desc[:500],
                "quantity": round(float(qty), 3),
                "unit_price": round(float(unit_price), 2),
                "tax_rate": round(float(tax_rate), 2),
                "total_price": round(float(total_price), 2),
                "sort_order": len(items),
            }
        )

    return items


# ---------------------------------------------------------------------------
# AI Field Merge & Reconciliation
# ---------------------------------------------------------------------------


def _coerce_nonneg_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        val = float(value)
        return round(val, 2) if math.isfinite(val) and val >= 0 else None
    if isinstance(value, str):
        cleaned = re.sub(r"(?:Rs\.?|INR|₹|\$|€|£)", "", value, flags=re.IGNORECASE).strip()
        return _parse_money_str(cleaned)
    return None


def _coerce_ai_date(value: Any, prefer_day_first: bool) -> date | None:
    if isinstance(value, date):
        return value
    if isinstance(value, str) and value.strip():
        return _parse_date_from_text(value.strip(), prefer_day_first=prefer_day_first)
    return None


def _merge_ai_fields(
    result: dict[str, Any],
    ai_fields: dict[str, Any],
    date_was_defaulted: bool,
) -> bool:
    """Merge valid non-empty AI extraction fields into result while keeping math sound."""
    confs = result["confidences"]

    ai_merchant = ai_fields.get("merchant_name")
    if isinstance(ai_merchant, str) and ai_merchant.strip():
        cleaned_merchant = _clean_merchant_name(ai_merchant)
        if cleaned_merchant and cleaned_merchant.lower() != "unknown merchant":
            if cleaned_merchant.lower() == result["merchant_name"].lower():
                confs["merchant_name"] = {"level": "high", "reason": "Confirmed by both OCR and AI"}
            else:
                result["merchant_name"] = cleaned_merchant
                confs["merchant_name"] = {"level": "high", "reason": "Extracted/enhanced via AI"}

    ai_inv_no = ai_fields.get("invoice_number")
    if isinstance(ai_inv_no, str) and _is_valid_invoice_no_token(ai_inv_no.strip()):
        tok = ai_inv_no.strip()
        if result["invoice_number"] and tok.lower() == result["invoice_number"].lower():
            confs["invoice_number"] = {"level": "high", "reason": "Confirmed by both OCR and AI"}
        else:
            result["invoice_number"] = tok
            confs["invoice_number"] = {"level": "high", "reason": "Extracted/verified via AI"}

    ai_curr = ai_fields.get("currency")
    if isinstance(ai_curr, str):
        curr_norm = ai_curr.strip().upper()
        if curr_norm in {"INR", "USD", "EUR", "GBP"} or (2 <= len(curr_norm) <= 8 and curr_norm.isalpha()):
            result["currency"] = curr_norm

    ai_gstin = ai_fields.get("gstin")
    if isinstance(ai_gstin, str) and ai_gstin.strip():
        repaired = _repair_gstin_candidate(ai_gstin.strip())
        if repaired:
            if result["gstin"] == repaired:
                confs["gstin"] = {"level": "high", "reason": "GSTIN confirmed by OCR and AI"}
            else:
                result["gstin"] = repaired
                confs["gstin"] = {"level": "high", "reason": "Validated 15-char GSTIN via AI"}

    prefer_day_first = not (result["currency"] == "USD" and result["gstin"] is None)
    ai_date = _coerce_ai_date(ai_fields.get("invoice_date"), prefer_day_first=prefer_day_first)
    if ai_date is not None:
        if not date_was_defaulted and ai_date == result["invoice_date"]:
            confs["invoice_date"] = {"level": "high", "reason": "Date confirmed by OCR and AI"}
        else:
            result["invoice_date"] = ai_date
            confs["invoice_date"] = {"level": "high", "reason": "Extracted/verified via AI"}
        date_was_defaulted = False

    # Numeric financial fields
    tax_keys = ("cgst_amount", "sgst_amount", "igst_amount", "other_tax_amount")
    ai_comp_vals = {k: _coerce_nonneg_float(ai_fields.get(k)) for k in tax_keys}
    ai_total_tax = _coerce_nonneg_float(ai_fields.get("total_tax"))
    has_positive_ai_comp = any(v is not None and v > 0 for v in ai_comp_vals.values())

    if has_positive_ai_comp:
        for k, val in ai_comp_vals.items():
            if val is not None:
                result[k] = val
    elif ai_total_tax is not None and ai_total_tax > 0:
        local_comp_sum = round(
            result["cgst_amount"] + result["sgst_amount"] + result["igst_amount"] + result["other_tax_amount"],
            2,
        )
        if local_comp_sum == 0.0 or abs(local_comp_sum - ai_total_tax) > 0.05:
            result["cgst_amount"] = 0.0
            result["sgst_amount"] = 0.0
            result["igst_amount"] = 0.0
            result["other_tax_amount"] = ai_total_tax

    component_sum = round(
        result["cgst_amount"] + result["sgst_amount"] + result["igst_amount"] + result["other_tax_amount"],
        2,
    )
    if component_sum > 0:
        result["total_tax"] = component_sum
        confs["total_tax"] = {"level": "high", "reason": "Reconciled tax components with AI extraction"}

    ai_total = _coerce_nonneg_float(ai_fields.get("total_amount"))
    if ai_total is not None and ai_total > 0:
        if abs(result["total_amount"] - ai_total) <= 0.05:
            confs["total_amount"] = {"level": "high", "reason": "Confirmed by both OCR and AI"}
        else:
            result["total_amount"] = ai_total
            confs["total_amount"] = {"level": "high", "reason": "Extracted/verified via AI"}

    ai_subtotal = _coerce_nonneg_float(ai_fields.get("subtotal"))
    if ai_subtotal is not None and ai_subtotal > 0:
        result["subtotal"] = ai_subtotal
    elif result["subtotal"] <= 0 and result["total_amount"] > result["total_tax"]:
        result["subtotal"] = round(result["total_amount"] - result["total_tax"], 2)

    ai_items = ai_fields.get("line_items")
    if isinstance(ai_items, list) and ai_items:
        normalized_items: list[dict[str, Any]] = []
        for entry in ai_items:
            if not isinstance(entry, dict):
                continue
            desc = _normalize_whitespace(str(entry.get("description") or ""))
            if not desc:
                continue
            qty = _coerce_nonneg_float(entry.get("quantity")) or 1.0
            if qty <= 0:
                qty = 1.0
            unit_p = _coerce_nonneg_float(entry.get("unit_price"))
            total_p = _coerce_nonneg_float(entry.get("total_price"))
            tax_r = _coerce_nonneg_float(entry.get("tax_rate")) or 0.0
            if total_p is None and unit_p is not None:
                total_p = round(qty * unit_p, 2)
            elif unit_p is None and total_p is not None:
                unit_p = round(total_p / qty, 2)
            elif total_p is None and unit_p is None:
                continue
            normalized_items.append(
                {
                    "description": desc[:500],
                    "quantity": round(float(qty), 3),
                    "unit_price": round(float(unit_p or 0.0), 2),
                    "tax_rate": round(float(tax_r), 2),
                    "total_price": round(float(total_p or 0.0), 2),
                    "sort_order": len(normalized_items),
                }
            )
        if normalized_items:
            result["line_items"] = normalized_items

    return date_was_defaulted


def _reconcile_and_warn(
    result: dict[str, Any],
    date_was_defaulted: bool,
    explicit_generic_tax: float | None,
) -> None:
    """Enforce exact tax summation, subtotal fallback, and user-facing sanity warnings."""
    result["cgst_amount"] = round(float(result["cgst_amount"]), 2)
    result["sgst_amount"] = round(float(result["sgst_amount"]), 2)
    result["igst_amount"] = round(float(result["igst_amount"]), 2)
    result["other_tax_amount"] = round(float(result["other_tax_amount"]), 2)
    result["total_tax"] = round(
        result["cgst_amount"] + result["sgst_amount"] + result["igst_amount"] + result["other_tax_amount"],
        2,
    )
    result["total_amount"] = round(float(result["total_amount"]), 2)
    result["subtotal"] = round(float(result["subtotal"]), 2)

    if result["subtotal"] <= 0 and result["total_amount"] > result["total_tax"] > 0:
        result["subtotal"] = round(result["total_amount"] - result["total_tax"], 2)
    elif result["subtotal"] <= 0 and result["total_amount"] > 0 and result["total_tax"] == 0:
        result["subtotal"] = result["total_amount"]

    warnings: list[str] = []
    if result["merchant_name"] == "Unknown Merchant":
        warnings.append("Merchant name could not be confidently detected.")
    if date_was_defaulted:
        warnings.append("Invoice date was not detected in OCR text and defaulted to fallback/today.")
    if result["total_amount"] <= 0:
        warnings.append("Total amount could not be detected or is zero; please verify manually.")
    elif abs((result["subtotal"] + result["total_tax"]) - result["total_amount"]) > 2.0:
        warnings.append(
            f"Subtotal ({result['subtotal']:.2f}) + Tax ({result['total_tax']:.2f}) "
            f"differs from Total ({result['total_amount']:.2f}) by more than 2.00."
        )
    if (
        explicit_generic_tax is not None
        and result["total_tax"] > 0
        and abs(explicit_generic_tax - result["total_tax"]) > 2.0
    ):
        warnings.append(
            f"Labeled total tax ({explicit_generic_tax:.2f}) differs from summed tax components ({result['total_tax']:.2f})."
        )

    result["warnings"] = warnings


# ---------------------------------------------------------------------------
# Public Entry Point
# ---------------------------------------------------------------------------


def parse_invoice(
    ocr_result: Any,
    default_currency: str = "INR",
    fallback_date: date | None = None,
) -> dict[str, Any]:
    """Parse OCR output into structured Indian GST invoice fields matching OcrDraftResponse."""
    lines, ai_fields = _reconstruct_lines(ocr_result)
    currency = _detect_currency(lines, default_currency=default_currency)
    gstin, gstin_conf = _extract_gstin(lines)
    merchant_name, merchant_conf = _extract_merchant_name(lines)
    invoice_number, inv_no_conf = _extract_invoice_number(lines)
    invoice_date, date_conf, date_was_defaulted = _extract_invoice_date(
        lines,
        currency=currency,
        gstin=gstin,
        fallback_date=fallback_date,
    )
    cgst, sgst, igst, other_tax, total_tax, tax_conf, explicit_generic_tax = _extract_taxes(lines)
    subtotal, total_amount, total_conf = _extract_subtotal_and_total(lines, total_tax=total_tax)
    line_items = _extract_line_items(lines)

    result: dict[str, Any] = {
        "merchant_name": merchant_name,
        "invoice_number": invoice_number,
        "invoice_date": invoice_date,
        "currency": currency,
        "subtotal": subtotal,
        "cgst_amount": cgst,
        "sgst_amount": sgst,
        "igst_amount": igst,
        "other_tax_amount": other_tax,
        "total_tax": total_tax,
        "total_amount": total_amount,
        "gstin": gstin,
        "line_items": line_items,
        "confidences": {
            "merchant_name": merchant_conf,
            "invoice_number": inv_no_conf,
            "invoice_date": date_conf,
            "total_amount": total_conf,
            "total_tax": tax_conf,
            "gstin": gstin_conf,
        },
        "warnings": [],
    }

    if ai_fields:
        date_was_defaulted = _merge_ai_fields(result, ai_fields, date_was_defaulted)

    _reconcile_and_warn(result, date_was_defaulted, explicit_generic_tax)
    return result
