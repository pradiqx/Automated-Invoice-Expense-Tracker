from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator


# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------


class RegisterRequest(BaseModel):
    full_name: str = Field(..., min_length=1, max_length=120)
    email: str = Field(..., min_length=3, max_length=255)
    password: str = Field(..., min_length=6, max_length=128)
    default_currency: str = Field(default="INR", min_length=1, max_length=8)

    @field_validator("full_name")
    @classmethod
    def validate_full_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Full name must not be blank")
        return cleaned

    @field_validator("email")
    @classmethod
    def validate_email(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if "@" not in cleaned or any(ch.isspace() for ch in cleaned):
            raise ValueError("Invalid email address")
        local, domain = cleaned.split("@", 1)
        if not local or not domain or "@" in domain:
            raise ValueError("Invalid email address")
        return cleaned

    @field_validator("default_currency")
    @classmethod
    def normalize_currency(cls, value: str) -> str:
        cleaned = value.strip().upper()
        if not cleaned:
            raise ValueError("Default currency must not be blank")
        return cleaned


class LoginRequest(BaseModel):
    email: str = Field(..., min_length=1, max_length=255)
    password: str = Field(..., min_length=1)

    @field_validator("email")
    @classmethod
    def normalize_email(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if not cleaned:
            raise ValueError("Email must not be blank")
        return cleaned


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    full_name: str
    email: str
    default_currency: str
    is_demo: bool
    created_at: datetime


class TokenResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    access_token: str
    token_type: str = "bearer"
    user: UserOut


class ProfileUpdateRequest(BaseModel):
    full_name: str = Field(..., min_length=1, max_length=120)
    default_currency: str = Field(..., min_length=1, max_length=8)

    @field_validator("full_name")
    @classmethod
    def validate_full_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Full name must not be blank")
        return cleaned

    @field_validator("default_currency")
    @classmethod
    def normalize_currency(cls, value: str) -> str:
        cleaned = value.strip().upper()
        if not cleaned:
            raise ValueError("Default currency must not be blank")
        return cleaned


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(..., min_length=1)
    new_password: str = Field(..., min_length=6, max_length=128)


# ---------------------------------------------------------------------------
# Categories
# ---------------------------------------------------------------------------


class CategoryCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    color: str = Field(default="#4f46e5", max_length=24)
    icon: str = Field(default="tag", max_length=40)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Category name must not be blank")
        return cleaned


class CategoryOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    color: str
    icon: str
    is_default: bool


# ---------------------------------------------------------------------------
# Line Items & OCR Review Queue
# ---------------------------------------------------------------------------


class LineItemSchema(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int | None = None
    description: str
    quantity: float = 1.0
    unit_price: float = 0.0
    tax_rate: float = 0.0
    total_price: float = 0.0
    sort_order: int = 0


class FieldConfidence(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    level: Literal["high", "medium", "low"]
    reason: str = ""


class DuplicateMatchOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    expense_id: int
    reason: str
    similarity: float
    merchant_name: str
    invoice_number: str | None = None
    invoice_date: date
    total_amount: float
    currency: str


class OcrDraftResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    draft_id: str
    original_filename: str
    preview_url: str
    ocr_source: str
    raw_ocr_text: str
    merchant_name: str
    invoice_number: str | None = None
    invoice_date: date
    currency: str
    subtotal: float
    cgst_amount: float
    sgst_amount: float
    igst_amount: float
    other_tax_amount: float
    total_tax: float
    total_amount: float
    gstin: str | None = None
    suggested_category_id: int | None = None
    suggested_category_name: str | None = None
    category_confidence: float
    category_source: str
    line_items: list[LineItemSchema] = Field(default_factory=list)
    confidences: dict[str, FieldConfidence] = Field(default_factory=dict)
    warnings: list[str] = Field(default_factory=list)
    duplicate_matches: list[DuplicateMatchOut] = Field(default_factory=list)
    file_hash: str


class RecheckDuplicateRequest(BaseModel):
    merchant_name: str
    invoice_number: str | None = None
    invoice_date: date
    total_amount: float
    file_hash: str | None = None


# ---------------------------------------------------------------------------
# Expenses
# ---------------------------------------------------------------------------


class ExpenseBase(BaseModel):
    merchant_name: str
    invoice_number: str | None = None
    invoice_date: date
    currency: str = "INR"
    category_id: int | None = None
    subtotal: float = 0.0
    cgst_amount: float = 0.0
    sgst_amount: float = 0.0
    igst_amount: float = 0.0
    other_tax_amount: float = 0.0
    total_tax: float = 0.0
    total_amount: float
    gstin: str | None = None
    payment_method: str = "UPI"
    notes: str | None = None
    line_items: list[LineItemSchema] = Field(default_factory=list)


class ExpenseConfirmRequest(ExpenseBase):
    draft_id: str
    predicted_category_name: str | None = None
    duplicate_override: bool = False


class ExpenseCreateRequest(ExpenseBase):
    pass


class ExpenseUpdateRequest(ExpenseBase):
    pass


class ExpenseOut(ExpenseBase):
    model_config = ConfigDict(from_attributes=True)

    id: int
    user_id: int
    category_name: str | None = None
    category_color: str | None = None
    has_file: bool = False
    file_url: str | None = None
    preview_url: str | None = None
    original_filename: str | None = None
    ocr_source: str = "manual"
    raw_ocr_text: str | None = None
    duplicate_override: bool = False
    created_at: datetime
    updated_at: datetime


class PaginatedExpensesOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    items: list[ExpenseOut]
    total: int
    page: int
    page_size: int
    total_amount: float
    total_tax: float


# ---------------------------------------------------------------------------
# Budgets & Alerts
# ---------------------------------------------------------------------------


class BudgetUpsertRequest(BaseModel):
    category_id: int | None = None
    month_key: str = Field(..., pattern=r"^\d{4}-(0[1-9]|1[0-2])$")
    amount_limit: float = Field(..., ge=0.0)
    warning_pct: int = Field(default=80, ge=0, le=100)


class BudgetOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    category_id: int | None = None
    category_name: str
    month_key: str
    amount_limit: float
    warning_pct: int
    spent_amount: float
    pct_used: float
    status: str


class AlertOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    budget_id: int | None = None
    month_key: str
    level: str
    title: str
    message: str
    spent_amount: float
    limit_amount: float
    is_read: bool
    email_sent: bool
    created_at: datetime


# ---------------------------------------------------------------------------
# Analytics
# ---------------------------------------------------------------------------


class AnalyticsSummaryOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    total_spend: float = 0.0
    total_tax: float = 0.0
    expense_count: int = 0
    average_expense: float = 0.0
    highest_expense: float = 0.0
    top_category: str | None = None
    top_merchant: str | None = None
    currency: str = "INR"
    period_start: date | None = None
    period_end: date | None = None


class TimeseriesPointOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    period: str
    label: str = ""
    total_amount: float = 0.0
    total_tax: float = 0.0
    expense_count: int = 0


class CategoryAnalyticsOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    category_id: int | None = None
    category_name: str
    category_color: str = "#4f46e5"
    total_amount: float = 0.0
    total_tax: float = 0.0
    expense_count: int = 0
    share_pct: float = 0.0


class TaxSummaryOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    subtotal: float = 0.0
    cgst_amount: float = 0.0
    sgst_amount: float = 0.0
    igst_amount: float = 0.0
    other_tax_amount: float = 0.0
    total_tax: float = 0.0
    total_amount: float = 0.0
    effective_tax_rate_pct: float = 0.0
    gst_invoice_count: int = 0
    total_invoice_count: int = 0


class MerchantAnalyticsOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    merchant_name: str
    total_amount: float = 0.0
    total_tax: float = 0.0
    expense_count: int = 0
    average_amount: float = 0.0
    last_invoice_date: date | None = None
