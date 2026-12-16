"""Idempotent demo account seeder with realistic Indian invoices, PNG receipts, budgets, and alerts."""

from __future__ import annotations

import calendar
import io
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.config import ensure_directories, settings
from backend.models import Alert, Budget, Category, Expense, ExpenseLineItem, User
from backend.services.auth import hash_password, seed_default_categories
from backend.services.storage import save_upload_file

DEMO_EMAIL = "demo@invoicetracker.local"
DEMO_FULL_NAME = "Aarav Demo"
DEMO_PASSWORD = "Demo@1234"
DEMO_CURRENCY = "INR"


@dataclass(frozen=True)
class _SeedLine:
    description: str
    quantity: float
    unit_price: float
    tax_rate: float


@dataclass(frozen=True)
class _SeedExpenseSpec:
    merchant: str
    category_name: str
    invoice_number: str
    month_offset: int
    slot_or_day: int
    subtotal: float
    cgst: float
    sgst: float
    igst: float
    other_tax: float
    total_amount: float
    gstin: str
    payment_method: str
    notes: str
    lines: tuple[_SeedLine, ...]


def _load_mono_font(size: int, bold: bool = False) -> ImageFont.ImageFont | ImageFont.FreeTypeFont:
    """Load a crisp monospace TrueType font with cross-platform Pillow fallbacks."""
    candidates = (
        [
            "C:/Windows/Fonts/consolab.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf",
        ]
        if bold
        else [
            "C:/Windows/Fonts/consola.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
        ]
    )
    for font_path in candidates:
        if Path(font_path).exists():
            try:
                return ImageFont.truetype(font_path, size=size)
            except OSError:
                continue
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def _format_inr(amount: float) -> str:
    return f"Rs. {amount:,.2f}"


def _generate_sample_receipt_png(
    merchant: str,
    inv_no: str,
    inv_date: str,
    lines: list[tuple[str, float, float]],
    subtotal: float,
    cgst: float,
    sgst: float,
    total: float,
    gstin: str,
    *,
    igst: float = 0.0,
    other_tax: float = 0.0,
) -> bytes:
    """Render a crisp, realistic Indian thermal/tax receipt PNG image in memory."""
    width = 560
    pad_x = 28
    content_w = width - 2 * pad_x

    font_title = _load_mono_font(20, bold=True)
    font_sub = _load_mono_font(13, bold=True)
    font_body = _load_mono_font(13, bold=False)
    font_small = _load_mono_font(12, bold=False)
    font_total = _load_mono_font(16, bold=True)

    sum_mul = sum(qty * price for _, qty, price in lines)
    sum_raw = sum(price for _, _, price in lines)
    price_is_line_total = (
        any(qty != 1 for _, qty, _ in lines)
        and abs(sum_raw - subtotal) < abs(sum_mul - subtotal)
    )

    tax_rows: list[tuple[str, float]] = []
    if cgst > 0:
        tax_rows.append(("CGST", cgst))
    if sgst > 0:
        tax_rows.append(("SGST", sgst))
    if igst > 0:
        tax_rows.append(("IGST", igst))
    if other_tax > 0:
        tax_rows.append(("Other Tax / Duty", other_tax))

    header_h = 155
    table_header_h = 34
    row_h = 26
    summary_h = 92 + len(tax_rows) * 24
    footer_h = 72
    height = header_h + table_header_h + max(len(lines), 1) * row_h + summary_h + footer_h

    paper_bg = (252, 251, 247)
    ink_dark = (22, 24, 29)
    ink_muted = (92, 98, 110)
    rule_color = (180, 184, 192)
    accent_bg = (242, 244, 248)

    image = Image.new("RGB", (width, height), paper_bg)
    draw = ImageDraw.Draw(image)

    draw.rectangle([(8, 8), (width - 9, height - 9)], outline=(224, 226, 232), width=1)
    draw.rectangle([(pad_x - 8, 18), (width - pad_x + 8, 86)], fill=accent_bg)

    def _draw_centered(y_pos: int, text: str, font: ImageFont.ImageFont | ImageFont.FreeTypeFont, fill: tuple[int, int, int]) -> None:
        bbox = draw.textbbox((0, 0), text, font=font)
        text_w = bbox[2] - bbox[0]
        x_pos = max(pad_x, (width - text_w) // 2)
        draw.text((x_pos, y_pos), text, font=font, fill=fill)

    def _draw_lr(
        y_pos: int,
        left_text: str,
        right_text: str,
        font: ImageFont.ImageFont | ImageFont.FreeTypeFont,
        fill: tuple[int, int, int] = ink_dark,
    ) -> None:
        draw.text((pad_x, y_pos), left_text, font=font, fill=fill)
        bbox = draw.textbbox((0, 0), right_text, font=font)
        text_w = bbox[2] - bbox[0]
        draw.text((width - pad_x - text_w, y_pos), right_text, font=font, fill=fill)

    def _draw_dashed_rule(y_pos: int) -> None:
        dash_len = 8
        gap_len = 5
        x_cur = pad_x
        while x_cur < width - pad_x:
            x_end = min(x_cur + dash_len, width - pad_x)
            draw.line([(x_cur, y_pos), (x_end, y_pos)], fill=rule_color, width=1)
            x_cur += dash_len + gap_len

    y = 26
    _draw_centered(y, merchant.upper()[:34], font_title, ink_dark)
    y += 28
    _draw_centered(y, "TAX INVOICE / RETAIL RECEIPT", font_small, ink_muted)
    y += 38

    if gstin:
        _draw_lr(y, "GSTIN:", gstin, font_small, ink_muted)
        y += 20
    _draw_lr(y, "Invoice No:", inv_no, font_body, ink_dark)
    y += 21
    _draw_lr(y, "Invoice Date:", inv_date, font_body, ink_dark)
    y += 24
    _draw_dashed_rule(y)
    y += 10

    draw.text((pad_x, y), "ITEM", font=font_sub, fill=ink_dark)
    draw.text((pad_x + int(content_w * 0.60), y), "QTY", font=font_sub, fill=ink_dark)
    amt_hdr = "AMOUNT"
    amt_w = draw.textbbox((0, 0), amt_hdr, font=font_sub)[2]
    draw.text((width - pad_x - amt_w, y), amt_hdr, font=font_sub, fill=ink_dark)
    y += 22
    _draw_dashed_rule(y)
    y += 10

    for desc, qty, price in lines:
        line_amount = price if price_is_line_total else qty * price
        clean_desc = desc.strip()
        if len(clean_desc) > 28:
            clean_desc = clean_desc[:25] + "..."
        qty_str = str(int(qty)) if float(qty).is_integer() else f"{qty:.2f}"
        draw.text((pad_x, y), clean_desc, font=font_body, fill=ink_dark)
        draw.text((pad_x + int(content_w * 0.61), y), qty_str, font=font_body, fill=ink_muted)
        amt_txt = _format_inr(line_amount)
        bbox = draw.textbbox((0, 0), amt_txt, font=font_body)
        draw.text((width - pad_x - (bbox[2] - bbox[0]), y), amt_txt, font=font_body, fill=ink_dark)
        y += row_h

    y += 6
    _draw_dashed_rule(y)
    y += 14

    _draw_lr(y, "Subtotal", _format_inr(subtotal), font_body, ink_dark)
    y += 24
    for tax_label, tax_val in tax_rows:
        _draw_lr(y, tax_label, _format_inr(tax_val), font_body, ink_muted)
        y += 24

    y += 4
    draw.line([(pad_x, y), (width - pad_x, y)], fill=ink_dark, width=2)
    y += 12
    _draw_lr(y, "TOTAL AMOUNT", _format_inr(total), font_total, ink_dark)
    y += 30
    _draw_dashed_rule(y)
    y += 16

    _draw_centered(y, "Thank you for your business!", font_sub, ink_dark)
    y += 20
    _draw_centered(y, "Computer Generated GST Tax Invoice", font_small, ink_muted)

    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def _shift_month(year: int, month: int, delta_months: int) -> tuple[int, int]:
    total_months = year * 12 + (month - 1) + delta_months
    new_year, zero_based_month = divmod(total_months, 12)
    return new_year, zero_based_month + 1


def _clamp_month_day(year: int, month: int, day: int) -> date:
    last_day = calendar.monthrange(year, month)[1]
    return date(year, month, min(max(1, day), last_day))


def _resolve_expense_date(today: date, month_offset: int, slot_or_day: int, current_month_slots: int) -> date:
    if month_offset == 0:
        month_start = today.replace(day=1)
        days_elapsed = (today - month_start).days
        if current_month_slots <= 1 or days_elapsed == 0:
            return month_start + timedelta(days=days_elapsed)
        day_offset = round(slot_or_day * days_elapsed / (current_month_slots - 1))
        return month_start + timedelta(days=min(day_offset, days_elapsed))

    year, month = _shift_month(today.year, today.month, month_offset)
    return _clamp_month_day(year, month, slot_or_day)


def _build_raw_ocr_text(spec: _SeedExpenseSpec, inv_date_str: str) -> str:
    rows = [
        spec.merchant.upper(),
        "TAX INVOICE",
        f"GSTIN: {spec.gstin}",
        f"Invoice No: {spec.invoice_number}",
        f"Date: {inv_date_str}",
        "--- ITEMS ---",
    ]
    for line in spec.lines:
        line_sub = line.quantity * line.unit_price
        rows.append(f"{line.description} x{line.quantity:g} = Rs. {line_sub:,.2f}")
    rows.append(f"Subtotal: Rs. {spec.subtotal:,.2f}")
    if spec.cgst > 0:
        rows.append(f"CGST: Rs. {spec.cgst:,.2f}")
    if spec.sgst > 0:
        rows.append(f"SGST: Rs. {spec.sgst:,.2f}")
    if spec.igst > 0:
        rows.append(f"IGST: Rs. {spec.igst:,.2f}")
    if spec.other_tax > 0:
        rows.append(f"Other Tax: Rs. {spec.other_tax:,.2f}")
    rows.append(f"Total Amount: Rs. {spec.total_amount:,.2f}")
    return "\n".join(rows)


def _demo_expense_specs() -> list[_SeedExpenseSpec]:
    return [
        # Current month (9 expenses spanning month_start..today)
        _SeedExpenseSpec(
            merchant="DMart Ready",
            category_name="Groceries",
            invoice_number="DM-BLR-24091",
            month_offset=0,
            slot_or_day=0,
            subtotal=2800.00,
            cgst=70.00,
            sgst=70.00,
            igst=0.00,
            other_tax=0.00,
            total_amount=2940.00,
            gstin="27AABCA8921K1Z4",
            payment_method="UPI",
            notes="Monthly pantry staples & dairy restock",
            lines=(
                _SeedLine("Aashirvaad Select Atta 10kg", 1.0, 480.00, 5.0),
                _SeedLine("Fortune Sunlite Oil 5L", 1.0, 720.00, 5.0),
                _SeedLine("Tata Sampann Toor Dal 2kg", 2.0, 340.00, 5.0),
                _SeedLine("Amul Taaza Dairy Pack", 4.0, 130.00, 5.0),
                _SeedLine("Fresh Vegetables Basket", 1.0, 400.00, 5.0),
            ),
        ),
        _SeedExpenseSpec(
            merchant="Uber India",
            category_name="Travel & Fuel",
            invoice_number="UBR-9981204",
            month_offset=0,
            slot_or_day=1,
            subtotal=720.00,
            cgst=18.00,
            sgst=18.00,
            igst=0.00,
            other_tax=0.00,
            total_amount=756.00,
            gstin="29AABCU9603R1ZM",
            payment_method="UPI",
            notes="Airport transfer and city commute rides",
            lines=(
                _SeedLine("Uber Premier Airport Drop", 1.0, 520.00, 5.0),
                _SeedLine("Uber Auto City Commute", 2.0, 100.00, 5.0),
            ),
        ),
        _SeedExpenseSpec(
            merchant="Swiggy",
            category_name="Dining & Food",
            invoice_number="SWG-4410928",
            month_offset=0,
            slot_or_day=2,
            subtotal=1100.00,
            cgst=27.50,
            sgst=27.50,
            igst=0.00,
            other_tax=0.00,
            total_amount=1155.00,
            gstin="29AAFCB7707D1Z2",
            payment_method="UPI",
            notes="Team lunch delivery order",
            lines=(
                _SeedLine("Paneer Tikka Biryani Bowl", 2.0, 360.00, 5.0),
                _SeedLine("Masala Chaas & Dessert", 2.0, 140.00, 5.0),
                _SeedLine("Packaging & Delivery Fee", 1.0, 100.00, 5.0),
            ),
        ),
        _SeedExpenseSpec(
            merchant="JioFiber Postpaid",
            category_name="Bills & Utilities",
            invoice_number="JIO-FB-782190",
            month_offset=0,
            slot_or_day=3,
            subtotal=999.00,
            cgst=89.91,
            sgst=89.91,
            igst=0.00,
            other_tax=0.00,
            total_amount=1178.82,
            gstin="27AABCR1718E1Z9",
            payment_method="NetBanking",
            notes="150 Mbps home broadband bill",
            lines=(
                _SeedLine("JioFiber 150Mbps Monthly Plan", 1.0, 999.00, 18.0),
            ),
        ),
        _SeedExpenseSpec(
            merchant="BigBasket",
            category_name="Groceries",
            invoice_number="BB-IND-615430",
            month_offset=0,
            slot_or_day=4,
            subtotal=1240.00,
            cgst=31.00,
            sgst=31.00,
            igst=0.00,
            other_tax=0.00,
            total_amount=1302.00,
            gstin="29AAACS4428K1Z1",
            payment_method="Credit Card",
            notes="Fresh fruits, filter coffee & organic groceries",
            lines=(
                _SeedLine("Alphonso Mangoes 2kg", 1.0, 560.00, 5.0),
                _SeedLine("Davidoff Rich Aroma Coffee", 1.0, 480.00, 5.0),
                _SeedLine("Cold Pressed Sesame Oil", 1.0, 200.00, 5.0),
            ),
        ),
        _SeedExpenseSpec(
            merchant="Apollo Pharmacy",
            category_name="Healthcare",
            invoice_number="APL-3389012",
            month_offset=0,
            slot_or_day=5,
            subtotal=1400.00,
            cgst=84.00,
            sgst=84.00,
            igst=0.00,
            other_tax=0.00,
            total_amount=1568.00,
            gstin="33AAACA5443N1Z8",
            payment_method="Debit Card",
            notes="Supplements and glucometer test strips",
            lines=(
                _SeedLine("Vitamin D3 & Multivitamin", 2.0, 220.00, 12.0),
                _SeedLine("Accu-Chek Test Strips 50s", 1.0, 960.00, 12.0),
            ),
        ),
        _SeedExpenseSpec(
            merchant="Zomato",
            category_name="Dining & Food",
            invoice_number="ZMT-8820145",
            month_offset=0,
            slot_or_day=6,
            subtotal=1600.00,
            cgst=40.00,
            sgst=40.00,
            igst=0.00,
            other_tax=0.00,
            total_amount=1680.00,
            gstin="07AABCM6368C1Z3",
            payment_method="UPI",
            notes="Weekend family dinner order",
            lines=(
                _SeedLine("Butter Chicken & Naan Combo", 2.0, 540.00, 5.0),
                _SeedLine("Hyderabadi Dum Biryani", 1.0, 520.00, 5.0),
            ),
        ),
        _SeedExpenseSpec(
            merchant="Amazon India",
            category_name="Shopping",
            invoice_number="AMZ-IN-4049281",
            month_offset=0,
            slot_or_day=7,
            subtotal=4400.00,
            cgst=0.00,
            sgst=0.00,
            igst=792.00,
            other_tax=0.00,
            total_amount=5192.00,
            gstin="29AAMCA5432F1Z6",
            payment_method="Credit Card",
            notes="Workspace peripherals (interstate IGST invoice)",
            lines=(
                _SeedLine("Logitech MX Master 3S Mouse", 1.0, 3200.00, 18.0),
                _SeedLine("Anker 65W USB-C GaN Charger", 1.0, 1200.00, 18.0),
            ),
        ),
        _SeedExpenseSpec(
            merchant="Blue Tokai Coffee",
            category_name="Dining & Food",
            invoice_number="BTK-109452",
            month_offset=0,
            slot_or_day=8,
            subtotal=640.00,
            cgst=16.00,
            sgst=16.00,
            igst=0.00,
            other_tax=0.00,
            total_amount=672.00,
            gstin="07AAFCB9231L1Z4",
            payment_method="UPI",
            notes="Coffee meeting & breakfast",
            lines=(
                _SeedLine("Iced Pour Over & Cortado", 2.0, 210.00, 5.0),
                _SeedLine("Sourdough Avocado Toast", 1.0, 220.00, 5.0),
            ),
        ),
        # Previous month (m-1: 3 expenses)
        _SeedExpenseSpec(
            merchant="Shell Fuel Station",
            category_name="Travel & Fuel",
            invoice_number="SHL-772103",
            month_offset=-1,
            slot_or_day=6,
            subtotal=2450.00,
            cgst=22.50,
            sgst=22.50,
            igst=0.00,
            other_tax=0.00,
            total_amount=2495.00,
            gstin="29AAACS7890P1Z5",
            payment_method="Credit Card",
            notes="Full tank petrol refill & fuel additive",
            lines=(
                _SeedLine("Shell V-Power Petrol (20L)", 20.0, 110.00, 0.0),
                _SeedLine("Shell Engine System Additive", 1.0, 250.00, 18.0),
            ),
        ),
        _SeedExpenseSpec(
            merchant="BESCOM Electricity",
            category_name="Bills & Utilities",
            invoice_number="BSC-5508912",
            month_offset=-1,
            slot_or_day=14,
            subtotal=2150.00,
            cgst=0.00,
            sgst=0.00,
            igst=0.00,
            other_tax=107.50,
            total_amount=2257.50,
            gstin="29AAACB1414M1Z1",
            payment_method="NetBanking",
            notes="Monthly residential electricity bill",
            lines=(
                _SeedLine("Domestic Energy Charges 310kWh", 1.0, 1950.00, 0.0),
                _SeedLine("Fixed Demand & Meter Fee", 1.0, 200.00, 0.0),
            ),
        ),
        _SeedExpenseSpec(
            merchant="BookMyShow",
            category_name="Entertainment",
            invoice_number="BMS-6612094",
            month_offset=-1,
            slot_or_day=22,
            subtotal=1100.00,
            cgst=99.00,
            sgst=99.00,
            igst=0.00,
            other_tax=0.00,
            total_amount=1298.00,
            gstin="27AABCB3421H1Z7",
            payment_method="UPI",
            notes="Weekend IMAX movie tickets",
            lines=(
                _SeedLine("IMAX 2D Movie Tickets", 2.0, 480.00, 18.0),
                _SeedLine("Online Convenience Fee", 1.0, 140.00, 18.0),
            ),
        ),
        # Two months ago (m-2: 3 expenses)
        _SeedExpenseSpec(
            merchant="Croma Retail",
            category_name="Shopping",
            invoice_number="CRM-309184",
            month_offset=-2,
            slot_or_day=8,
            subtotal=5500.00,
            cgst=495.00,
            sgst=495.00,
            igst=0.00,
            other_tax=0.00,
            total_amount=6490.00,
            gstin="27AAACI6572D1Z2",
            payment_method="Credit Card",
            notes="Noise-cancelling headphones for study/work",
            lines=(
                _SeedLine("Sony WH-CH720N Headphones", 1.0, 5500.00, 18.0),
            ),
        ),
        _SeedExpenseSpec(
            merchant="Crossword Bookstores",
            category_name="Office & Education",
            invoice_number="CRW-118204",
            month_offset=-2,
            slot_or_day=16,
            subtotal=1450.00,
            cgst=30.00,
            sgst=30.00,
            igst=0.00,
            other_tax=0.00,
            total_amount=1510.00,
            gstin="27AAACC2233K1Z8",
            payment_method="Debit Card",
            notes="Technical reference book & stationery",
            lines=(
                _SeedLine("Designing Data-Intensive Apps", 1.0, 950.00, 0.0),
                _SeedLine("Hardcover Notebook & Pen Set", 1.0, 500.00, 12.0),
            ),
        ),
        _SeedExpenseSpec(
            merchant="Urban Company",
            category_name="Other",
            invoice_number="UC-904512",
            month_offset=-2,
            slot_or_day=24,
            subtotal=800.00,
            cgst=72.00,
            sgst=72.00,
            igst=0.00,
            other_tax=0.00,
            total_amount=944.00,
            gstin="07AADCU8911E1Z0",
            payment_method="UPI",
            notes="Home AC maintenance & deep cleaning",
            lines=(
                _SeedLine("Split AC Foam Jet Service", 1.0, 800.00, 18.0),
            ),
        ),
    ]


def seed_demo_user(db: Session) -> User:
    """Create or return the idempotent demo account with sample invoices, budgets, and alerts."""
    ensure_directories(settings)

    existing_user = db.scalar(select(User).where(User.email == DEMO_EMAIL))
    if existing_user is not None:
        has_expense = db.scalar(
            select(Expense.id).where(Expense.user_id == existing_user.id).limit(1)
        )
        if has_expense is not None:
            return existing_user
        user = existing_user
    else:
        user = User(
            full_name=DEMO_FULL_NAME,
            email=DEMO_EMAIL,
            password_hash=hash_password(DEMO_PASSWORD),
            default_currency=DEMO_CURRENCY,
            is_demo=True,
        )
        db.add(user)
        db.flush()

    existing_categories = db.scalars(
        select(Category).where(Category.user_id == user.id)
    ).all()
    if not existing_categories:
        existing_categories = seed_default_categories(db, user.id)

    cat_by_name = {cat.name: cat for cat in existing_categories}

    today = date.today()
    specs = _demo_expense_specs()
    current_month_slots = sum(1 for spec in specs if spec.month_offset == 0)

    current_month_total = 0.0
    groceries_month_total = 0.0
    dining_month_total = 0.0

    for spec in specs:
        inv_date = _resolve_expense_date(today, spec.month_offset, spec.slot_or_day, current_month_slots)
        inv_date_str = inv_date.isoformat()

        png_lines = [(line.description, line.quantity, line.unit_price) for line in spec.lines]
        png_bytes = _generate_sample_receipt_png(
            merchant=spec.merchant,
            inv_no=spec.invoice_number,
            inv_date=inv_date_str,
            lines=png_lines,
            subtotal=spec.subtotal,
            cgst=spec.cgst,
            sgst=spec.sgst,
            total=spec.total_amount,
            gstin=spec.gstin,
            igst=spec.igst,
            other_tax=spec.other_tax,
        )
        safe_slug = "".join(ch.lower() if ch.isalnum() else "_" for ch in spec.merchant).strip("_")
        orig_filename = f"{safe_slug}_{spec.invoice_number.lower()}.png"
        rel_file_path, rel_preview_path, file_hash = save_upload_file(user.id, orig_filename, png_bytes)

        category = cat_by_name.get(spec.category_name)
        total_tax = round(spec.cgst + spec.sgst + spec.igst + spec.other_tax, 2)

        expense = Expense(
            user_id=user.id,
            category_id=category.id if category else None,
            merchant_name=spec.merchant,
            invoice_number=spec.invoice_number,
            invoice_date=inv_date,
            currency=DEMO_CURRENCY,
            subtotal=spec.subtotal,
            cgst_amount=spec.cgst,
            sgst_amount=spec.sgst,
            igst_amount=spec.igst,
            other_tax_amount=spec.other_tax,
            total_tax=total_tax,
            total_amount=spec.total_amount,
            gstin=spec.gstin,
            payment_method=spec.payment_method,
            notes=spec.notes,
            file_path=rel_file_path,
            preview_path=rel_preview_path,
            original_filename=orig_filename,
            file_hash=file_hash,
            raw_ocr_text=_build_raw_ocr_text(spec, inv_date_str),
            ocr_source="demo",
            duplicate_override=False,
        )
        for idx, line in enumerate(spec.lines):
            line_total = round(line.quantity * line.unit_price * (1.0 + line.tax_rate / 100.0), 2)
            expense.line_items.append(
                ExpenseLineItem(
                    description=line.description,
                    quantity=line.quantity,
                    unit_price=line.unit_price,
                    tax_rate=line.tax_rate,
                    total_price=line_total,
                    sort_order=idx,
                )
            )
        db.add(expense)

        if spec.month_offset == 0:
            current_month_total = round(current_month_total + spec.total_amount, 2)
            if spec.category_name == "Groceries":
                groceries_month_total = round(groceries_month_total + spec.total_amount, 2)
            elif spec.category_name == "Dining & Food":
                dining_month_total = round(dining_month_total + spec.total_amount, 2)

    month_key = today.strftime("%Y-%m")
    groceries_cat = cat_by_name.get("Groceries")
    dining_cat = cat_by_name.get("Dining & Food")

    budget_configs: list[tuple[int | None, str, float, int, float]] = [
        (None, "Overall Monthly Budget", 25000.0, 80, current_month_total),
    ]
    if groceries_cat is not None:
        budget_configs.append((groceries_cat.id, "Groceries", 5000.0, 80, groceries_month_total))
    if dining_cat is not None:
        budget_configs.append((dining_cat.id, "Dining & Food", 3000.0, 80, dining_month_total))

    for cat_id, label, limit_amount, warning_pct, spent in budget_configs:
        if cat_id is None:
            existing_budget = db.scalar(
                select(Budget).where(
                    Budget.user_id == user.id,
                    Budget.category_id.is_(None),
                    Budget.month_key == month_key,
                )
            )
        else:
            existing_budget = db.scalar(
                select(Budget).where(
                    Budget.user_id == user.id,
                    Budget.category_id == cat_id,
                    Budget.month_key == month_key,
                )
            )

        if existing_budget is None:
            budget = Budget(
                user_id=user.id,
                category_id=cat_id,
                month_key=month_key,
                amount_limit=limit_amount,
                warning_pct=warning_pct,
            )
            db.add(budget)
            db.flush()
        else:
            budget = existing_budget

        pct_used = round((spent / limit_amount) * 100.0, 1) if limit_amount > 0 else 0.0
        if spent >= limit_amount > 0:
            db.add(
                Alert(
                    user_id=user.id,
                    budget_id=budget.id,
                    month_key=month_key,
                    level="exceeded",
                    title=f"{label} budget exceeded ({pct_used:.1f}%)",
                    message=(
                        f"{label} spending for {month_key} reached INR {spent:,.2f}, "
                        f"exceeding the limit of INR {limit_amount:,.2f}."
                    ),
                    spent_amount=spent,
                    limit_amount=limit_amount,
                    is_read=False,
                    email_sent=False,
                )
            )
        elif pct_used >= warning_pct and limit_amount > 0:
            db.add(
                Alert(
                    user_id=user.id,
                    budget_id=budget.id,
                    month_key=month_key,
                    level="warning",
                    title=f"{label} budget approaching limit ({pct_used:.1f}%)",
                    message=(
                        f"{label} spending for {month_key} reached INR {spent:,.2f} "
                        f"({pct_used:.1f}% of INR {limit_amount:,.2f})."
                    ),
                    spent_amount=spent,
                    limit_amount=limit_amount,
                    is_read=False,
                    email_sent=False,
                )
            )

    db.commit()
    db.refresh(user)
    return user
