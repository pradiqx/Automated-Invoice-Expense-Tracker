"""Excel (.xlsx) and PDF (.pdf) expense & GST tax report generators."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timezone
import io
import re
import unicodedata

from fpdf import FPDF
from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.worksheet import Worksheet

from backend.models import Expense, User

# ---------------------------------------------------------------------------
# Sanitization & Shared Formatting Helpers
# ---------------------------------------------------------------------------

_ILLEGAL_EXCEL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
_PDF_CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")

_UNICODE_PDF_REPLACEMENTS: dict[str, str] = {
    "₹": "Rs. ",
    "€": "EUR ",
    "£": "GBP ",
    "¥": "JPY ",
    "₩": "KRW ",
    "₽": "RUB ",
    "₺": "TRY ",
    "₫": "VND ",
    "₱": "PHP ",
    "฿": "THB ",
    "₴": "UAH ",
    "₦": "NGN ",
    "–": "-",
    "—": "-",
    "―": "-",
    "−": "-",
    "’": "'",
    "‘": "'",
    "‛": "'",
    "“": '"',
    "”": '"',
    "„": '"',
    "•": "-",
    "·": "-",
    "…": "...",
    "\u00a0": " ",
    "\u200b": "",
    "\ufeff": "",
}


def _sanitize_excel_str(value: str | None) -> str:
    """Strip illegal XML control characters so openpyxl never fails on OCR text."""
    if value is None:
        return ""
    return _ILLEGAL_EXCEL_CHARS_RE.sub("", str(value))


def _sanitize_pdf_text(value: str | None, *, single_line: bool = True) -> str:
    """Convert arbitrary Unicode text into Latin-1-safe text for core Helvetica font."""
    if value is None:
        return ""
    text = unicodedata.normalize("NFKC", str(value))
    for src, target in _UNICODE_PDF_REPLACEMENTS.items():
        if src in text:
            text = text.replace(src, target)
    text = _PDF_CONTROL_CHARS_RE.sub("", text)
    if single_line:
        text = text.replace("\r", " ").replace("\n", " ").replace("\t", " ")
        text = re.sub(r" {2,}", " ", text).strip()
    else:
        text = re.sub(r"[ \t]{2,}", " ", text)
    return text.encode("latin-1", errors="ignore").decode("latin-1")


def _format_date(value: date | datetime | str | None) -> str:
    """Format a date/datetime/string safely as ISO YYYY-MM-DD."""
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if value is None:
        return ""
    return str(value)


def _normalize_currency(code: str | None, fallback: str = "INR") -> str:
    """Normalize an ISO currency code and replace symbols if present."""
    raw = (code or fallback or "INR").strip()
    if raw == "₹":
        return "INR"
    if raw == "€":
        return "EUR"
    if raw == "£":
        return "GBP"
    if raw == "$":
        return "USD"
    cleaned = _sanitize_pdf_text(raw).upper()
    return cleaned or "INR"


def _format_money(amount: float) -> str:
    """Format a float amount with thousand separators and 2 decimals."""
    return f"{amount:,.2f}"


# ---------------------------------------------------------------------------
# Shared Report Aggregation
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _CurrencyKpi:
    currency: str
    count: int
    subtotal: float
    cgst: float
    sgst: float
    igst: float
    other_tax: float
    total_tax: float
    grand_total: float


@dataclass(frozen=True)
class _CategoryRow:
    category: str
    currency: str
    count: int
    subtotal: float
    total_tax: float
    total_amount: float
    share_pct: float


def _compute_report_aggregates(
    expenses: list[Expense],
    default_currency: str,
) -> tuple[list[_CurrencyKpi], list[_CategoryRow]]:
    """Aggregate currency-grouped GST KPIs and category totals from expenses."""
    norm_default = _normalize_currency(default_currency, "INR")

    if not expenses:
        return (
            [
                _CurrencyKpi(
                    currency=norm_default,
                    count=0,
                    subtotal=0.0,
                    cgst=0.0,
                    sgst=0.0,
                    igst=0.0,
                    other_tax=0.0,
                    total_tax=0.0,
                    grand_total=0.0,
                )
            ],
            [],
        )

    curr_acc: dict[str, list[float | int]] = defaultdict(lambda: [0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0])
    cat_acc: dict[tuple[str, str], list[float | int]] = defaultdict(lambda: [0, 0.0, 0.0, 0.0])

    for exp in expenses:
        curr = _normalize_currency(exp.currency, norm_default)
        cat_name = exp.category.name if exp.category is not None else "Uncategorized"

        subtotal = float(exp.subtotal or 0.0)
        cgst = float(exp.cgst_amount or 0.0)
        sgst = float(exp.sgst_amount or 0.0)
        igst = float(exp.igst_amount or 0.0)
        other_tax = float(exp.other_tax_amount or 0.0)
        total_tax = float(exp.total_tax or 0.0)
        total_amount = float(exp.total_amount or 0.0)

        c_bucket = curr_acc[curr]
        c_bucket[0] += 1
        c_bucket[1] += subtotal
        c_bucket[2] += cgst
        c_bucket[3] += sgst
        c_bucket[4] += igst
        c_bucket[5] += other_tax
        c_bucket[6] += total_tax
        c_bucket[7] += total_amount

        cat_bucket = cat_acc[(curr, cat_name)]
        cat_bucket[0] += 1
        cat_bucket[1] += subtotal
        cat_bucket[2] += total_tax
        cat_bucket[3] += total_amount

    ordered_currencies = sorted(
        curr_acc.keys(),
        key=lambda code: (0 if code == norm_default else 1, code),
    )

    kpis: list[_CurrencyKpi] = []
    curr_grand_totals: dict[str, float] = {}
    for curr in ordered_currencies:
        vals = curr_acc[curr]
        grand_total = round(float(vals[7]), 2)
        curr_grand_totals[curr] = grand_total
        kpis.append(
            _CurrencyKpi(
                currency=curr,
                count=int(vals[0]),
                subtotal=round(float(vals[1]), 2),
                cgst=round(float(vals[2]), 2),
                sgst=round(float(vals[3]), 2),
                igst=round(float(vals[4]), 2),
                other_tax=round(float(vals[5]), 2),
                total_tax=round(float(vals[6]), 2),
                grand_total=grand_total,
            )
        )

    curr_rank = {curr: idx for idx, curr in enumerate(ordered_currencies)}
    category_rows: list[_CategoryRow] = []
    for (curr, cat_name), vals in cat_acc.items():
        cat_total = round(float(vals[3]), 2)
        denom = curr_grand_totals.get(curr, 0.0)
        share_pct = round((cat_total / denom) * 100.0, 2) if denom > 0 else 0.0
        category_rows.append(
            _CategoryRow(
                category=cat_name,
                currency=curr,
                count=int(vals[0]),
                subtotal=round(float(vals[1]), 2),
                total_tax=round(float(vals[2]), 2),
                total_amount=cat_total,
                share_pct=share_pct,
            )
        )

    category_rows.sort(
        key=lambda item: (curr_rank.get(item.currency, 999), -item.total_amount, item.category.lower())
    )
    return kpis, category_rows


# ---------------------------------------------------------------------------
# Excel Report Builder (openpyxl)
# ---------------------------------------------------------------------------

_EXCEL_BANNER_FILL = PatternFill("solid", fgColor="312E81")
_EXCEL_HEADER_FILL = PatternFill("solid", fgColor="4338CA")
_EXCEL_SUBHEADER_FILL = PatternFill("solid", fgColor="E0E7FF")
_EXCEL_META_LABEL_FILL = PatternFill("solid", fgColor="EEF2FF")
_EXCEL_ZEBRA_FILL = PatternFill("solid", fgColor="F8FAFC")
_EXCEL_TOTAL_FILL = PatternFill("solid", fgColor="EEF2FF")

_EXCEL_BANNER_FONT = Font(name="Calibri", size=14, bold=True, color="FFFFFF")
_EXCEL_SECTION_FONT = Font(name="Calibri", size=11, bold=True, color="1E1B4B")
_EXCEL_HEADER_FONT = Font(name="Calibri", size=10, bold=True, color="FFFFFF")
_EXCEL_BOLD_FONT = Font(name="Calibri", size=10, bold=True, color="0F172A")
_EXCEL_BODY_FONT = Font(name="Calibri", size=10, bold=False, color="0F172A")
_EXCEL_MUTED_FONT = Font(name="Calibri", size=10, italic=True, color="64748B")

_THIN_SIDE = Side(style="thin", color="CBD5E1")
_INDIGO_SIDE = Side(style="medium", color="4338CA")
_DOUBLE_SIDE = Side(style="double", color="312E81")

_CELL_BORDER = Border(left=_THIN_SIDE, right=_THIN_SIDE, top=_THIN_SIDE, bottom=_THIN_SIDE)
_HEADER_BORDER = Border(left=_THIN_SIDE, right=_THIN_SIDE, top=_INDIGO_SIDE, bottom=_INDIGO_SIDE)
_TOTAL_BORDER = Border(left=_THIN_SIDE, right=_THIN_SIDE, top=_THIN_SIDE, bottom=_DOUBLE_SIDE)


def _set_excel_text(cell, value: str | None) -> None:
    """Write sanitized string to an openpyxl cell as literal text (never formula)."""
    cleaned = _sanitize_excel_str(value)
    cell.value = cleaned
    cell.data_type = "s"


def _style_header_row(ws: Worksheet, row_idx: int, headers: list[str]) -> None:
    """Populate and style a table header row with indigo fill and white bold font."""
    ws.row_dimensions[row_idx].height = 24
    for col_idx, title in enumerate(headers, start=1):
        cell = ws.cell(row=row_idx, column=col_idx)
        _set_excel_text(cell, title)
        cell.fill = _EXCEL_HEADER_FILL
        cell.font = _EXCEL_HEADER_FONT
        cell.border = _HEADER_BORDER
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)


def _autofit_columns(
    ws: Worksheet,
    *,
    min_width: int = 10,
    max_width: int = 44,
    col_max_overrides: dict[int, int] | None = None,
) -> None:
    """Auto-fit column widths while ignoring multi-column merged banner cells."""
    merged_multi_cells: set[tuple[int, int]] = set()
    for rng in ws.merged_cells.ranges:
        if rng.max_col > rng.min_col:
            for r in range(rng.min_row, rng.max_row + 1):
                for c in range(rng.min_col, rng.max_col + 1):
                    merged_multi_cells.add((r, c))

    for col_idx in range(1, ws.max_column + 1):
        max_len = 0
        for row_idx in range(1, ws.max_row + 1):
            if (row_idx, col_idx) in merged_multi_cells:
                continue
            val = ws.cell(row=row_idx, column=col_idx).value
            if val is None:
                continue
            if isinstance(val, (int, float)):
                display = f"{val:,.2f}" if isinstance(val, float) else str(val)
            else:
                lines = str(val).splitlines() or [""]
                display = max(lines, key=len)
            if len(display) > max_len:
                max_len = len(display)

        col_cap = (col_max_overrides or {}).get(col_idx, max_width)
        width = max(min_width, min(col_cap, max_len + 4))
        ws.column_dimensions[get_column_letter(col_idx)].width = width


def _build_excel_summary_sheet(
    ws: Worksheet,
    expenses: list[Expense],
    user: User,
    filters_desc: str,
    generated_ts: str,
    kpis: list[_CurrencyKpi],
    category_rows: list[_CategoryRow],
) -> None:
    """Populate Sheet 1 ('Summary & Tax') with metadata, KPIs, and category breakdown."""
    ws.views.sheetView[0].showGridLines = True

    ws.merge_cells("A1:I1")
    ws.row_dimensions[1].height = 30
    title_cell = ws.cell(row=1, column=1)
    _set_excel_text(title_cell, "Automated Invoice Expense Tracker - Summary & GST Tax Report")
    title_cell.fill = _EXCEL_BANNER_FILL
    title_cell.font = _EXCEL_BANNER_FONT
    title_cell.alignment = Alignment(horizontal="left", vertical="center", indent=1)

    user_name = getattr(user, "full_name", None) or "User"
    user_email = getattr(user, "email", None) or ""
    default_curr = _normalize_currency(getattr(user, "default_currency", "INR"), "INR")
    active_filters = (filters_desc or "").strip() or "All Expenses"

    meta_rows = [
        ("Prepared For", f"{user_name} ({user_email})" if user_email else user_name, "Generated (UTC)", generated_ts),
        ("Default Currency", default_curr, "Matching Expenses", str(len(expenses))),
        ("Active Filters", active_filters, "", ""),
    ]

    row_cursor = 3
    for idx, (lbl1, val1, lbl2, val2) in enumerate(meta_rows):
        ws.row_dimensions[row_cursor].height = 20
        c_lbl1 = ws.cell(row=row_cursor, column=1)
        _set_excel_text(c_lbl1, lbl1)
        c_lbl1.fill = _EXCEL_META_LABEL_FILL
        c_lbl1.font = _EXCEL_BOLD_FONT
        c_lbl1.border = _CELL_BORDER
        c_lbl1.alignment = Alignment(horizontal="left", vertical="center")

        if idx == 2:
            ws.merge_cells(start_row=row_cursor, start_column=2, end_row=row_cursor, end_column=9)
            c_val1 = ws.cell(row=row_cursor, column=2)
            _set_excel_text(c_val1, val1)
            c_val1.font = _EXCEL_BODY_FONT
            c_val1.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
            for c_i in range(2, 10):
                ws.cell(row=row_cursor, column=c_i).border = _CELL_BORDER
        else:
            ws.merge_cells(start_row=row_cursor, start_column=2, end_row=row_cursor, end_column=4)
            c_val1 = ws.cell(row=row_cursor, column=2)
            _set_excel_text(c_val1, val1)
            c_val1.font = _EXCEL_BODY_FONT
            c_val1.alignment = Alignment(horizontal="left", vertical="center")
            for c_i in range(2, 5):
                ws.cell(row=row_cursor, column=c_i).border = _CELL_BORDER

            c_lbl2 = ws.cell(row=row_cursor, column=5)
            _set_excel_text(c_lbl2, lbl2)
            c_lbl2.fill = _EXCEL_META_LABEL_FILL
            c_lbl2.font = _EXCEL_BOLD_FONT
            c_lbl2.border = _CELL_BORDER
            c_lbl2.alignment = Alignment(horizontal="left", vertical="center")

            ws.merge_cells(start_row=row_cursor, start_column=6, end_row=row_cursor, end_column=9)
            c_val2 = ws.cell(row=row_cursor, column=6)
            if lbl2 == "Matching Expenses":
                c_val2.value = int(val2)
                c_val2.number_format = "#,##0"
            else:
                _set_excel_text(c_val2, val2)
            c_val2.font = _EXCEL_BODY_FONT
            c_val2.alignment = Alignment(horizontal="left", vertical="center")
            for c_i in range(6, 10):
                ws.cell(row=row_cursor, column=c_i).border = _CELL_BORDER
        row_cursor += 1

    # Section 1: Currency-grouped KPIs
    row_cursor += 1
    ws.row_dimensions[row_cursor].height = 22
    sec1 = ws.cell(row=row_cursor, column=1)
    _set_excel_text(sec1, "Currency-Grouped KPIs & GST Summary")
    sec1.font = _EXCEL_SECTION_FONT
    row_cursor += 1

    kpi_headers = [
        "Currency",
        "Expense Count",
        "Subtotal",
        "CGST",
        "SGST",
        "IGST",
        "Other Tax",
        "Total Tax",
        "Grand Total",
    ]
    _style_header_row(ws, row_cursor, kpi_headers)
    row_cursor += 1

    for idx, kpi in enumerate(kpis):
        ws.row_dimensions[row_cursor].height = 20
        fill = _EXCEL_ZEBRA_FILL if idx % 2 == 1 else PatternFill(fill_type=None)
        row_vals = [
            kpi.currency,
            kpi.count,
            kpi.subtotal,
            kpi.cgst,
            kpi.sgst,
            kpi.igst,
            kpi.other_tax,
            kpi.total_tax,
            kpi.grand_total,
        ]
        for col_idx, val in enumerate(row_vals, start=1):
            cell = ws.cell(row=row_cursor, column=col_idx)
            if isinstance(val, str):
                _set_excel_text(cell, val)
                cell.alignment = Alignment(horizontal="center", vertical="center")
                cell.font = _EXCEL_BOLD_FONT
            else:
                cell.value = val
                cell.font = _EXCEL_BOLD_FONT if col_idx == 9 else _EXCEL_BODY_FONT
                cell.alignment = Alignment(horizontal="right", vertical="center")
                cell.number_format = "#,##0" if col_idx == 2 else "#,##0.00"
            if fill.fill_type:
                cell.fill = fill
            cell.border = _CELL_BORDER
        row_cursor += 1

    # Section 2: Category Breakdown
    row_cursor += 1
    ws.row_dimensions[row_cursor].height = 22
    sec2 = ws.cell(row=row_cursor, column=1)
    _set_excel_text(sec2, "Category Breakdown")
    sec2.font = _EXCEL_SECTION_FONT
    row_cursor += 1

    cat_headers = [
        "Category",
        "Currency",
        "Expense Count",
        "Subtotal",
        "Total Tax",
        "Total Amount",
        "Share (%)",
    ]
    _style_header_row(ws, row_cursor, cat_headers)
    row_cursor += 1

    if not category_rows:
        ws.row_dimensions[row_cursor].height = 20
        ws.merge_cells(start_row=row_cursor, start_column=1, end_row=row_cursor, end_column=7)
        empty_cell = ws.cell(row=row_cursor, column=1)
        _set_excel_text(empty_cell, "No expenses matched the selected filters.")
        empty_cell.font = _EXCEL_MUTED_FONT
        empty_cell.alignment = Alignment(horizontal="center", vertical="center")
        for c_i in range(1, 8):
            ws.cell(row=row_cursor, column=c_i).border = _CELL_BORDER
        row_cursor += 1
    else:
        for idx, cat_row in enumerate(category_rows):
            ws.row_dimensions[row_cursor].height = 20
            fill = _EXCEL_ZEBRA_FILL if idx % 2 == 1 else PatternFill(fill_type=None)
            row_vals = [
                cat_row.category,
                cat_row.currency,
                cat_row.count,
                cat_row.subtotal,
                cat_row.total_tax,
                cat_row.total_amount,
                cat_row.share_pct,
            ]
            for col_idx, val in enumerate(row_vals, start=1):
                cell = ws.cell(row=row_cursor, column=col_idx)
                if isinstance(val, str):
                    _set_excel_text(cell, val)
                    cell.font = _EXCEL_BODY_FONT
                    cell.alignment = Alignment(
                        horizontal="center" if col_idx == 2 else "left",
                        vertical="center",
                    )
                else:
                    cell.value = val
                    cell.font = _EXCEL_BODY_FONT
                    cell.alignment = Alignment(horizontal="right", vertical="center")
                    if col_idx == 3:
                        cell.number_format = "#,##0"
                    else:
                        cell.number_format = "#,##0.00"
                if fill.fill_type:
                    cell.fill = fill
                cell.border = _CELL_BORDER
            row_cursor += 1

        # Add clean totals footer per currency (or single total row if 1 currency)
        if len(kpis) == 1:
            kpi = kpis[0]
            ws.row_dimensions[row_cursor].height = 21
            tot_vals = [
                "Total",
                kpi.currency,
                kpi.count,
                kpi.subtotal,
                kpi.total_tax,
                kpi.grand_total,
                100.0 if kpi.grand_total > 0 else 0.0,
            ]
            for col_idx, val in enumerate(tot_vals, start=1):
                cell = ws.cell(row=row_cursor, column=col_idx)
                if isinstance(val, str):
                    _set_excel_text(cell, val)
                    cell.alignment = Alignment(
                        horizontal="center" if col_idx == 2 else "left",
                        vertical="center",
                    )
                else:
                    cell.value = val
                    cell.alignment = Alignment(horizontal="right", vertical="center")
                    cell.number_format = "#,##0" if col_idx == 3 else "#,##0.00"
                cell.fill = _EXCEL_TOTAL_FILL
                cell.font = _EXCEL_BOLD_FONT
                cell.border = _TOTAL_BORDER

    _autofit_columns(ws, min_width=13, max_width=34, col_max_overrides={1: 30})


def _build_excel_ledger_sheet(
    ws: Worksheet,
    expenses: list[Expense],
    kpis: list[_CurrencyKpi],
    default_currency: str,
) -> None:
    """Populate Sheet 2 ('Expenses Ledger') with frozen indigo header and totals row."""
    ws.views.sheetView[0].showGridLines = True
    headers = [
        "ID",
        "Date",
        "Merchant",
        "Invoice No",
        "Category",
        "Currency",
        "Subtotal",
        "CGST",
        "SGST",
        "IGST",
        "Other Tax",
        "Total Tax",
        "Total Amount",
        "GSTIN",
        "Payment Method",
        "OCR Source",
        "Notes",
    ]
    _style_header_row(ws, 1, headers)
    ws.freeze_panes = "A2"

    row_idx = 2
    for idx, exp in enumerate(expenses):
        ws.row_dimensions[row_idx].height = 20
        fill = _EXCEL_ZEBRA_FILL if idx % 2 == 1 else PatternFill(fill_type=None)

        cat_name = exp.category.name if exp.category is not None else "Uncategorized"
        curr = _normalize_currency(exp.currency, default_currency)
        values = [
            int(exp.id) if exp.id is not None else 0,
            _format_date(exp.invoice_date),
            exp.merchant_name or "",
            exp.invoice_number or "",
            cat_name,
            curr,
            round(float(exp.subtotal or 0.0), 2),
            round(float(exp.cgst_amount or 0.0), 2),
            round(float(exp.sgst_amount or 0.0), 2),
            round(float(exp.igst_amount or 0.0), 2),
            round(float(exp.other_tax_amount or 0.0), 2),
            round(float(exp.total_tax or 0.0), 2),
            round(float(exp.total_amount or 0.0), 2),
            exp.gstin or "",
            exp.payment_method or "",
            exp.ocr_source or "",
            exp.notes or "",
        ]

        for col_idx, val in enumerate(values, start=1):
            cell = ws.cell(row=row_idx, column=col_idx)
            if isinstance(val, str):
                _set_excel_text(cell, val)
                horiz = "center" if col_idx in {2, 6, 15, 16} else "left"
                cell.alignment = Alignment(
                    horizontal=horiz,
                    vertical="center",
                    wrap_text=col_idx in {3, 17},
                )
            else:
                cell.value = val
                if col_idx == 1:
                    cell.number_format = "0"
                    cell.alignment = Alignment(horizontal="center", vertical="center")
                else:
                    cell.number_format = "#,##0.00"
                    cell.alignment = Alignment(horizontal="right", vertical="center")
            cell.font = _EXCEL_BOLD_FONT if col_idx == 13 else _EXCEL_BODY_FONT
            if fill.fill_type:
                cell.fill = fill
            cell.border = _CELL_BORDER
        row_idx += 1

    # Summary totals row(s) at bottom (per currency so mixed currencies are never summed 1:1)
    for kpi in kpis:
        ws.row_dimensions[row_idx].height = 22
        total_row: list[str | float] = [
            "TOTAL",
            "",
            f"{kpi.count} expense(s)",
            "",
            "",
            kpi.currency,
            kpi.subtotal,
            kpi.cgst,
            kpi.sgst,
            kpi.igst,
            kpi.other_tax,
            kpi.total_tax,
            kpi.grand_total,
            "",
            "",
            "",
            "",
        ]
        for col_idx, val in enumerate(total_row, start=1):
            cell = ws.cell(row=row_idx, column=col_idx)
            if isinstance(val, str):
                _set_excel_text(cell, val)
                horiz = "center" if col_idx in {1, 6} else "left"
                cell.alignment = Alignment(horizontal=horiz, vertical="center")
            else:
                cell.value = val
                cell.number_format = "#,##0.00"
                cell.alignment = Alignment(horizontal="right", vertical="center")
            cell.fill = _EXCEL_TOTAL_FILL
            cell.font = _EXCEL_BOLD_FONT
            cell.border = _TOTAL_BORDER
        row_idx += 1

    _autofit_columns(
        ws,
        min_width=10,
        max_width=36,
        col_max_overrides={1: 10, 2: 14, 3: 34, 6: 11, 14: 20, 17: 42},
    )


def _build_excel_line_items_sheet(ws: Worksheet, expenses: list[Expense]) -> None:
    """Populate Sheet 3 ('Line Items') with flattened invoice line items."""
    ws.views.sheetView[0].showGridLines = True
    headers = [
        "Expense ID",
        "Date",
        "Merchant",
        "Description",
        "Quantity",
        "Unit Price",
        "Tax Rate (%)",
        "Total Price",
    ]
    _style_header_row(ws, 1, headers)
    ws.freeze_panes = "A2"

    row_idx = 2
    for exp in expenses:
        items = sorted(
            exp.line_items or [],
            key=lambda li: (int(li.sort_order or 0), int(li.id or 0)),
        )
        inv_date_str = _format_date(exp.invoice_date)
        merchant_str = exp.merchant_name or ""
        exp_id = int(exp.id) if exp.id is not None else 0

        for item in items:
            ws.row_dimensions[row_idx].height = 20
            fill = _EXCEL_ZEBRA_FILL if (row_idx % 2 == 1) else PatternFill(fill_type=None)
            values = [
                exp_id,
                inv_date_str,
                merchant_str,
                item.description or "",
                round(float(item.quantity or 0.0), 4),
                round(float(item.unit_price or 0.0), 2),
                round(float(item.tax_rate or 0.0), 2),
                round(float(item.total_price or 0.0), 2),
            ]
            for col_idx, val in enumerate(values, start=1):
                cell = ws.cell(row=row_idx, column=col_idx)
                if isinstance(val, str):
                    _set_excel_text(cell, val)
                    cell.alignment = Alignment(
                        horizontal="center" if col_idx == 2 else "left",
                        vertical="center",
                        wrap_text=col_idx in {3, 4},
                    )
                else:
                    cell.value = val
                    cell.alignment = Alignment(
                        horizontal="center" if col_idx == 1 else "right",
                        vertical="center",
                    )
                    if col_idx == 1:
                        cell.number_format = "0"
                    elif col_idx == 5:
                        cell.number_format = "#,##0.##"
                    else:
                        cell.number_format = "#,##0.00"
                cell.font = _EXCEL_BOLD_FONT if col_idx == 8 else _EXCEL_BODY_FONT
                if fill.fill_type:
                    cell.fill = fill
                cell.border = _CELL_BORDER
            row_idx += 1

    _autofit_columns(
        ws,
        min_width=12,
        max_width=44,
        col_max_overrides={1: 12, 2: 14, 3: 32, 4: 46},
    )


def build_excel_report(
    expenses: list[Expense],
    user: User,
    filters_desc: str = "All Expenses",
) -> bytes:
    """Build a styled 3-sheet .xlsx workbook covering summary, ledger, and line items."""
    generated_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    default_curr = _normalize_currency(getattr(user, "default_currency", "INR"), "INR")
    kpis, category_rows = _compute_report_aggregates(expenses, default_curr)

    wb = Workbook()
    ws_summary = wb.active
    ws_summary.title = "Summary & Tax"
    ws_ledger = wb.create_sheet(title="Expenses Ledger")
    ws_items = wb.create_sheet(title="Line Items")

    _build_excel_summary_sheet(
        ws_summary,
        expenses,
        user,
        filters_desc,
        generated_ts,
        kpis,
        category_rows,
    )
    _build_excel_ledger_sheet(ws_ledger, expenses, kpis, default_curr)
    _build_excel_line_items_sheet(ws_items, expenses)

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# PDF Report Builder (fpdf2)
# ---------------------------------------------------------------------------

_PDF_MARGIN_X = 12.0
_PDF_PRINT_W = 297.0 - 2 * _PDF_MARGIN_X  # 273.0 mm in A4 Landscape


@dataclass(frozen=True)
class _PdfCol:
    header: str
    width: float
    align: str = "L"
    max_lines: int = 1


class _ReportPDF(FPDF):
    """A4 Landscape PDF canvas with styled banner header and Page X of Y footer."""

    def __init__(self, generated_ts: str, filters_desc: str) -> None:
        super().__init__(orientation="L", unit="mm", format="A4")
        self.generated_ts = _sanitize_pdf_text(generated_ts)
        self.filters_desc = _sanitize_pdf_text(filters_desc) or "All Expenses"
        self.set_margins(_PDF_MARGIN_X, 12.0, _PDF_MARGIN_X)
        self.set_auto_page_break(auto=True, margin=16.0)
        self.alias_nb_pages()

    def header(self) -> None:
        if self.page_no() == 1:
            self.set_fill_color(49, 46, 129)  # #312E81
            self.rect(_PDF_MARGIN_X, 10.0, _PDF_PRINT_W, 18.0, style="F")

            self.set_xy(_PDF_MARGIN_X + 4.0, 12.2)
            self.set_font("Helvetica", style="B", size=14)
            self.set_text_color(255, 255, 255)
            self.cell(165.0, 6.5, "Expense & GST Tax Report")

            self.set_xy(_PDF_MARGIN_X + 4.0, 19.2)
            self.set_font("Helvetica", size=8.5)
            self.set_text_color(199, 210, 254)
            self.cell(165.0, 5.0, "Automated Invoice Expense Tracker")

            self.set_xy(_PDF_MARGIN_X + 170.0, 14.5)
            self.set_font("Helvetica", size=8.5)
            self.set_text_color(255, 255, 255)
            self.cell(_PDF_PRINT_W - 174.0, 5.5, f"Generated: {self.generated_ts}", align="R")

            self.set_xy(_PDF_MARGIN_X, 32.0)
        else:
            self.set_fill_color(238, 242, 255)  # #EEF2FF
            self.rect(_PDF_MARGIN_X, 10.0, _PDF_PRINT_W, 8.5, style="F")
            self.set_fill_color(67, 56, 202)  # #4338CA
            self.rect(_PDF_MARGIN_X, 10.0, 2.5, 8.5, style="F")

            self.set_xy(_PDF_MARGIN_X + 5.0, 11.6)
            self.set_font("Helvetica", style="B", size=9)
            self.set_text_color(30, 27, 75)
            self.cell(95.0, 5.0, "Expense & GST Tax Report (Continued)")

            self.set_xy(_PDF_MARGIN_X + 102.0, 11.6)
            self.set_font("Helvetica", size=8)
            self.set_text_color(71, 85, 105)
            short_filter = _truncate_to_width(self, f"Filters: {self.filters_desc}", _PDF_PRINT_W - 105.0)
            self.cell(_PDF_PRINT_W - 105.0, 5.0, short_filter, align="R")

            self.set_xy(_PDF_MARGIN_X, 22.0)

    def footer(self) -> None:
        self.set_y(-12.5)
        self.set_draw_color(203, 213, 225)
        self.line(_PDF_MARGIN_X, self.get_y(), _PDF_MARGIN_X + _PDF_PRINT_W, self.get_y())
        self.set_y(-10.5)
        self.set_font("Helvetica", size=7.5)
        self.set_text_color(100, 116, 139)
        self.set_x(_PDF_MARGIN_X)
        self.cell(160.0, 5.0, "Automated Invoice Expense Tracker | GST & Expense Export", align="L")
        self.cell(_PDF_PRINT_W - 160.0, 5.0, f"Page {self.page_no()} of {{nb}}", align="R")


def _truncate_to_width(pdf: FPDF, text: str, max_w: float) -> str:
    """Truncate sanitized text with ellipsis so it never exceeds max_w mm."""
    if max_w <= 2.0 or not text:
        return ""
    if pdf.get_string_width(text) <= max_w:
        return text
    ellipsis = "..."
    avail = max_w - pdf.get_string_width(ellipsis)
    if avail <= 0:
        return ellipsis
    trimmed = text
    while trimmed and pdf.get_string_width(trimmed) > avail:
        trimmed = trimmed[:-1]
    return f"{trimmed.rstrip()}{ellipsis}" if trimmed else ellipsis


def _wrap_cell_lines(
    pdf: FPDF,
    text: str,
    col_w: float,
    pad_x: float,
    line_h: float,
    max_lines: int,
) -> list[str]:
    """Wrap text into <= max_lines fitting col_w, truncating overflow cleanly."""
    clean = _sanitize_pdf_text(text, single_line=True)
    if not clean:
        return [""]
    text_w = max(4.0, col_w - 2 * pad_x)
    if max_lines <= 1:
        return [_truncate_to_width(pdf, clean, text_w)]

    lines = list(pdf.multi_cell(text_w, line_h, clean, dry_run=True, output="LINES"))
    if not lines:
        return [""]
    if len(lines) <= max_lines:
        return lines
    kept = lines[:max_lines]
    kept[-1] = _truncate_to_width(pdf, f"{kept[-1].rstrip()} ...", text_w)
    return kept


def _draw_section_heading(pdf: _ReportPDF, title: str, min_content_h: float = 20.0) -> None:
    """Draw a styled section heading, breaking early so it never orphans at page bottom."""
    if pdf.get_y() + 8.0 + min_content_h > pdf.page_break_trigger:
        pdf.add_page()
    pdf.set_font("Helvetica", style="B", size=10.5)
    pdf.set_text_color(30, 27, 75)
    pdf.set_x(_PDF_MARGIN_X)
    pdf.cell(_PDF_PRINT_W, 6.5, _sanitize_pdf_text(title), new_x="LMARGIN", new_y="NEXT")
    pdf.ln(0.8)


def _draw_table_header(pdf: _ReportPDF, cols: tuple[_PdfCol, ...], row_h: float = 7.2) -> None:
    """Draw an indigo table header row."""
    pdf.set_font("Helvetica", style="B", size=8)
    pdf.set_fill_color(67, 56, 202)  # #4338CA
    pdf.set_text_color(255, 255, 255)
    pdf.set_draw_color(55, 48, 163)

    x = _PDF_MARGIN_X
    y = pdf.get_y()
    for col in cols:
        pdf.rect(x, y, col.width, row_h, style="DF")
        pdf.set_xy(x + 1.5, y + (row_h - 4.0) / 2.0)
        label = _truncate_to_width(pdf, _sanitize_pdf_text(col.header), col.width - 3.0)
        pdf.cell(col.width - 3.0, 4.0, label, align=col.align, new_x="RIGHT", new_y="TOP")
        x += col.width
    pdf.set_xy(_PDF_MARGIN_X, y + row_h)


def _draw_table_row(
    pdf: _ReportPDF,
    cols: tuple[_PdfCol, ...],
    values: list[str],
    *,
    bold: bool = False,
    fill_rgb: tuple[int, int, int] | None = None,
    border_rgb: tuple[int, int, int] = (203, 213, 225),
    font_size: float = 8.0,
    line_h: float = 3.9,
    pad_x: float = 1.6,
    pad_y: float = 1.4,
    repeat_header_on_break: bool = True,
) -> None:
    """Render a wrapped table row with uniform borders and automatic page-break header repeat."""
    pdf.set_font("Helvetica", style="B" if bold else "", size=font_size)
    wrapped: list[list[str]] = [
        _wrap_cell_lines(pdf, val, col.width, pad_x, line_h, col.max_lines)
        for col, val in zip(cols, values)
    ]
    max_lines = max((len(lines) for lines in wrapped), default=1)
    row_h = max(6.2, max_lines * line_h + 2.0 * pad_y)

    if pdf.get_y() + row_h > pdf.page_break_trigger:
        pdf.add_page()
        if repeat_header_on_break:
            _draw_table_header(pdf, cols)
            pdf.set_font("Helvetica", style="B" if bold else "", size=font_size)

    y = pdf.get_y()
    x = _PDF_MARGIN_X
    pdf.set_draw_color(*border_rgb)
    pdf.set_text_color(15, 23, 42)
    if fill_rgb is not None:
        pdf.set_fill_color(*fill_rgb)

    for col, cell_lines in zip(cols, wrapped):
        pdf.rect(x, y, col.width, row_h, style="DF" if fill_rgb is not None else "D")
        text_w = max(2.0, col.width - 2.0 * pad_x)
        start_y = y + (row_h - len(cell_lines) * line_h) / 2.0
        for idx, line_txt in enumerate(cell_lines):
            pdf.set_xy(x + pad_x, start_y + idx * line_h)
            pdf.cell(text_w, line_h, line_txt, align=col.align, new_x="RIGHT", new_y="TOP")
        x += col.width

    pdf.set_xy(_PDF_MARGIN_X, y + row_h)


def _draw_full_width_message_row(pdf: _ReportPDF, message: str) -> None:
    """Render a muted full-width informational row inside a table."""
    row_h = 7.0
    if pdf.get_y() + row_h > pdf.page_break_trigger:
        pdf.add_page()
    y = pdf.get_y()
    pdf.set_draw_color(203, 213, 225)
    pdf.set_fill_color(248, 250, 252)
    pdf.rect(_PDF_MARGIN_X, y, _PDF_PRINT_W, row_h, style="DF")
    pdf.set_font("Helvetica", style="I", size=8.5)
    pdf.set_text_color(100, 116, 139)
    pdf.set_xy(_PDF_MARGIN_X + 2.0, y + 1.5)
    pdf.cell(_PDF_PRINT_W - 4.0, 4.0, _sanitize_pdf_text(message), align="C")
    pdf.set_xy(_PDF_MARGIN_X, y + row_h)


def _draw_pdf_summary_card(
    pdf: _ReportPDF,
    user: User,
    filters_desc: str,
    expense_count: int,
    default_curr: str,
) -> None:
    """Draw the User + Active Filters summary card below the Page 1 banner."""
    user_name = _sanitize_pdf_text(getattr(user, "full_name", None) or "User")
    user_email = _sanitize_pdf_text(getattr(user, "email", None) or "")
    prepared_for = f"{user_name} ({user_email})" if user_email else user_name
    safe_filters = _sanitize_pdf_text(filters_desc) or "All Expenses"

    pdf.set_font("Helvetica", size=8.5)
    filter_lines = _wrap_cell_lines(pdf, safe_filters, _PDF_PRINT_W - 34.0, 0.0, 4.2, 3)

    card_h = 12.5 + max(1, len(filter_lines)) * 4.2
    y = pdf.get_y()

    pdf.set_fill_color(248, 250, 252)
    pdf.set_draw_color(203, 213, 225)
    pdf.rect(_PDF_MARGIN_X, y, _PDF_PRINT_W, card_h, style="DF")

    # Line 1: Prepared For | Default Currency | Total Records
    pdf.set_xy(_PDF_MARGIN_X + 3.5, y + 2.5)
    pdf.set_font("Helvetica", style="B", size=8.5)
    pdf.set_text_color(51, 65, 85)
    pdf.cell(26.0, 4.5, "Prepared For:")
    pdf.set_font("Helvetica", size=8.5)
    pdf.set_text_color(15, 23, 42)
    pdf.cell(125.0, 4.5, _truncate_to_width(pdf, prepared_for, 123.0))

    pdf.set_font("Helvetica", style="B", size=8.5)
    pdf.set_text_color(51, 65, 85)
    pdf.cell(30.0, 4.5, "Default Currency:")
    pdf.set_font("Helvetica", size=8.5)
    pdf.set_text_color(15, 23, 42)
    pdf.cell(22.0, 4.5, default_curr)

    pdf.set_font("Helvetica", style="B", size=8.5)
    pdf.set_text_color(51, 65, 85)
    pdf.cell(28.0, 4.5, "Total Records:")
    pdf.set_font("Helvetica", style="B", size=8.5)
    pdf.set_text_color(49, 46, 129)
    pdf.cell(30.0, 4.5, str(expense_count))

    # Line 2+: Active Filters
    pdf.set_xy(_PDF_MARGIN_X + 3.5, y + 8.5)
    pdf.set_font("Helvetica", style="B", size=8.5)
    pdf.set_text_color(51, 65, 85)
    pdf.cell(26.0, 4.2, "Active Filters:")
    pdf.set_font("Helvetica", size=8.5)
    pdf.set_text_color(15, 23, 42)
    for idx, fline in enumerate(filter_lines):
        pdf.set_xy(_PDF_MARGIN_X + 29.5, y + 8.5 + idx * 4.2)
        pdf.cell(_PDF_PRINT_W - 34.0, 4.2, fline)

    pdf.set_xy(_PDF_MARGIN_X, y + card_h + 4.5)


def build_pdf_report(
    expenses: list[Expense],
    user: User,
    filters_desc: str = "All Expenses",
) -> bytes:
    """Build a styled A4 Landscape PDF report using fpdf2 core Helvetica font."""
    generated_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    default_curr = _normalize_currency(getattr(user, "default_currency", "INR"), "INR")
    kpis, category_rows = _compute_report_aggregates(expenses, default_curr)

    pdf = _ReportPDF(generated_ts=generated_ts, filters_desc=filters_desc)
    pdf.add_page()

    # 1. User + Filter summary
    _draw_pdf_summary_card(pdf, user, filters_desc, len(expenses), default_curr)

    # 2. Currency-grouped KPI & GST tax summary section
    _draw_section_heading(pdf, "Currency & GST Tax Summary", min_content_h=16.0)
    kpi_cols = (
        _PdfCol("Currency", 22.0, "C"),
        _PdfCol("Invoices", 20.0, "R"),
        _PdfCol("Subtotal", 33.0, "R"),
        _PdfCol("CGST", 31.0, "R"),
        _PdfCol("SGST", 31.0, "R"),
        _PdfCol("IGST", 31.0, "R"),
        _PdfCol("Other Tax", 31.0, "R"),
        _PdfCol("Total Tax", 35.0, "R"),
        _PdfCol("Grand Total", 39.0, "R"),
    )
    _draw_table_header(pdf, kpi_cols)
    for idx, kpi in enumerate(kpis):
        _draw_table_row(
            pdf,
            kpi_cols,
            [
                kpi.currency,
                f"{kpi.count:,}",
                _format_money(kpi.subtotal),
                _format_money(kpi.cgst),
                _format_money(kpi.sgst),
                _format_money(kpi.igst),
                _format_money(kpi.other_tax),
                _format_money(kpi.total_tax),
                _format_money(kpi.grand_total),
            ],
            bold=True,
            fill_rgb=(248, 250, 252) if idx % 2 == 1 else (255, 255, 255),
        )
    pdf.ln(4.5)

    # 3. Category Totals Table
    _draw_section_heading(pdf, "Category Breakdown", min_content_h=18.0)
    cat_cols = (
        _PdfCol("Category", 85.0, "L", max_lines=2),
        _PdfCol("Currency", 25.0, "C"),
        _PdfCol("Count", 23.0, "R"),
        _PdfCol("Subtotal", 38.0, "R"),
        _PdfCol("Total Tax", 36.0, "R"),
        _PdfCol("Total Amount", 40.0, "R"),
        _PdfCol("Share (%)", 26.0, "R"),
    )
    _draw_table_header(pdf, cat_cols)
    if not category_rows:
        _draw_full_width_message_row(pdf, "No category totals available for the selected filters.")
    else:
        for idx, cat in enumerate(category_rows):
            _draw_table_row(
                pdf,
                cat_cols,
                [
                    cat.category,
                    cat.currency,
                    f"{cat.count:,}",
                    _format_money(cat.subtotal),
                    _format_money(cat.total_tax),
                    _format_money(cat.total_amount),
                    f"{cat.share_pct:.2f}%",
                ],
                fill_rgb=(248, 250, 252) if idx % 2 == 1 else (255, 255, 255),
            )
        if len(kpis) == 1:
            only_kpi = kpis[0]
            _draw_table_row(
                pdf,
                cat_cols,
                [
                    "Total",
                    only_kpi.currency,
                    f"{only_kpi.count:,}",
                    _format_money(only_kpi.subtotal),
                    _format_money(only_kpi.total_tax),
                    _format_money(only_kpi.grand_total),
                    "100.00%" if only_kpi.grand_total > 0 else "0.00%",
                ],
                bold=True,
                fill_rgb=(238, 242, 255),
            )
    pdf.ln(4.5)

    # 4. Itemized Expenses Table
    _draw_section_heading(pdf, "Itemized Expenses", min_content_h=20.0)
    exp_cols = (
        _PdfCol("ID", 12.0, "C"),
        _PdfCol("Date", 21.0, "C"),
        _PdfCol("Merchant", 50.0, "L", max_lines=3),
        _PdfCol("Invoice No", 26.0, "L", max_lines=2),
        _PdfCol("Category", 28.0, "L", max_lines=2),
        _PdfCol("GSTIN", 30.0, "L"),
        _PdfCol("Payment", 21.0, "C", max_lines=2),
        _PdfCol("Curr", 12.0, "C"),
        _PdfCol("Subtotal", 24.0, "R"),
        _PdfCol("Total Tax", 23.0, "R"),
        _PdfCol("Total", 26.0, "R"),
    )
    _draw_table_header(pdf, exp_cols)

    if not expenses:
        _draw_full_width_message_row(pdf, "No expenses matched the active filters.")
    else:
        for idx, exp in enumerate(expenses):
            cat_name = exp.category.name if exp.category is not None else "Uncategorized"
            curr = _normalize_currency(exp.currency, default_curr)
            _draw_table_row(
                pdf,
                exp_cols,
                [
                    str(exp.id if exp.id is not None else ""),
                    _format_date(exp.invoice_date),
                    exp.merchant_name or "",
                    exp.invoice_number or "-",
                    cat_name,
                    exp.gstin or "-",
                    exp.payment_method or "-",
                    curr,
                    _format_money(float(exp.subtotal or 0.0)),
                    _format_money(float(exp.total_tax or 0.0)),
                    _format_money(float(exp.total_amount or 0.0)),
                ],
                fill_rgb=(248, 250, 252) if idx % 2 == 1 else (255, 255, 255),
                font_size=7.8,
                line_h=3.7,
            )

        for kpi in kpis:
            _draw_table_row(
                pdf,
                exp_cols,
                [
                    "TOTAL",
                    "",
                    f"{kpi.count} expense(s)",
                    "",
                    "",
                    "",
                    "",
                    kpi.currency,
                    _format_money(kpi.subtotal),
                    _format_money(kpi.total_tax),
                    _format_money(kpi.grand_total),
                ],
                bold=True,
                fill_rgb=(238, 242, 255),
                font_size=8.0,
            )

    return bytes(pdf.output())
