/**
 * Expenses Ledger & Invoice History View:
 * - Debounced search & multi-dimensional filtering (category, dates, currency, tax, sorting)
 * - Filtered Excel (.xlsx) & PDF (.pdf) exports preserving active filters
 * - Filtered KPI summary strip & responsive paginated table / mobile card list
 * - Invoice History Detail Modal (authenticated preview + zoom/rotate, download, GST breakdown, line items, raw OCR)
 * - Manual Expense Creation, Full Expense Editing (with dynamic line items), and Delete Confirmation
 */

import {
  apiDelete,
  apiGet,
  apiPost,
  apiPut,
  downloadAuthFile,
  fetchAuthBlobUrl,
  getToken,
} from "./api.js";
import {
  closeDrawer,
  closeModal,
  navigateTo,
  openDrawer,
  openModal,
  refreshAlertsBadge,
  showToast,
} from "./app.js";
import { hapticPulse, playChime } from "./sound_haptics.js";
import {
  escapeHtml,
  formatCurrency,
  formatDate,
  getCategoryById,
  state,
} from "./state.js";
import { emptyStateSvgHtml, skeletonTableRowsHtml } from "./ui_fx.js";

const pendingDeletes = new Map();
let pagehideFlushBound = false;
let cmdkDetailListenerBound = false;
let activeCatPopover = null;
let activeCatPopoverClose = null;

function flushPendingDeletesOnUnload() {
  for (const [id, entry] of pendingDeletes.entries()) {
    clearTimeout(entry.timer);
    pendingDeletes.delete(id);
    try {
      const token = getToken();
      fetch(`/api/expenses/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        keepalive: true,
      });
    } catch {
      // Best-effort flush on tab close
    }
  }
}

function closeCategoryQuickPicker() {
  if (activeCatPopover) {
    activeCatPopover.remove();
    activeCatPopover = null;
  }
  if (activeCatPopoverClose) {
    document.removeEventListener("click", activeCatPopoverClose);
    document.removeEventListener("keydown", activeCatPopoverClose);
    activeCatPopoverClose = null;
  }
}

function openCategoryQuickPicker(anchorBtn, expense) {
  closeCategoryQuickPicker();
  const categories = Array.isArray(state.categories) ? state.categories : [];
  if (categories.length === 0) return;

  const pop = document.createElement("div");
  pop.className = "cat-popover";
  pop.setAttribute("role", "menu");
  pop.innerHTML = `
    <div class="cat-popover-title">Quick Re-Tag</div>
    ${categories
      .map(
        (cat) => `
      <button type="button" class="cat-popover-opt ${
        Number(cat.id) === Number(expense.category_id) ? "active" : ""
      }" data-qcat-id="${escapeHtml(cat.id)}">
        <span class="category-dot" style="background:${escapeHtml(cat.color || "#10b981")};"></span>
        <span>${escapeHtml(cat.name)}</span>
      </button>
    `
      )
      .join("")}
  `;
  document.body.appendChild(pop);
  activeCatPopover = pop;

  const rect = anchorBtn.getBoundingClientRect();
  const popRect = pop.getBoundingClientRect();
  const top = Math.min(window.innerHeight - popRect.height - 12, rect.bottom + 6);
  const left = Math.min(window.innerWidth - popRect.width - 12, Math.max(12, rect.left));
  pop.style.top = `${Math.max(12, top)}px`;
  pop.style.left = `${left}px`;

  pop.querySelectorAll("[data-qcat-id]").forEach((opt) => {
    opt.addEventListener("click", async (event) => {
      event.stopPropagation();
      const newCatId = Number(opt.getAttribute("data-qcat-id"));
      const cat = getCategoryById(newCatId);
      closeCategoryQuickPicker();
      if (!cat || Number(expense.category_id) === newCatId) return;

      const payload = {
        merchant_name: expense.merchant_name,
        invoice_number: expense.invoice_number || null,
        invoice_date: expense.invoice_date,
        currency: expense.currency || "INR",
        category_id: newCatId,
        subtotal: Number(expense.subtotal ?? 0),
        cgst_amount: Number(expense.cgst_amount ?? 0),
        sgst_amount: Number(expense.sgst_amount ?? 0),
        igst_amount: Number(expense.igst_amount ?? 0),
        other_tax_amount: Number(expense.other_tax_amount ?? 0),
        total_tax: Number(expense.total_tax ?? 0),
        total_amount: Number(expense.total_amount ?? 0),
        gstin: expense.gstin || null,
        payment_method: expense.payment_method || "UPI",
        notes: expense.notes || null,
        line_items: Array.isArray(expense.line_items)
          ? expense.line_items.map((li, idx) => ({
              description: li.description,
              quantity: Number(li.quantity ?? 1),
              unit_price: Number(li.unit_price ?? 0),
              tax_rate: Number(li.tax_rate ?? 0),
              total_price: Number(li.total_price ?? 0),
              sort_order: Number(li.sort_order ?? idx),
            }))
          : [],
      };
      try {
        const updated = await apiPut(`/api/expenses/${encodeURIComponent(expense.id)}`, payload);
        expenseMap.set(Number(updated.id), updated);
        await refreshAlertsBadge();
        playChime("pop");
        showToast(`Re-tagged "${updated.merchant_name}" to ${cat.name}.`, "success");
        await loadExpenses();
      } catch (err) {
        showToast(err?.message || "Failed to update category.", "error");
      }
    });
  });

  activeCatPopoverClose = (event) => {
    if (event.type === "keydown" && event.key !== "Escape") return;
    if (event.type === "click" && pop.contains(event.target)) return;
    closeCategoryQuickPicker();
  };
  setTimeout(() => {
    if (activeCatPopover === pop) {
      document.addEventListener("click", activeCatPopoverClose);
      document.addEventListener("keydown", activeCatPopoverClose);
    }
  }, 0);
}

function renderActiveFilterChipsHtml() {
  const chips = [];
  if (filters.q.trim()) {
    chips.push({ key: "q", label: `Search: "${filters.q.trim()}"` });
  }
  if (filters.category_id) {
    const cat = getCategoryById(Number(filters.category_id));
    chips.push({ key: "category_id", label: `Category: ${cat?.name || filters.category_id}` });
  }
  if (filters.start_date) {
    chips.push({ key: "start_date", label: `From: ${filters.start_date}` });
  }
  if (filters.end_date) {
    chips.push({ key: "end_date", label: `To: ${filters.end_date}` });
  }
  if (filters.currency) {
    chips.push({ key: "currency", label: `Currency: ${filters.currency}` });
  }
  if (filters.has_tax === "true") {
    chips.push({ key: "has_tax", label: "With Tax / GST" });
  } else if (filters.has_tax === "false") {
    chips.push({ key: "has_tax", label: "No Tax" });
  }
  if (chips.length === 0) return "";
  return chips
    .map(
      (chip) =>
        `<span class="filter-chip"><span>${escapeHtml(chip.label)}</span><button type="button" data-clear-chip="${escapeHtml(
          chip.key
        )}" aria-label="Remove ${escapeHtml(chip.label)} filter">&times;</button></span>`
    )
    .join("");
}

function syncActiveFilterChips() {
  const mount = $("expenses-active-chips");
  if (!mount) return;
  mount.innerHTML = renderActiveFilterChipsHtml();
  mount.querySelectorAll("[data-clear-chip]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-clear-chip");
      if (!key) return;
      filters[key] = "";
      filters.page = 1;
      syncToolbarControlValues();
      syncActiveFilterChips();
      loadExpenses();
    });
  });
}

function scheduleUndoDelete(expense) {
  const id = Number(expense.id);
  if (pendingDeletes.has(id)) return;

  // Hide matching row/card immediately for zero-lag tactile feel
  const els = document.querySelectorAll(`[data-expense-id="${id}"]:not(button)`);
  els.forEach((el) => {
    el.style.opacity = "0";
    el.style.transform = "translateX(-12px)";
    setTimeout(() => el.classList.add("hidden"), 180);
  });

  hapticPulse(10);
  playChime("undo");

  const entry = {
    expense,
    timer: null,
  };

  const commitDelete = async () => {
    if (!pendingDeletes.has(id)) return;
    pendingDeletes.delete(id);
    try {
      await apiDelete(`/api/expenses/${encodeURIComponent(id)}`);
      await refreshAlertsBadge();
      if (lastPageData && Array.isArray(lastPageData.items)) {
        if (lastPageData.items.length <= 1 && filters.page > 1) {
          filters.page -= 1;
        }
      }
      await loadExpenses();
    } catch (err) {
      showToast(err?.message || "Failed to delete expense.", "error");
      els.forEach((el) => {
        el.classList.remove("hidden");
        el.style.opacity = "1";
        el.style.transform = "";
      });
    }
  };

  pendingDeletes.set(id, entry);

  showToast(`Removed "${expense.merchant_name || "expense"}"`, {
    type: "info",
    undoLabel: "Undo",
    durationMs: 5000,
    onUndo: () => {
      pendingDeletes.delete(id);
      els.forEach((el) => {
        el.classList.remove("hidden");
        requestAnimationFrame(() => {
          el.style.opacity = "1";
          el.style.transform = "";
        });
      });
    },
    onExpire: commitDelete,
  });
}

const CURRENCY_OPTIONS = ["INR", "USD", "EUR", "GBP"];
const PAYMENT_METHODS = [
  "UPI",
  "Credit Card",
  "Debit Card",
  "Net Banking",
  "Bank Transfer",
  "Cash",
  "Corporate Card",
  "Wallet",
  "Other",
];
const PAGE_SIZE_OPTIONS = [10, 20, 50];
const COLOR_HEX_RE = /^#[0-9a-fA-F]{3,8}$/;

const DEFAULT_FILTERS = {
  q: "",
  category_id: "",
  start_date: "",
  end_date: "",
  currency: "",
  has_tax: "",
  sort_by: "invoice_date",
  sort_dir: "desc",
  page: 1,
  page_size: 20,
};

let filters = { ...DEFAULT_FILTERS };
let lastUserId = null;
let lastPageData = null;
let expenseMap = new Map();
let searchTimer = null;
let fetchSeq = 0;
let activeContainer = null;

let activeDetailBlobUrl = null;
let activeDetailObserver = null;

function $(id) {
  return document.getElementById(id);
}

function round2(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

function parseNonNegNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === "") return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return num;
}

function todayIsoDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function normalizeDateInput(value) {
  const raw = String(value || "").trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : todayIsoDate();
}

function sanitizeColor(color) {
  if (typeof color === "string" && COLOR_HEX_RE.test(color.trim())) {
    return color.trim();
  }
  return "#4f46e5";
}

function cleanupDetailResources() {
  if (activeDetailObserver) {
    try {
      activeDetailObserver.disconnect();
    } catch {
      // Ignore observer cleanup errors
    }
    activeDetailObserver = null;
  }
  if (activeDetailBlobUrl) {
    try {
      URL.revokeObjectURL(activeDetailBlobUrl);
    } catch {
      // Ignore revoke errors
    }
    activeDetailBlobUrl = null;
  }
}

function ensureScopedStyles() {
  if (document.getElementById("expenses-ledger-styles")) return;
  const style = document.createElement("style");
  style.id = "expenses-ledger-styles";
  style.textContent = `
    .expenses-kpi-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 16px;
    }
    .expenses-filter-grid {
      display: grid;
      grid-template-columns: minmax(220px, 1.8fr) repeat(4, minmax(135px, 1fr));
      gap: 12px;
      align-items: end;
    }
    .expenses-filter-subrow {
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      justify-content: space-between;
      gap: 12px;
      margin-top: 12px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
    }
    .expenses-sort-group {
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      gap: 10px;
    }
    .expenses-desktop-table {
      display: block;
    }
    .expenses-mobile-cards {
      display: none;
    }
    .expense-row-clickable {
      cursor: pointer;
    }
    .expense-row-clickable:focus-visible {
      outline: 2px solid var(--primary);
      outline-offset: -2px;
    }
    .expense-mobile-card {
      padding: 14px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 10px;
      cursor: pointer;
      transition: background var(--transition-fast);
    }
    .expense-mobile-card:last-child {
      border-bottom: 0;
    }
    .expense-mobile-card:hover {
      background: var(--surface-hover);
    }
    .expense-mobile-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
    }
    .expense-mobile-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      font-size: 0.8rem;
      color: var(--text-muted);
    }
    .expense-mobile-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-top: 4px;
    }
    .sort-th-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      border: 0;
      padding: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      font-weight: inherit;
      text-transform: inherit;
      letter-spacing: inherit;
      cursor: pointer;
    }
    .sort-th-btn:hover {
      color: var(--text);
    }
    .sort-th-btn.active {
      color: var(--primary);
    }
    .detail-modal-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
      gap: 18px;
      align-items: start;
    }
    .detail-kv-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px 14px;
      font-size: 0.85rem;
    }
    .detail-kv-label {
      font-size: 0.74rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--text-subtle);
      margin-bottom: 2px;
    }
    .detail-kv-value {
      color: var(--text);
      font-weight: 550;
      word-break: break-word;
    }
    .detail-tax-list {
      display: flex;
      flex-direction: column;
      gap: 7px;
      font-size: 0.86rem;
    }
    .detail-tax-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .detail-tax-total {
      padding-top: 8px;
      margin-top: 4px;
      border-top: 1px solid var(--border);
      font-size: 0.98rem;
      font-weight: 700;
    }
    @media (max-width: 1120px) {
      .expenses-filter-grid {
        grid-template-columns: repeat(3, minmax(0, 1fr));
      }
    }
    @media (max-width: 767px) {
      .expenses-kpi-grid {
        grid-template-columns: minmax(0, 1fr);
      }
      .expenses-filter-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
      .expenses-desktop-table {
        display: none;
      }
      .expenses-mobile-cards {
        display: flex;
        flex-direction: column;
      }
      .detail-modal-grid {
        grid-template-columns: minmax(0, 1fr);
      }
    }
    @media (max-width: 480px) {
      .expenses-filter-grid {
        grid-template-columns: minmax(0, 1fr);
      }
    }
  `;
  document.head.appendChild(style);
}

function getOcrSourceMeta(source) {
  const key = String(source || "manual").toLowerCase();
  if (key === "manual") return { label: "Manual Entry", cls: "badge-neutral" };
  if (key === "pdf_text") return { label: "PDF Text", cls: "badge-success" };
  if (key === "hybrid_ai") return { label: "Hybrid Vision AI", cls: "badge-success" };
  if (key === "windows_ocr") return { label: "Windows OCR", cls: "badge-primary" };
  if (key === "rapidocr") return { label: "RapidOCR", cls: "badge-primary" };
  return { label: source || "OCR", cls: "badge-neutral" };
}

function resolveCategoryDisplay(expense) {
  const fromState = getCategoryById(expense?.category_id);
  const name = expense?.category_name || fromState?.name || "Uncategorized";
  const color = sanitizeColor(expense?.category_color || fromState?.color || "#64748b");
  return { name, color };
}

function renderCategoryOptions(selectedId, blankLabel = "— Uncategorized —") {
  const categories = Array.isArray(state.categories) ? state.categories : [];
  const options = [`<option value="">${escapeHtml(blankLabel)}</option>`];
  for (const cat of categories) {
    const isSelected =
      selectedId !== "" &&
      selectedId !== null &&
      selectedId !== undefined &&
      Number(cat.id) === Number(selectedId);
    options.push(
      `<option value="${escapeHtml(cat.id)}" ${isSelected ? "selected" : ""}>${escapeHtml(
        cat.name
      )}</option>`
    );
  }
  return options.join("");
}

function hasActiveFilters() {
  return Boolean(
    filters.q.trim() ||
      filters.category_id !== "" ||
      filters.start_date !== "" ||
      filters.end_date !== "" ||
      filters.currency !== "" ||
      filters.has_tax !== "" ||
      filters.sort_by !== DEFAULT_FILTERS.sort_by ||
      filters.sort_dir !== DEFAULT_FILTERS.sort_dir
  );
}

function buildFilterParams({ includePaging = false } = {}) {
  const params = {};
  const qClean = filters.q.trim();
  if (qClean) params.q = qClean;
  if (filters.category_id !== "" && filters.category_id !== null) {
    params.category_id = Number(filters.category_id);
  }
  if (filters.start_date) params.start_date = filters.start_date;
  if (filters.end_date) params.end_date = filters.end_date;
  if (filters.currency) params.currency = filters.currency;
  if (filters.has_tax === "true" || filters.has_tax === "false") {
    params.has_tax = filters.has_tax;
  }
  if (includePaging) {
    params.page = filters.page;
    params.page_size = filters.page_size;
    params.sort_by = filters.sort_by || "invoice_date";
    params.sort_dir = filters.sort_dir || "desc";
  }
  return params;
}

function buildExportUrl(basePath) {
  const params = buildFilterParams({ includePaging: false });
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

function resolveKpiCurrency(items) {
  if (filters.currency) {
    return { currency: filters.currency, isMixed: false };
  }
  const list = Array.isArray(items) ? items : [];
  if (list.length > 0) {
    const distinct = new Set(
      list.map((item) => String(item?.currency || "").trim().toUpperCase()).filter(Boolean)
    );
    if (distinct.size === 1) {
      return { currency: [...distinct][0], isMixed: false };
    }
    if (distinct.size > 1) {
      return {
        currency: state.activeCurrency || state.user?.default_currency || "INR",
        isMixed: true,
      };
    }
  }
  return {
    currency: state.activeCurrency || state.user?.default_currency || "INR",
    isMixed: false,
  };
}

function renderKpiStripHtml(data) {
  const items = Array.isArray(data?.items) ? data.items : [];
  const total = Number(data?.total ?? 0);
  const page = Number(data?.page ?? filters.page ?? 1);
  const pageSize = Number(data?.page_size ?? filters.page_size ?? 20);
  const totalAmount = Number(data?.total_amount ?? 0);
  const totalTax = Number(data?.total_tax ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));

  const startIdx = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const endIdx = total === 0 ? 0 : Math.min(total, startIdx + items.length - 1);
  const { currency: kpiCurrency, isMixed } = resolveKpiCurrency(items);

  const taxPct = totalAmount > 0 ? ((totalTax / totalAmount) * 100).toFixed(1) : "0.0";
  const countMeta =
    total === 0
      ? hasActiveFilters()
        ? "No invoices match active filters"
        : "No expenses recorded yet"
      : `Showing ${startIdx}–${endIdx} (Page ${page} of ${totalPages})`;

  const totalMeta = isMixed
    ? "Mixed currencies across results"
    : filters.currency
    ? `${filters.currency} invoices only`
    : "Across all matching invoices";

  return `
    <div class="expenses-kpi-grid">
      <article class="kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">Total Matching Invoices</span>
          <span class="kpi-icon" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="8" y1="13" x2="16" y2="13" />
            </svg>
          </span>
        </div>
        <div id="kpi-matching-count" class="kpi-value tabular-nums">${escapeHtml(total)}</div>
        <div class="kpi-meta">${escapeHtml(countMeta)}</div>
      </article>

      <article class="kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">Filtered Total</span>
          <span class="kpi-icon" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="2" y="5" width="20" height="14" rx="2" />
              <line x1="2" y1="10" x2="22" y2="10" />
            </svg>
          </span>
        </div>
        <div id="kpi-filtered-total" class="kpi-value tabular-nums">${escapeHtml(
          formatCurrency(totalAmount, kpiCurrency)
        )}</div>
        <div class="kpi-meta">${escapeHtml(totalMeta)}</div>
      </article>

      <article class="kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">Filtered Tax / GST</span>
          <span class="kpi-icon" aria-hidden="true" style="background: var(--accent-soft); color: var(--accent);">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              <path d="m9 12 2 2 4-4" />
            </svg>
          </span>
        </div>
        <div id="kpi-filtered-tax" class="kpi-value tabular-nums">${escapeHtml(
          formatCurrency(totalTax, kpiCurrency)
        )}</div>
        <div class="kpi-meta">${escapeHtml(taxPct)}% of filtered total</div>
      </article>
    </div>
  `;
}

function renderSortHeader(column, label, extraClass = "") {
  const isActive = filters.sort_by === column;
  const arrow = isActive ? (filters.sort_dir === "asc" ? "↑" : "↓") : "↕";
  return `
    <th class="${escapeHtml(extraClass)}">
      <button
        type="button"
        class="sort-th-btn ${isActive ? "active" : ""}"
        data-sort-col="${escapeHtml(column)}"
        title="Sort by ${escapeHtml(label)}"
      >
        <span>${escapeHtml(label)}</span>
        <span aria-hidden="true" style="font-size:0.75rem;">${arrow}</span>
      </button>
    </th>
  `;
}

function buildTaxSubtitle(exp) {
  const parts = [];
  if (Number(exp.cgst_amount || 0) > 0) parts.push(`CGST ${round2(exp.cgst_amount)}`);
  if (Number(exp.sgst_amount || 0) > 0) parts.push(`SGST ${round2(exp.sgst_amount)}`);
  if (Number(exp.igst_amount || 0) > 0) parts.push(`IGST ${round2(exp.igst_amount)}`);
  if (Number(exp.other_tax_amount || 0) > 0) parts.push(`Other ${round2(exp.other_tax_amount)}`);
  return parts.join(" + ");
}

function buildPaginationPages(currentPage, totalPages) {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, idx) => idx + 1);
  }
  const pages = [1];
  const left = Math.max(2, currentPage - 1);
  const right = Math.min(totalPages - 1, currentPage + 1);
  if (left > 2) pages.push("...");
  for (let p = left; p <= right; p += 1) pages.push(p);
  if (right < totalPages - 1) pages.push("...");
  pages.push(totalPages);
  return pages;
}

function renderLedgerContentHtml(data) {
  const items = Array.isArray(data?.items) ? data.items : [];
  const total = Number(data?.total ?? 0);
  const page = Number(data?.page ?? filters.page ?? 1);
  const pageSize = Number(data?.page_size ?? filters.page_size ?? 20);
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));

  if (items.length === 0) {
    const filtered = hasActiveFilters();
    return `
      <div class="card">
        <div class="card-body">
          ${emptyStateSvgHtml(
            filtered ? "search" : "invoices",
            filtered ? "No matching invoices found" : "No expenses recorded yet",
            filtered
              ? "Try broadening your search, date range, currency, or tax filters."
              : "Drop a receipt or PDF anywhere on this window, or add an expense manually.",
            filtered ? "Clear Filters" : "+ Scan Invoice",
            filtered ? "data-empty-clear" : "data-empty-scan"
          )}
          <div class="empty-state-actions" style="margin-top:-12px; padding-bottom:18px;">
            <button type="button" class="btn btn-secondary btn-sm pressable" data-empty-add>
              + Add Manual Expense
            </button>
          </div>
        </div>
      </div>
    `;
  }

  const desktopRowsHtml = items
    .map((exp) => {
      const cat = resolveCategoryDisplay(exp);
      const ocrMeta = getOcrSourceMeta(exp.ocr_source);
      const taxSub = buildTaxSubtitle(exp);
      const subParts = [];
      if (exp.invoice_number) subParts.push(`Inv #${exp.invoice_number}`);
      if (exp.gstin) subParts.push(`GSTIN ${exp.gstin}`);

      return `
        <tr
          class="expense-row-clickable"
          data-expense-id="${escapeHtml(exp.id)}"
          tabindex="0"
          role="button"
          aria-label="View invoice details for ${escapeHtml(exp.merchant_name || "Expense")}"
        >
          <td>
            <div style="display:flex; align-items:center; flex-wrap:wrap; gap:6px;">
              <span style="font-weight:650;">${escapeHtml(exp.merchant_name || "Unknown Merchant")}</span>
              ${
                exp.has_file
                  ? `<span class="badge badge-primary" title="${escapeHtml(
                      exp.original_filename || "Invoice attachment stored"
                    )}" style="padding:1px 7px; font-size:0.7rem;">Attachment</span>`
                  : ""
              }
              <span class="badge ${ocrMeta.cls}" style="padding:1px 7px; font-size:0.7rem;">${escapeHtml(
        ocrMeta.label
      )}</span>
            </div>
            ${
              subParts.length > 0
                ? `<div class="muted mono" style="font-size:0.75rem; margin-top:2px;">${escapeHtml(
                    subParts.join(" · ")
                  )}</div>`
                : ""
            }
          </td>
          <td>
            <button
              type="button"
              class="category-chip pressable"
              data-quick-cat-expense="${escapeHtml(exp.id)}"
              title="Click to quick re-tag category"
            >
              <span class="category-dot" style="background:${escapeHtml(cat.color)};"></span>
              <span>${escapeHtml(cat.name)}</span>
              <span aria-hidden="true" style="opacity:0.65; font-size:0.7rem;">&#9662;</span>
            </button>
          </td>
          <td style="white-space:nowrap;">${escapeHtml(formatDate(exp.invoice_date))}</td>
          <td>
            <span class="badge badge-neutral">${escapeHtml(exp.payment_method || "UPI")}</span>
          </td>
          <td class="num-col">
            <div class="muted">${escapeHtml(formatCurrency(exp.total_tax ?? 0, exp.currency))}</div>
            ${
              taxSub
                ? `<div class="muted" style="font-size:0.7rem;">${escapeHtml(taxSub)}</div>`
                : ""
            }
          </td>
          <td class="num-col">
            <div style="font-weight:700;">${escapeHtml(
              formatCurrency(exp.total_amount ?? 0, exp.currency)
            )}</div>
            <div class="muted" style="font-size:0.7rem;">${escapeHtml(exp.currency || "INR")}</div>
          </td>
          <td class="num-col" style="white-space:nowrap;">
            <div class="row-actions-quiet" style="justify-content:flex-end;">
              <button
                type="button"
                class="btn btn-secondary btn-xs pressable"
                data-action="view"
                data-expense-id="${escapeHtml(exp.id)}"
              >
                Inspect
              </button>
              <button
                type="button"
                class="btn btn-outline btn-xs pressable"
                data-action="edit"
                data-expense-id="${escapeHtml(exp.id)}"
              >
                Edit
              </button>
              <button
                type="button"
                class="btn btn-danger btn-xs pressable"
                data-action="delete"
                data-expense-id="${escapeHtml(exp.id)}"
              >
                Delete
              </button>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");

  const mobileCardsHtml = items
    .map((exp) => {
      const cat = resolveCategoryDisplay(exp);
      const ocrMeta = getOcrSourceMeta(exp.ocr_source);
      return `
        <article
          class="expense-mobile-card"
          data-expense-id="${escapeHtml(exp.id)}"
          tabindex="0"
          role="button"
          aria-label="View invoice details for ${escapeHtml(exp.merchant_name || "Expense")}"
        >
          <div class="expense-mobile-top">
            <div>
              <div style="font-weight:700; font-size:0.95rem;">${escapeHtml(
                exp.merchant_name || "Unknown Merchant"
              )}</div>
              <div class="muted mono" style="font-size:0.76rem; margin-top:2px;">
                ${escapeHtml(formatDate(exp.invoice_date))}${
        exp.invoice_number ? ` · Inv #${escapeHtml(exp.invoice_number)}` : ""
      }
              </div>
            </div>
            <div style="text-align:right;">
              <div class="tabular-nums" style="font-weight:750; font-size:1rem;">
                ${escapeHtml(formatCurrency(exp.total_amount ?? 0, exp.currency))}
              </div>
              <div class="muted tabular-nums" style="font-size:0.74rem;">
                Tax: ${escapeHtml(formatCurrency(exp.total_tax ?? 0, exp.currency))}
              </div>
            </div>
          </div>

          <div class="expense-mobile-meta">
            <span class="category-chip">
              <span class="category-dot" style="background:${escapeHtml(cat.color)};"></span>
              <span>${escapeHtml(cat.name)}</span>
            </span>
            <span class="badge badge-neutral">${escapeHtml(exp.payment_method || "UPI")}</span>
            <span class="badge ${ocrMeta.cls}">${escapeHtml(ocrMeta.label)}</span>
            ${exp.has_file ? `<span class="badge badge-primary">Attachment</span>` : ""}
          </div>

          <div class="expense-mobile-actions">
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              data-action="view"
              data-expense-id="${escapeHtml(exp.id)}"
            >
              View Invoice
            </button>
            <div class="toolbar-group" style="gap:6px;">
              <button
                type="button"
                class="btn btn-outline btn-xs"
                data-action="edit"
                data-expense-id="${escapeHtml(exp.id)}"
              >
                Edit
              </button>
              <button
                type="button"
                class="btn btn-danger btn-xs"
                data-action="delete"
                data-expense-id="${escapeHtml(exp.id)}"
              >
                Delete
              </button>
            </div>
          </div>
        </article>
      `;
    })
    .join("");

  const startIdx = (page - 1) * pageSize + 1;
  const endIdx = Math.min(total, startIdx + items.length - 1);
  const pageNumbers = buildPaginationPages(page, totalPages);

  return `
    <div class="card">
      <div class="expenses-desktop-table">
        <div class="table-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                ${renderSortHeader("merchant_name", "Merchant / Invoice")}
                <th>Category</th>
                ${renderSortHeader("invoice_date", "Date")}
                <th>Payment</th>
                ${renderSortHeader("total_tax", "Tax / GST", "num-col")}
                ${renderSortHeader("total_amount", "Total", "num-col")}
                <th class="num-col">Actions</th>
              </tr>
            </thead>
            <tbody>${desktopRowsHtml}</tbody>
          </table>
        </div>
      </div>

      <div class="expenses-mobile-cards">${mobileCardsHtml}</div>

      <div class="card-footer">
        <div class="toolbar-group" style="gap:10px;">
          <span class="muted" style="font-size:0.84rem;">
            Showing <strong>${startIdx}–${endIdx}</strong> of <strong>${total}</strong> invoices
          </span>
          <label class="toolbar-group" style="gap:6px; font-size:0.82rem; color:var(--text-muted);">
            <span>Rows:</span>
            <select id="exp-page-size" class="select" style="width:auto; min-height:32px; padding:4px 8px; font-size:0.82rem;">
              ${PAGE_SIZE_OPTIONS.map(
                (sz) =>
                  `<option value="${sz}" ${
                    Number(filters.page_size) === sz ? "selected" : ""
                  }>${sz}</option>`
              ).join("")}
            </select>
          </label>
        </div>

        <div class="toolbar-group" style="gap:6px;" role="navigation" aria-label="Expenses pagination">
          <button
            type="button"
            class="btn btn-secondary btn-xs"
            data-page="${page - 1}"
            ${page <= 1 ? "disabled" : ""}
          >
            &larr; Prev
          </button>
          ${pageNumbers
            .map((p) =>
              p === "..."
                ? `<span class="muted" style="padding:0 4px;">…</span>`
                : `<button
                    type="button"
                    class="btn btn-xs ${p === page ? "btn-primary" : "btn-ghost"}"
                    data-page="${p}"
                    ${p === page ? 'aria-current="page"' : ""}
                  >${p}</button>`
            )
            .join("")}
          <button
            type="button"
            class="btn btn-secondary btn-xs"
            data-page="${page + 1}"
            ${page >= totalPages ? "disabled" : ""}
          >
            Next &rarr;
          </button>
        </div>
      </div>
    </div>
  `;
}

function renderExpenseDetailModal(expense) {
  cleanupDetailResources();

  const cat = resolveCategoryDisplay(expense);
  const ocrMeta = getOcrSourceMeta(expense.ocr_source);
  const lineItems = Array.isArray(expense.line_items) ? expense.line_items : [];
  const rawOcr = String(expense.raw_ocr_text || "");
  const hasPreview = Boolean(expense.preview_url);
  const hasFile = Boolean(expense.file_url);

  const lineItemsHtml =
    lineItems.length > 0
      ? lineItems
          .map(
            (item, idx) => `
            <tr>
              <td class="muted">${idx + 1}</td>
              <td>${escapeHtml(item.description || "—")}</td>
              <td class="num-col">${escapeHtml(round2(item.quantity ?? 1))}</td>
              <td class="num-col">${escapeHtml(
                formatCurrency(item.unit_price ?? 0, expense.currency)
              )}</td>
              <td class="num-col">${escapeHtml(round2(item.tax_rate ?? 0))}%</td>
              <td class="num-col" style="font-weight:600;">${escapeHtml(
                formatCurrency(item.total_price ?? 0, expense.currency)
              )}</td>
            </tr>
          `
          )
          .join("")
      : `
        <tr>
          <td colspan="6" class="muted" style="text-align:center; padding:14px;">
            No line items recorded for this expense.
          </td>
        </tr>
      `;

  const html = `
    <div style="display:flex; flex-direction:column; gap:16px;">
      <!-- Top Status & Badges Strip -->
      <div class="section-header" style="padding-bottom:10px; border-bottom:1px solid var(--border);">
        <div>
          <div style="font-size:1.1rem; font-weight:750;">${escapeHtml(
            expense.merchant_name || "Unknown Merchant"
          )}</div>
          <div class="muted mono" style="font-size:0.82rem; margin-top:2px;">
            ${expense.invoice_number ? `Invoice #${escapeHtml(expense.invoice_number)} · ` : ""}
            ${escapeHtml(formatDate(expense.invoice_date))}
          </div>
        </div>
        <div class="toolbar-group">
          <span class="category-chip">
            <span class="category-dot" style="background:${escapeHtml(cat.color)};"></span>
            <span>${escapeHtml(cat.name)}</span>
          </span>
          <span class="badge ${ocrMeta.cls}">${escapeHtml(ocrMeta.label)}</span>
          <span class="badge badge-neutral">${escapeHtml(expense.currency || "INR")}</span>
          ${
            expense.duplicate_override
              ? `<span class="badge badge-warning">Duplicate Override</span>`
              : ""
          }
        </div>
      </div>

      <!-- 2-Column Preview & GST Breakdown -->
      <div class="detail-modal-grid">
        <!-- Stored Original Preview + Download -->
        <div class="card">
          <div class="card-header" style="padding:10px 14px;">
            <div class="preview-toolbar" style="width:100%;">
              <span class="muted" style="font-size:0.8rem; max-width:210px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${escapeHtml(
                expense.original_filename || "No attachment"
              )}">
                ${escapeHtml(expense.original_filename || "Stored Invoice Preview")}
              </span>
              ${
                hasPreview
                  ? `
                  <div class="toolbar-group" style="gap:4px;">
                    <button type="button" id="btn-detail-zoom-out" class="btn btn-secondary btn-xs" title="Zoom Out">&minus;</button>
                    <span id="detail-zoom-label" class="mono" style="font-size:0.76rem; min-width:38px; text-align:center;">100%</span>
                    <button type="button" id="btn-detail-zoom-in" class="btn btn-secondary btn-xs" title="Zoom In">+</button>
                    <button type="button" id="btn-detail-rotate" class="btn btn-secondary btn-xs" title="Rotate 90°">90&deg;</button>
                    <button type="button" id="btn-detail-reset" class="btn btn-ghost btn-xs">Reset</button>
                  </div>
                `
                  : ""
              }
            </div>
          </div>
          <div class="card-body" style="padding:12px;">
            <div id="detail-preview-canvas" class="preview-canvas" style="min-height:240px; max-height:46vh;">
              ${
                hasPreview
                  ? `<div style="display:flex; flex-direction:column; align-items:center; gap:8px;">
                       <span class="spinner" aria-hidden="true"></span>
                       <span class="muted" style="font-size:0.82rem;">Loading authenticated preview...</span>
                     </div>`
                  : hasFile
                  ? `<span class="muted" style="text-align:center; font-size:0.86rem;">No visual preview available for this file type. Use Download Original File below.</span>`
                  : `<span class="muted" style="text-align:center; font-size:0.86rem;">No invoice file attached (manual entry).</span>`
              }
            </div>
          </div>
          <div class="card-footer" style="padding:10px 14px; justify-content:space-between;">
            <span class="muted" style="font-size:0.76rem;">
              ${hasFile ? "Stored securely on server" : "Manual entry"}
            </span>
            <button
              type="button"
              id="btn-detail-download"
              class="btn btn-secondary btn-xs"
              ${hasFile ? "" : "disabled title=\"No original file attached\""}
            >
              Download Original File
            </button>
          </div>
        </div>

        <!-- Metadata & Full GST Breakdown -->
        <div style="display:flex; flex-direction:column; gap:12px;">
          <div class="card">
            <div class="card-header" style="padding:12px 14px;">
              <h4 class="card-title" style="font-size:0.92rem;">GST &amp; Amount Breakdown</h4>
            </div>
            <div class="card-body" style="padding:14px;">
              <div class="detail-tax-list tabular-nums">
                <div class="detail-tax-row">
                  <span class="muted">Subtotal</span>
                  <span>${escapeHtml(formatCurrency(expense.subtotal ?? 0, expense.currency))}</span>
                </div>
                <div class="detail-tax-row">
                  <span class="muted">CGST</span>
                  <span>${escapeHtml(formatCurrency(expense.cgst_amount ?? 0, expense.currency))}</span>
                </div>
                <div class="detail-tax-row">
                  <span class="muted">SGST</span>
                  <span>${escapeHtml(formatCurrency(expense.sgst_amount ?? 0, expense.currency))}</span>
                </div>
                <div class="detail-tax-row">
                  <span class="muted">IGST</span>
                  <span>${escapeHtml(formatCurrency(expense.igst_amount ?? 0, expense.currency))}</span>
                </div>
                <div class="detail-tax-row">
                  <span class="muted">Other Tax</span>
                  <span>${escapeHtml(
                    formatCurrency(expense.other_tax_amount ?? 0, expense.currency)
                  )}</span>
                </div>
                <div class="detail-tax-row" style="padding-top:6px; border-top:1px dashed var(--border);">
                  <span style="font-weight:600;">Total Tax / GST</span>
                  <span style="font-weight:650;">${escapeHtml(
                    formatCurrency(expense.total_tax ?? 0, expense.currency)
                  )}</span>
                </div>
                <div class="detail-tax-row detail-tax-total">
                  <span>Grand Total</span>
                  <span style="color:var(--primary);">${escapeHtml(
                    formatCurrency(expense.total_amount ?? 0, expense.currency)
                  )}</span>
                </div>
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-body" style="padding:14px;">
              <div class="detail-kv-grid">
                <div>
                  <div class="detail-kv-label">Supplier GSTIN</div>
                  <div class="detail-kv-value mono">${escapeHtml(expense.gstin || "—")}</div>
                </div>
                <div>
                  <div class="detail-kv-label">Payment Method</div>
                  <div class="detail-kv-value">${escapeHtml(expense.payment_method || "UPI")}</div>
                </div>
                <div>
                  <div class="detail-kv-label">OCR Source</div>
                  <div class="detail-kv-value">${escapeHtml(ocrMeta.label)}</div>
                </div>
                <div>
                  <div class="detail-kv-label">Recorded On</div>
                  <div class="detail-kv-value">${escapeHtml(formatDate(expense.created_at))}</div>
                </div>
              </div>
              ${
                expense.notes
                  ? `
                  <div style="margin-top:12px; padding-top:10px; border-top:1px solid var(--border);">
                    <div class="detail-kv-label">Notes</div>
                    <div style="font-size:0.85rem; white-space:pre-wrap;">${escapeHtml(
                      expense.notes
                    )}</div>
                  </div>
                `
                  : ""
              }
            </div>
          </div>
        </div>
      </div>

      <!-- Line Items Table -->
      <div>
        <h4 class="card-title" style="font-size:0.92rem; margin-bottom:8px;">
          Line Items (${lineItems.length})
        </h4>
        <div class="table-wrapper" style="border:1px solid var(--border); border-radius:var(--radius-md);">
          <table class="data-table line-items-table">
            <thead>
              <tr>
                <th style="width:36px;">#</th>
                <th>Description</th>
                <th class="num-col">Qty</th>
                <th class="num-col">Unit Price</th>
                <th class="num-col">Tax %</th>
                <th class="num-col">Total</th>
              </tr>
            </thead>
            <tbody>${lineItemsHtml}</tbody>
          </table>
        </div>
      </div>

      <!-- Expandable Raw OCR Text -->
      <details class="raw-ocr-details">
        <summary>Raw OCR Text (${rawOcr.length} chars)</summary>
        <pre>${escapeHtml(rawOcr || "(No raw OCR text recorded for this expense)")}</pre>
      </details>

      <!-- Modal Footer Actions -->
      <div class="modal-footer" style="margin:0 -20px -20px; justify-content:space-between;">
        <div class="toolbar-group">
          <button type="button" id="btn-detail-edit" class="btn btn-secondary btn-sm">Edit Expense</button>
          <button type="button" id="btn-detail-delete" class="btn btn-danger btn-sm">Delete</button>
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-modal-close>Close</button>
      </div>
    </div>
  `;

  const footerHtml = `
    <div class="toolbar-group">
      <button type="button" id="btn-detail-edit" class="btn btn-secondary btn-sm pressable">Edit Expense</button>
      <button type="button" id="btn-detail-delete" class="btn btn-danger btn-sm pressable">Delete</button>
    </div>
    <button type="button" class="btn btn-primary btn-sm pressable" data-drawer-close>Done</button>
  `;

  // Compute adjacent invoices for ↑/↓ keyboard navigation inside the drawer
  const visibleIds = Array.from(expenseMap.keys());
  const curIdx = visibleIds.indexOf(Number(expense.id));
  const prevExpense = curIdx > 0 ? expenseMap.get(visibleIds[curIdx - 1]) : null;
  const nextExpense =
    curIdx >= 0 && curIdx < visibleIds.length - 1
      ? expenseMap.get(visibleIds[curIdx + 1])
      : null;

  const cleanedHtml = html.replace(
    /<!-- Modal Footer Actions -->[\s\S]*?<\/div>\s*<\/div>\s*$/,
    "</div>"
  );

  openDrawer({
    title: expense.merchant_name || `Expense #${expense.id}`,
    subtitle: `${expense.invoice_number ? `Inv #${escapeHtml(expense.invoice_number)} &middot; ` : ""}${escapeHtml(
      formatDate(expense.invoice_date)
    )} &middot; <span class="mono">↑/↓ Flip</span>`,
    bodyHtml: cleanedHtml,
    footerHtml,
    onPrev: prevExpense ? () => renderExpenseDetailModal(prevExpense) : null,
    onNext: nextExpense ? () => renderExpenseDetailModal(nextExpense) : null,
    onClose: () => cleanupDetailResources(),
    onMount: (dialogEl, closeFn) => {
      let closed = false;
      const transform = { zoom: 1, rotation: 0 };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        cleanupDetailResources();
      };

      const applyTransform = () => {
        const img = dialogEl.querySelector("#detail-preview-img");
        const zoomLabel = dialogEl.querySelector("#detail-zoom-label");
        const canvas = dialogEl.querySelector("#detail-preview-canvas");
        if (zoomLabel) zoomLabel.textContent = `${Math.round(transform.zoom * 100)}%`;
        if (!img) return;
        if (transform.zoom === 1) {
          img.style.width = "auto";
          img.style.maxWidth = "100%";
          img.style.maxHeight = "38vh";
        } else {
          img.style.maxWidth = "none";
          img.style.maxHeight = "none";
          img.style.width = `${Math.round(transform.zoom * 100)}%`;
        }
        img.style.transform = `rotate(${transform.rotation}deg)`;
        img.style.transformOrigin = "center center";
        if (canvas) {
          canvas.style.padding = transform.rotation % 180 !== 0 ? "36px" : "12px";
        }
      };

      const loadPreview = async () => {
        if (!hasPreview) return;
        const canvas = dialogEl.querySelector("#detail-preview-canvas");
        if (!canvas) return;
        try {
          const blobUrl = await fetchAuthBlobUrl(expense.preview_url);
          if (closed || !dialogEl.isConnected) {
            try {
              URL.revokeObjectURL(blobUrl);
            } catch {
              // Ignore
            }
            return;
          }
          if (activeDetailBlobUrl) {
            try {
              URL.revokeObjectURL(activeDetailBlobUrl);
            } catch {
              // Ignore revoke errors
            }
          }
          activeDetailBlobUrl = blobUrl;
          canvas.innerHTML = `<img id="detail-preview-img" class="preview-img" src="${escapeHtml(
            blobUrl
          )}" alt="Invoice preview for ${escapeHtml(expense.merchant_name || "invoice")}" />`;
          applyTransform();
        } catch (err) {
          if (closed || !dialogEl.isConnected) return;
          canvas.innerHTML = `
            <div style="text-align:center; padding:12px;">
              <p class="muted" style="margin:0 0 8px;">${escapeHtml(
                err?.message || "Failed to load invoice preview."
              )}</p>
              <button type="button" id="btn-detail-retry-preview" class="btn btn-secondary btn-xs">Retry Preview</button>
            </div>
          `;
          dialogEl
            .querySelector("#btn-detail-retry-preview")
            ?.addEventListener("click", loadPreview);
        }
      };

      if (hasPreview) loadPreview();

      dialogEl.querySelector("#btn-detail-zoom-in")?.addEventListener("click", () => {
        transform.zoom = Math.min(3, +(transform.zoom + 0.25).toFixed(2));
        applyTransform();
      });
      dialogEl.querySelector("#btn-detail-zoom-out")?.addEventListener("click", () => {
        transform.zoom = Math.max(0.5, +(transform.zoom - 0.25).toFixed(2));
        applyTransform();
      });
      dialogEl.querySelector("#btn-detail-rotate")?.addEventListener("click", () => {
        transform.rotation = (transform.rotation + 90) % 360;
        applyTransform();
      });
      dialogEl.querySelector("#btn-detail-reset")?.addEventListener("click", () => {
        transform.zoom = 1;
        transform.rotation = 0;
        applyTransform();
      });

      const downloadBtn = dialogEl.querySelector("#btn-detail-download");
      downloadBtn?.addEventListener("click", async () => {
        if (!expense.file_url) return;
        downloadBtn.disabled = true;
        const originalText = downloadBtn.textContent;
        downloadBtn.textContent = "Downloading...";
        try {
          const fname = await downloadAuthFile(
            expense.file_url,
            expense.original_filename || `invoice_${expense.id}`
          );
          showToast(`Downloaded "${fname}".`, "success");
        } catch (err) {
          showToast(err?.message || "Failed to download original file.", "error");
        } finally {
          if (dialogEl.isConnected) {
            downloadBtn.disabled = false;
            downloadBtn.textContent = originalText;
          }
        }
      });

      dialogEl.querySelector("#btn-detail-edit")?.addEventListener("click", () => {
        cleanup();
        closeFn();
        openExpenseFormModal("edit", expense);
      });

      dialogEl.querySelector("#btn-detail-delete")?.addEventListener("click", () => {
        cleanup();
        closeFn();
        scheduleUndoDelete(expense);
      });
    },
  });
}

function renderFormLineItemsRows(lineItems) {
  if (!Array.isArray(lineItems) || lineItems.length === 0) {
    return `
      <tr>
        <td colspan="6" class="muted" style="text-align:center; padding:14px;">
          No line items added. Click <strong>+ Add Line Item</strong> to add one.
        </td>
      </tr>
    `;
  }

  return lineItems
    .map(
      (item, idx) => `
      <tr data-form-line-idx="${idx}">
        <td style="min-width:160px;">
          <input
            type="text"
            class="form-control"
            data-form-line-field="description"
            data-form-line-idx="${idx}"
            value="${escapeHtml(item.description)}"
            placeholder="Item description"
            maxlength="500"
          />
        </td>
        <td style="width:78px;">
          <input
            type="number"
            class="form-control num-col"
            data-form-line-field="quantity"
            data-form-line-idx="${idx}"
            value="${escapeHtml(item.quantity)}"
            min="0"
            step="any"
          />
        </td>
        <td style="width:100px;">
          <input
            type="number"
            class="form-control num-col"
            data-form-line-field="unit_price"
            data-form-line-idx="${idx}"
            value="${escapeHtml(item.unit_price)}"
            min="0"
            step="0.01"
          />
        </td>
        <td style="width:82px;">
          <input
            type="number"
            class="form-control num-col"
            data-form-line-field="tax_rate"
            data-form-line-idx="${idx}"
            value="${escapeHtml(item.tax_rate)}"
            min="0"
            step="0.01"
          />
        </td>
        <td style="width:106px;">
          <input
            type="number"
            class="form-control num-col"
            data-form-line-field="total_price"
            data-form-line-idx="${idx}"
            value="${escapeHtml(item.total_price)}"
            min="0"
            step="0.01"
          />
        </td>
        <td style="width:40px; text-align:center;">
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            data-form-remove-line="${idx}"
            aria-label="Remove line item ${idx + 1}"
            title="Remove row"
          >&times;</button>
        </td>
      </tr>
    `
    )
    .join("");
}

function surfaceNewBudgetAlerts(prevAlertsMap) {
  const currentAlerts = Array.isArray(state.alerts) ? state.alerts : [];
  for (const alert of currentAlerts) {
    const prev = prevAlertsMap.get(alert.id);
    if (!prev || prev.message !== alert.message || prev.level !== alert.level) {
      const toastType =
        String(alert.level || "").toLowerCase() === "exceeded" ? "error" : "warning";
      showToast(`${alert.title}: ${alert.message}`, toastType);
    }
  }
}

function openExpenseFormModal(mode, existing = null) {
  const isEdit = mode === "edit" && existing;
  const defaultCurrency = String(
    isEdit ? existing.currency : state.activeCurrency || state.user?.default_currency || "INR"
  )
    .trim()
    .toUpperCase();

  const working = {
    merchant_name: isEdit ? String(existing.merchant_name || "") : "",
    invoice_number: isEdit && existing.invoice_number ? String(existing.invoice_number) : "",
    invoice_date: isEdit ? normalizeDateInput(existing.invoice_date) : todayIsoDate(),
    currency: defaultCurrency || "INR",
    category_id:
      isEdit && existing.category_id !== null && existing.category_id !== undefined
        ? Number(existing.category_id)
        : "",
    payment_method: isEdit ? String(existing.payment_method || "UPI") : "UPI",
    gstin: isEdit && existing.gstin ? String(existing.gstin) : "",
    subtotal: isEdit ? round2(existing.subtotal ?? 0) : 0,
    cgst_amount: isEdit ? round2(existing.cgst_amount ?? 0) : 0,
    sgst_amount: isEdit ? round2(existing.sgst_amount ?? 0) : 0,
    igst_amount: isEdit ? round2(existing.igst_amount ?? 0) : 0,
    other_tax_amount: isEdit ? round2(existing.other_tax_amount ?? 0) : 0,
    total_tax: isEdit ? round2(existing.total_tax ?? 0) : 0,
    total_amount: isEdit ? round2(existing.total_amount ?? 0) : "",
    notes: isEdit && existing.notes ? String(existing.notes) : "",
    line_items:
      isEdit && Array.isArray(existing.line_items)
        ? existing.line_items.map((item, idx) => ({
            description: String(item.description || ""),
            quantity: Number(item.quantity ?? 1) || 1,
            unit_price: round2(item.unit_price ?? 0),
            tax_rate: round2(item.tax_rate ?? 0),
            total_price: round2(item.total_price ?? 0),
            sort_order: Number(item.sort_order ?? idx),
          }))
        : [],
  };

  const currencyChoices = [...CURRENCY_OPTIONS];
  if (working.currency && !currencyChoices.includes(working.currency)) {
    currencyChoices.unshift(working.currency);
  }
  const paymentChoices = [...PAYMENT_METHODS];
  if (working.payment_method && !paymentChoices.includes(working.payment_method)) {
    paymentChoices.unshift(working.payment_method);
  }

  const html = `
    <form id="expense-modal-form" style="display:flex; flex-direction:column; gap:14px;" novalidate>
      <div id="exp-form-error" class="alert-box alert-danger hidden" role="alert"></div>

      <div class="form-grid-2">
        <div class="form-group">
          <label for="exp-form-merchant" class="form-label">Merchant / Shop Name *</label>
          <input
            type="text"
            id="exp-form-merchant"
            class="form-control"
            value="${escapeHtml(working.merchant_name)}"
            placeholder="e.g. Reliance Smart, AWS India"
            maxlength="255"
            required
          />
        </div>
        <div class="form-group">
          <label for="exp-form-invoice-num" class="form-label">Invoice Number</label>
          <input
            type="text"
            id="exp-form-invoice-num"
            class="form-control"
            value="${escapeHtml(working.invoice_number)}"
            placeholder="Optional (e.g. INV-2026-042)"
            maxlength="120"
          />
        </div>
      </div>

      <div class="form-grid-3">
        <div class="form-group">
          <label for="exp-form-date" class="form-label">Invoice Date *</label>
          <input
            type="date"
            id="exp-form-date"
            class="form-control"
            value="${escapeHtml(working.invoice_date)}"
            required
          />
        </div>
        <div class="form-group">
          <label for="exp-form-currency" class="form-label">Currency</label>
          <select id="exp-form-currency" class="form-control">
            ${currencyChoices
              .map(
                (code) =>
                  `<option value="${escapeHtml(code)}" ${
                    working.currency === code ? "selected" : ""
                  }>${escapeHtml(code)}</option>`
              )
              .join("")}
          </select>
        </div>
        <div class="form-group">
          <label for="exp-form-payment" class="form-label">Payment Method</label>
          <select id="exp-form-payment" class="form-control">
            ${paymentChoices
              .map(
                (pm) =>
                  `<option value="${escapeHtml(pm)}" ${
                    working.payment_method === pm ? "selected" : ""
                  }>${escapeHtml(pm)}</option>`
              )
              .join("")}
          </select>
        </div>
      </div>

      <div class="form-grid-2">
        <div class="form-group">
          <label for="exp-form-category" class="form-label">Category</label>
          <select id="exp-form-category" class="form-control">
            ${renderCategoryOptions(working.category_id)}
          </select>
        </div>
        <div class="form-group">
          <label for="exp-form-gstin" class="form-label">Supplier GSTIN</label>
          <input
            type="text"
            id="exp-form-gstin"
            class="form-control mono"
            value="${escapeHtml(working.gstin)}"
            placeholder="e.g. 29ABCDE1234F1Z5"
            maxlength="20"
          />
        </div>
      </div>

      <div class="tax-grid">
        <div class="form-group">
          <label for="exp-form-cgst" class="form-label">CGST</label>
          <input type="number" id="exp-form-cgst" class="form-control num-col" value="${escapeHtml(
            working.cgst_amount
          )}" min="0" step="0.01" />
        </div>
        <div class="form-group">
          <label for="exp-form-sgst" class="form-label">SGST</label>
          <input type="number" id="exp-form-sgst" class="form-control num-col" value="${escapeHtml(
            working.sgst_amount
          )}" min="0" step="0.01" />
        </div>
        <div class="form-group">
          <label for="exp-form-igst" class="form-label">IGST</label>
          <input type="number" id="exp-form-igst" class="form-control num-col" value="${escapeHtml(
            working.igst_amount
          )}" min="0" step="0.01" />
        </div>
        <div class="form-group">
          <label for="exp-form-other-tax" class="form-label">Other Tax</label>
          <input type="number" id="exp-form-other-tax" class="form-control num-col" value="${escapeHtml(
            working.other_tax_amount
          )}" min="0" step="0.01" />
        </div>
      </div>

      <div class="form-grid-3">
        <div class="form-group">
          <label for="exp-form-subtotal" class="form-label">Subtotal</label>
          <input type="number" id="exp-form-subtotal" class="form-control num-col" value="${escapeHtml(
            working.subtotal
          )}" min="0" step="0.01" />
        </div>
        <div class="form-group">
          <label for="exp-form-total-tax" class="form-label">Total Tax / GST</label>
          <input type="number" id="exp-form-total-tax" class="form-control num-col" value="${escapeHtml(
            working.total_tax
          )}" min="0" step="0.01" />
        </div>
        <div class="form-group">
          <label for="exp-form-total" class="form-label">Total Amount *</label>
          <input type="number" id="exp-form-total" class="form-control num-col" value="${escapeHtml(
            working.total_amount
          )}" placeholder="0.00" min="0" step="0.01" required />
          <button
            type="button"
            id="btn-exp-autosum-total"
            class="btn btn-secondary btn-xs"
            style="align-self:flex-start;"
            title="Set Total = Subtotal + Total Tax"
          >
            Auto-sum Subtotal + Tax
          </button>
        </div>
      </div>

      <div style="display:flex; flex-direction:column; gap:8px;">
        <div class="section-header">
          <h4 class="card-title" style="font-size:0.9rem;">Line Items</h4>
          <div class="toolbar-group">
            <button type="button" id="btn-exp-sum-items" class="btn btn-ghost btn-xs">
              Sum Items &rarr; Subtotal
            </button>
            <button type="button" id="btn-exp-add-line" class="btn btn-secondary btn-xs">
              + Add Line Item
            </button>
          </div>
        </div>
        <div class="table-wrapper" style="border:1px solid var(--border); border-radius:var(--radius-md);">
          <table class="data-table line-items-table">
            <thead>
              <tr>
                <th>Description</th>
                <th class="num-col">Qty</th>
                <th class="num-col">Unit Price</th>
                <th class="num-col">Tax %</th>
                <th class="num-col">Total</th>
                <th></th>
              </tr>
            </thead>
            <tbody id="exp-form-line-items-body">
              ${renderFormLineItemsRows(working.line_items)}
            </tbody>
          </table>
        </div>
      </div>

      <div class="form-group">
        <label for="exp-form-notes" class="form-label">Notes</label>
        <textarea id="exp-form-notes" class="textarea" maxlength="2000" placeholder="Optional memo, reimbursement tag, or vendor note...">${escapeHtml(
          working.notes
        )}</textarea>
      </div>

      <div class="modal-footer" style="margin:0 -20px -20px;">
        <button type="button" class="btn btn-secondary" data-modal-close>Cancel</button>
        <button type="submit" id="btn-exp-form-submit" class="btn btn-primary">
          ${isEdit ? "Save Changes" : "Save Expense"}
        </button>
      </div>
    </form>
  `;

  const modalTitle = isEdit
    ? `Edit Expense — ${existing.merchant_name || `#${existing.id}`}`
    : "Add Manual Expense";

  openModal(modalTitle, html, (dialogEl, closeFn) => {
    dialogEl.classList.add("modal-lg");

    const form = dialogEl.querySelector("#expense-modal-form");
    const errBox = dialogEl.querySelector("#exp-form-error");
    const submitBtn = dialogEl.querySelector("#btn-exp-form-submit");
    const merchantInput = dialogEl.querySelector("#exp-form-merchant");
    const totalInput = dialogEl.querySelector("#exp-form-total");
    const totalTaxInput = dialogEl.querySelector("#exp-form-total-tax");
    const subtotalInput = dialogEl.querySelector("#exp-form-subtotal");
    const lineBody = dialogEl.querySelector("#exp-form-line-items-body");

    const showErr = (msg) => {
      if (!errBox) return;
      errBox.textContent = msg;
      errBox.classList.remove("hidden");
    };

    const recalcTaxSum = () => {
      const sum = round2(
        parseNonNegNumber(working.cgst_amount, 0) +
          parseNonNegNumber(working.sgst_amount, 0) +
          parseNonNegNumber(working.igst_amount, 0) +
          parseNonNegNumber(working.other_tax_amount, 0)
      );
      working.total_tax = sum;
      if (totalTaxInput) totalTaxInput.value = String(sum);
    };

    merchantInput?.addEventListener("input", (e) => {
      working.merchant_name = String(e.target?.value || "");
    });
    dialogEl.querySelector("#exp-form-invoice-num")?.addEventListener("input", (e) => {
      working.invoice_number = String(e.target?.value || "");
    });
    dialogEl.querySelector("#exp-form-date")?.addEventListener("change", (e) => {
      working.invoice_date = String(e.target?.value || "");
    });
    dialogEl.querySelector("#exp-form-currency")?.addEventListener("change", (e) => {
      working.currency = String(e.target?.value || "INR").toUpperCase();
    });
    dialogEl.querySelector("#exp-form-payment")?.addEventListener("change", (e) => {
      working.payment_method = String(e.target?.value || "UPI");
    });
    dialogEl.querySelector("#exp-form-category")?.addEventListener("change", (e) => {
      const val = e.target?.value;
      working.category_id = val ? Number(val) : "";
    });
    dialogEl.querySelector("#exp-form-gstin")?.addEventListener("input", (e) => {
      working.gstin = String(e.target?.value || "").toUpperCase();
    });

    dialogEl.querySelector("#exp-form-cgst")?.addEventListener("input", (e) => {
      working.cgst_amount = parseNonNegNumber(e.target?.value, 0);
      recalcTaxSum();
    });
    dialogEl.querySelector("#exp-form-sgst")?.addEventListener("input", (e) => {
      working.sgst_amount = parseNonNegNumber(e.target?.value, 0);
      recalcTaxSum();
    });
    dialogEl.querySelector("#exp-form-igst")?.addEventListener("input", (e) => {
      working.igst_amount = parseNonNegNumber(e.target?.value, 0);
      recalcTaxSum();
    });
    dialogEl.querySelector("#exp-form-other-tax")?.addEventListener("input", (e) => {
      working.other_tax_amount = parseNonNegNumber(e.target?.value, 0);
      recalcTaxSum();
    });

    subtotalInput?.addEventListener("input", (e) => {
      working.subtotal = parseNonNegNumber(e.target?.value, 0);
    });
    totalTaxInput?.addEventListener("input", (e) => {
      working.total_tax = parseNonNegNumber(e.target?.value, 0);
    });
    totalInput?.addEventListener("input", (e) => {
      working.total_amount = e.target?.value;
    });

    dialogEl.querySelector("#btn-exp-autosum-total")?.addEventListener("click", () => {
      const summed = round2(
        parseNonNegNumber(working.subtotal, 0) + parseNonNegNumber(working.total_tax, 0)
      );
      working.total_amount = summed;
      if (totalInput) totalInput.value = String(summed);
    });

    dialogEl.querySelector("#exp-form-notes")?.addEventListener("input", (e) => {
      working.notes = String(e.target?.value || "");
    });

    const rebindLineItems = () => {
      if (!lineBody) return;
      lineBody.innerHTML = renderFormLineItemsRows(working.line_items);

      lineBody.querySelectorAll("[data-form-line-field]").forEach((input) => {
        input.addEventListener("input", () => {
          const idx = Number(input.getAttribute("data-form-line-idx"));
          const field = input.getAttribute("data-form-line-field");
          const row = working.line_items[idx];
          if (!row || !field) return;

          if (field === "description") {
            row.description = String(input.value || "");
            return;
          }

          const num = parseNonNegNumber(input.value, 0);
          row[field] = num;

          if (field === "quantity" || field === "unit_price") {
            const computed = round2(
              parseNonNegNumber(row.quantity, 0) * parseNonNegNumber(row.unit_price, 0)
            );
            row.total_price = computed;
            const rowTotalInput = lineBody.querySelector(
              `[data-form-line-idx="${idx}"][data-form-line-field="total_price"]`
            );
            if (rowTotalInput) rowTotalInput.value = String(computed);
          }
        });
      });

      lineBody.querySelectorAll("[data-form-remove-line]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.getAttribute("data-form-remove-line"));
          if (!Number.isInteger(idx) || idx < 0 || idx >= working.line_items.length) return;
          working.line_items.splice(idx, 1);
          rebindLineItems();
        });
      });
    };

    rebindLineItems();

    dialogEl.querySelector("#btn-exp-add-line")?.addEventListener("click", () => {
      working.line_items.push({
        description: "",
        quantity: 1,
        unit_price: 0,
        tax_rate: 0,
        total_price: 0,
        sort_order: working.line_items.length,
      });
      rebindLineItems();
      const newIdx = working.line_items.length - 1;
      dialogEl
        .querySelector(`[data-form-line-idx="${newIdx}"][data-form-line-field="description"]`)
        ?.focus();
    });

    dialogEl.querySelector("#btn-exp-sum-items")?.addEventListener("click", () => {
      const itemsSum = round2(
        working.line_items.reduce((acc, row) => acc + parseNonNegNumber(row.total_price, 0), 0)
      );
      working.subtotal = itemsSum;
      if (subtotalInput) subtotalInput.value = String(itemsSum);
      showToast(`Subtotal updated from ${working.line_items.length} line item(s).`, "info");
    });

    merchantInput?.focus();

    form?.addEventListener("submit", async (event) => {
      event.preventDefault();
      errBox?.classList.add("hidden");

      const merchantName = working.merchant_name.trim();
      const invoiceDate = String(working.invoice_date || "").trim();
      const rawTotal = String(working.total_amount ?? "").trim();
      const totalAmount = Number(rawTotal);

      if (!merchantName) {
        showErr("Merchant name is required.");
        merchantInput?.focus();
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) {
        showErr("Please enter a valid invoice date (YYYY-MM-DD).");
        dialogEl.querySelector("#exp-form-date")?.focus();
        return;
      }
      if (rawTotal === "" || !Number.isFinite(totalAmount) || totalAmount < 0) {
        showErr("Total amount must be a valid non-negative number.");
        totalInput?.focus();
        return;
      }

      const preparedLineItems = [];
      for (let idx = 0; idx < working.line_items.length; idx += 1) {
        const row = working.line_items[idx];
        const desc = String(row.description || "").trim();
        const qty = parseNonNegNumber(row.quantity, 1);
        const unitPrice = round2(parseNonNegNumber(row.unit_price, 0));
        const taxRate = round2(parseNonNegNumber(row.tax_rate, 0));
        const totalPrice = round2(parseNonNegNumber(row.total_price, 0));

        if (!desc && unitPrice === 0 && totalPrice === 0) {
          continue;
        }
        if (!desc) {
          showErr(`Please enter a description for line item #${idx + 1} or remove it.`);
          return;
        }
        preparedLineItems.push({
          description: desc.slice(0, 500),
          quantity: qty > 0 ? qty : 1,
          unit_price: unitPrice,
          tax_rate: taxRate,
          total_price: totalPrice,
          sort_order: preparedLineItems.length,
        });
      }

      const categoryId =
        working.category_id !== "" &&
        working.category_id !== null &&
        working.category_id !== undefined
          ? Number(working.category_id)
          : null;

      const payload = {
        merchant_name: merchantName,
        invoice_number: working.invoice_number.trim() || null,
        invoice_date: invoiceDate,
        currency: String(working.currency || "INR").trim().toUpperCase() || "INR",
        category_id: Number.isFinite(categoryId) ? categoryId : null,
        subtotal: round2(parseNonNegNumber(working.subtotal, 0)),
        cgst_amount: round2(parseNonNegNumber(working.cgst_amount, 0)),
        sgst_amount: round2(parseNonNegNumber(working.sgst_amount, 0)),
        igst_amount: round2(parseNonNegNumber(working.igst_amount, 0)),
        other_tax_amount: round2(parseNonNegNumber(working.other_tax_amount, 0)),
        total_tax: round2(parseNonNegNumber(working.total_tax, 0)),
        total_amount: round2(totalAmount),
        gstin: working.gstin.trim().toUpperCase() || null,
        payment_method: String(working.payment_method || "UPI").trim() || "UPI",
        notes: working.notes.trim() || null,
        line_items: preparedLineItems,
      };

      const prevAlertsMap = new Map(
        (Array.isArray(state.alerts) ? state.alerts : []).map((a) => [a.id, a])
      );

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Saving...";
      }

      try {
        const saved = isEdit
          ? await apiPut(`/api/expenses/${encodeURIComponent(existing.id)}`, payload)
          : await apiPost("/api/expenses", payload);

        await refreshAlertsBadge();
        surfaceNewBudgetAlerts(prevAlertsMap);

        closeFn();
        showToast(
          isEdit
            ? `Updated "${saved.merchant_name}" (${formatCurrency(
                saved.total_amount,
                saved.currency
              )}).`
            : `Added "${saved.merchant_name}" (${formatCurrency(
                saved.total_amount,
                saved.currency
              )}).`,
          "success"
        );
        if (!isEdit) {
          filters.page = 1;
        }
        await loadExpenses();
      } catch (err) {
        showErr(err?.message || "Failed to save expense.");
        if (submitBtn && dialogEl.isConnected) {
          submitBtn.disabled = false;
          submitBtn.textContent = isEdit ? "Save Changes" : "Save Expense";
        }
      }
    });
  });
}

function openDeleteExpenseModal(expense) {
  const html = `
    <div style="display:flex; flex-direction:column; gap:14px;">
      <div class="alert-box alert-danger" style="flex-direction:column; align-items:flex-start; gap:6px;">
        <strong>Delete this expense permanently?</strong>
        <span style="font-size:0.84rem;">
          This removes the ledger entry${
            expense.has_file ? " and deletes its stored invoice attachment" : ""
          }. Budget totals will automatically recalculate.
        </span>
      </div>

      <div class="card" style="background:var(--surface-2);">
        <div class="card-body" style="padding:12px 14px; font-size:0.88rem;">
          <div><strong>Merchant:</strong> ${escapeHtml(expense.merchant_name || "Unknown")}</div>
          ${
            expense.invoice_number
              ? `<div><strong>Invoice #:</strong> <span class="mono">${escapeHtml(
                  expense.invoice_number
                )}</span></div>`
              : ""
          }
          <div><strong>Date:</strong> ${escapeHtml(formatDate(expense.invoice_date))}</div>
          <div><strong>Total:</strong> ${escapeHtml(
            formatCurrency(expense.total_amount ?? 0, expense.currency)
          )}</div>
        </div>
      </div>

      <div class="modal-footer" style="margin:0 -20px -20px;">
        <button type="button" class="btn btn-secondary" data-modal-close>Cancel</button>
        <button type="button" id="btn-exp-confirm-delete" class="btn btn-danger">Delete Expense</button>
      </div>
    </div>
  `;

  openModal("Delete Expense", html, (dialogEl, closeFn) => {
    const deleteBtn = dialogEl.querySelector("#btn-exp-confirm-delete");
    const cancelBtn = dialogEl.querySelector("[data-modal-close]");

    deleteBtn?.addEventListener("click", async () => {
      if (deleteBtn) {
        deleteBtn.disabled = true;
        deleteBtn.textContent = "Deleting...";
      }
      if (cancelBtn) cancelBtn.disabled = true;

      try {
        await apiDelete(`/api/expenses/${encodeURIComponent(expense.id)}`);
        await refreshAlertsBadge();
        closeFn();
        showToast(`Deleted "${expense.merchant_name || "expense"}".`, "success");

        if (lastPageData && Array.isArray(lastPageData.items)) {
          if (lastPageData.items.length <= 1 && filters.page > 1) {
            filters.page -= 1;
          }
        }
        await loadExpenses();
      } catch (err) {
        showToast(err?.message || "Failed to delete expense.", "error");
        if (dialogEl.isConnected) {
          if (deleteBtn) {
            deleteBtn.disabled = false;
            deleteBtn.textContent = "Delete Expense";
          }
          if (cancelBtn) cancelBtn.disabled = false;
        }
      }
    });
  });
}

function bindLedgerEvents(ledgerMount) {
  if (!ledgerMount) return;

  ledgerMount.querySelectorAll("[data-sort-col]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const col = btn.getAttribute("data-sort-col");
      if (!col) return;
      if (filters.sort_by === col) {
        filters.sort_dir = filters.sort_dir === "asc" ? "desc" : "asc";
      } else {
        filters.sort_by = col;
        filters.sort_dir = col === "merchant_name" ? "asc" : "desc";
      }
      filters.page = 1;
      syncToolbarControlValues();
      loadExpenses();
    });
  });

  ledgerMount.querySelectorAll("[data-action]").forEach((btn) => {
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      const action = btn.getAttribute("data-action");
      const id = Number(btn.getAttribute("data-expense-id"));
      const expense = expenseMap.get(id);
      if (!expense) return;
      if (action === "view") {
        renderExpenseDetailModal(expense);
      } else if (action === "edit") {
        openExpenseFormModal("edit", expense);
      } else if (action === "delete") {
        scheduleUndoDelete(expense);
      }
    });
  });

  ledgerMount.querySelectorAll("[data-quick-cat-expense]").forEach((chip) => {
    chip.addEventListener("click", (event) => {
      event.stopPropagation();
      const id = Number(chip.getAttribute("data-quick-cat-expense"));
      const expense = expenseMap.get(id);
      if (expense) openCategoryQuickPicker(chip, expense);
    });
  });

  ledgerMount.querySelectorAll("[data-expense-id]").forEach((row) => {
    if (row.hasAttribute("data-action")) return;
    const openDetail = () => {
      const id = Number(row.getAttribute("data-expense-id"));
      const expense = expenseMap.get(id);
      if (expense) renderExpenseDetailModal(expense);
    };
    row.addEventListener("click", (event) => {
      if (event.target instanceof Element && event.target.closest("button, a, input, select")) {
        return;
      }
      openDetail();
    });
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        if (event.target instanceof Element && event.target.closest("button, a, input, select")) {
          return;
        }
        event.preventDefault();
        openDetail();
      }
    });
  });

  ledgerMount.querySelectorAll("[data-page]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextPage = Number(btn.getAttribute("data-page"));
      if (!Number.isInteger(nextPage) || nextPage < 1 || nextPage === filters.page) return;
      filters.page = nextPage;
      loadExpenses();
    });
  });

  ledgerMount.querySelector("#exp-page-size")?.addEventListener("change", (event) => {
    const nextSize = Number(event.target?.value || 20);
    if (!Number.isFinite(nextSize) || nextSize < 1) return;
    filters.page_size = nextSize;
    filters.page = 1;
    loadExpenses();
  });

  ledgerMount.querySelector("[data-empty-clear]")?.addEventListener("click", () => {
    resetAllFilters();
  });
  ledgerMount.querySelector("[data-empty-scan]")?.addEventListener("click", () => {
    navigateTo("scan");
  });
  ledgerMount.querySelector("[data-empty-add]")?.addEventListener("click", () => {
    openExpenseFormModal("create");
  });
}

function syncToolbarControlValues() {
  const qEl = $("exp-filter-q");
  const catEl = $("exp-filter-category");
  const startEl = $("exp-filter-start-date");
  const endEl = $("exp-filter-end-date");
  const currEl = $("exp-filter-currency");
  const taxEl = $("exp-filter-has-tax");
  const sortByEl = $("exp-filter-sort-by");
  const sortDirEl = $("exp-filter-sort-dir");

  if (qEl) qEl.value = filters.q;
  if (catEl) catEl.value = String(filters.category_id);
  if (startEl) startEl.value = filters.start_date;
  if (endEl) endEl.value = filters.end_date;
  if (currEl) currEl.value = filters.currency;
  if (taxEl) taxEl.value = filters.has_tax;
  if (sortByEl) sortByEl.value = filters.sort_by;
  if (sortDirEl) sortDirEl.value = filters.sort_dir;
}

function resetAllFilters() {
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  filters = { ...DEFAULT_FILTERS, page_size: filters.page_size || 20 };
  syncToolbarControlValues();
  loadExpenses();
}

async function loadExpenses() {
  const container = activeContainer;
  if (!container || !container.isConnected) return;

  const kpiMount = container.querySelector("#expenses-kpi-mount");
  const ledgerMount = container.querySelector("#expenses-ledger-mount");
  if (!kpiMount || !ledgerMount) return;

  const reqSeq = ++fetchSeq;

  if (!lastPageData) {
    ledgerMount.innerHTML = `<div class="card"><div class="card-body" style="display:flex; flex-direction:column; gap:10px;">${skeletonTableRowsHtml(
      5
    )}</div></div>`;
  }
  syncActiveFilterChips();

  try {
    const data = await apiGet("/api/expenses", buildFilterParams({ includePaging: true }));
    if (reqSeq !== fetchSeq || !container.isConnected) return;

    const total = Number(data?.total ?? 0);
    const pageSize = Number(data?.page_size ?? filters.page_size ?? 20);
    const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
    if (filters.page > totalPages && total > 0) {
      filters.page = totalPages;
      await loadExpenses();
      return;
    }

    lastPageData = data;
    expenseMap = new Map(
      (Array.isArray(data?.items) ? data.items : []).map((item) => [Number(item.id), item])
    );

    kpiMount.innerHTML = renderKpiStripHtml(data);
    ledgerMount.innerHTML = renderLedgerContentHtml(data);
    bindLedgerEvents(ledgerMount);
  } catch (err) {
    if (reqSeq !== fetchSeq || !container.isConnected) return;
    ledgerMount.innerHTML = `
      <div class="card">
        <div class="card-body">
          <div class="alert-box alert-danger">
            <span>${escapeHtml(err?.message || "Failed to load expenses.")}</span>
            <button type="button" id="btn-exp-retry-load" class="btn btn-secondary btn-sm">Retry</button>
          </div>
        </div>
      </div>
    `;
    ledgerMount
      .querySelector("#btn-exp-retry-load")
      ?.addEventListener("click", () => loadExpenses());
  }
}

async function handleExport(kind, buttonEl) {
  const isExcel = kind === "excel";
  const endpoint = isExcel ? "/api/exports/excel" : "/api/exports/pdf";
  const fallbackName = `expense_report_${todayIsoDate()}.${isExcel ? "xlsx" : "pdf"}`;
  const url = buildExportUrl(endpoint);

  const originalText = buttonEl ? buttonEl.textContent : "";
  if (buttonEl) {
    buttonEl.disabled = true;
    buttonEl.textContent = isExcel ? "Exporting Excel..." : "Exporting PDF...";
  }

  try {
    const savedName = await downloadAuthFile(url, fallbackName);
    showToast(`Exported "${savedName}".`, "success");
  } catch (err) {
    showToast(err?.message || `Failed to export ${isExcel ? "Excel" : "PDF"} report.`, "error");
  } finally {
    if (buttonEl && buttonEl.isConnected) {
      buttonEl.disabled = false;
      buttonEl.textContent = originalText;
    }
  }
}

/**
 * Render the Expenses Ledger & Invoice History View into the provided section container.
 * @param {HTMLElement} container
 */
export async function renderExpenses(container) {
  if (!container) return;

  ensureScopedStyles();
  cleanupDetailResources();
  closeCategoryQuickPicker();

  if (!pagehideFlushBound) {
    pagehideFlushBound = true;
    window.addEventListener("pagehide", flushPendingDeletesOnUnload);
  }
  if (!cmdkDetailListenerBound) {
    cmdkDetailListenerBound = true;
    window.addEventListener("expenses:open-detail", async (event) => {
      const targetId = Number(event?.detail?.id);
      if (!targetId) return;
      const existing = expenseMap.get(targetId);
      if (existing) {
        renderExpenseDetailModal(existing);
        return;
      }
      try {
        const fetched = await apiGet(`/api/expenses/${encodeURIComponent(targetId)}`);
        if (fetched?.id) {
          expenseMap.set(Number(fetched.id), fetched);
          renderExpenseDetailModal(fetched);
        }
      } catch {
        // Ignore missing invoice
      }
    });
  }

  const currentUserId = state.user?.id ?? null;
  if (currentUserId !== lastUserId) {
    lastUserId = currentUserId;
    filters = { ...DEFAULT_FILTERS };
    lastPageData = null;
    expenseMap.clear();
  }
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }

  activeContainer = container;

  container.innerHTML = `
    <!-- Header & Primary Actions Toolbar -->
    <div class="view-toolbar">
      <div>
        <h2 style="margin:0; font-size:1.15rem; font-weight:700;">Expenses Ledger &amp; Invoice History</h2>
        <p class="muted" style="margin:2px 0 0; font-size:0.85rem;">
          Search, audit GST breakdowns, inspect original receipts, and export filtered reports.
        </p>
      </div>
      <div class="toolbar-group">
        <button type="button" id="btn-exp-add-manual" class="btn btn-primary btn-sm">
          + Add Manual Expense
        </button>
        <button type="button" id="btn-exp-scan" class="btn btn-secondary btn-sm">
          + Scan Invoice
        </button>
        <button type="button" id="btn-exp-export-excel" class="btn btn-outline btn-sm">
          Export Excel (.xlsx)
        </button>
        <button type="button" id="btn-exp-export-pdf" class="btn btn-outline btn-sm">
          Export PDF (.pdf)
        </button>
      </div>
    </div>

    <!-- Search & Multi-Faceted Filter Card -->
    <div class="card">
      <div class="card-body">
        <div class="expenses-filter-grid">
          <div class="form-group">
            <label for="exp-filter-q" class="form-label">Search</label>
            <input
              type="search"
              id="exp-filter-q"
              class="form-control"
              value="${escapeHtml(filters.q)}"
              placeholder="Shop name, invoice #, notes, GSTIN..."
              autocomplete="off"
            />
          </div>

          <div class="form-group">
            <label for="exp-filter-category" class="form-label">Category</label>
            <select id="exp-filter-category" class="form-control">
              ${renderCategoryOptions(filters.category_id, "All Categories")}
            </select>
          </div>

          <div class="form-group">
            <label for="exp-filter-start-date" class="form-label">From Date</label>
            <input
              type="date"
              id="exp-filter-start-date"
              class="form-control"
              value="${escapeHtml(filters.start_date)}"
            />
          </div>

          <div class="form-group">
            <label for="exp-filter-end-date" class="form-label">To Date</label>
            <input
              type="date"
              id="exp-filter-end-date"
              class="form-control"
              value="${escapeHtml(filters.end_date)}"
            />
          </div>

          <div class="form-group">
            <label for="exp-filter-currency" class="form-label">Currency</label>
            <select id="exp-filter-currency" class="form-control">
              <option value="" ${filters.currency === "" ? "selected" : ""}>All</option>
              ${CURRENCY_OPTIONS.map(
                (code) =>
                  `<option value="${code}" ${
                    filters.currency === code ? "selected" : ""
                  }>${code}</option>`
              ).join("")}
            </select>
          </div>
        </div>

        <div class="expenses-filter-subrow">
          <div class="expenses-sort-group">
            <div class="form-group" style="min-width:165px;">
              <label for="exp-filter-has-tax" class="form-label">Tax / GST Filter</label>
              <select id="exp-filter-has-tax" class="form-control">
                <option value="" ${filters.has_tax === "" ? "selected" : ""}>All</option>
                <option value="true" ${filters.has_tax === "true" ? "selected" : ""}>With Tax/GST</option>
                <option value="false" ${filters.has_tax === "false" ? "selected" : ""}>No Tax</option>
              </select>
            </div>

            <div class="form-group" style="min-width:165px;">
              <label for="exp-filter-sort-by" class="form-label">Sort By</label>
              <select id="exp-filter-sort-by" class="form-control">
                <option value="invoice_date" ${
                  filters.sort_by === "invoice_date" ? "selected" : ""
                }>Invoice Date</option>
                <option value="total_amount" ${
                  filters.sort_by === "total_amount" ? "selected" : ""
                }>Total Amount</option>
                <option value="total_tax" ${
                  filters.sort_by === "total_tax" ? "selected" : ""
                }>Tax / GST</option>
                <option value="merchant_name" ${
                  filters.sort_by === "merchant_name" ? "selected" : ""
                }>Merchant Name</option>
                <option value="created_at" ${
                  filters.sort_by === "created_at" ? "selected" : ""
                }>Date Added</option>
              </select>
            </div>

            <div class="form-group" style="min-width:140px;">
              <label for="exp-filter-sort-dir" class="form-label">Order</label>
              <select id="exp-filter-sort-dir" class="form-control">
                <option value="desc" ${filters.sort_dir === "desc" ? "selected" : ""}>Descending</option>
                <option value="asc" ${filters.sort_dir === "asc" ? "selected" : ""}>Ascending</option>
              </select>
            </div>
          </div>

          <button type="button" id="btn-exp-clear-filters" class="btn btn-ghost btn-sm">
            Clear Filters
          </button>
        </div>
        <div id="expenses-active-chips" class="filter-chips-bar" style="margin-top:8px;"></div>
      </div>
    </div>

    <!-- Filtered Summary KPI Strip -->
    <div id="expenses-kpi-mount">
      ${renderKpiStripHtml(lastPageData || { items: [], total: 0, page: 1, page_size: filters.page_size, total_amount: 0, total_tax: 0 })}
    </div>

    <!-- Paginated Expenses Ledger / Cards -->
    <div id="expenses-ledger-mount"></div>
  `;

  // Bind toolbar actions
  container.querySelector("#btn-exp-add-manual")?.addEventListener("click", () => {
    openExpenseFormModal("create");
  });
  container.querySelector("#btn-exp-scan")?.addEventListener("click", () => {
    navigateTo("scan");
  });

  const excelBtn = container.querySelector("#btn-exp-export-excel");
  excelBtn?.addEventListener("click", () => handleExport("excel", excelBtn));

  const pdfBtn = container.querySelector("#btn-exp-export-pdf");
  pdfBtn?.addEventListener("click", () => handleExport("pdf", pdfBtn));

  // Bind search & filter controls
  const qInput = container.querySelector("#exp-filter-q");
  qInput?.addEventListener("input", () => {
    filters.q = String(qInput.value || "");
    filters.page = 1;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      loadExpenses();
    }, 280);
  });
  qInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      if (searchTimer) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      filters.q = String(qInput.value || "");
      filters.page = 1;
      loadExpenses();
    }
  });

  const bindInstantFilter = (selector, key) => {
    const el = container.querySelector(selector);
    el?.addEventListener("change", () => {
      filters[key] = String(el.value || "");
      filters.page = 1;
      loadExpenses();
    });
  };

  bindInstantFilter("#exp-filter-category", "category_id");
  bindInstantFilter("#exp-filter-start-date", "start_date");
  bindInstantFilter("#exp-filter-end-date", "end_date");
  bindInstantFilter("#exp-filter-currency", "currency");
  bindInstantFilter("#exp-filter-has-tax", "has_tax");
  bindInstantFilter("#exp-filter-sort-by", "sort_by");
  bindInstantFilter("#exp-filter-sort-dir", "sort_dir");

  container.querySelector("#btn-exp-clear-filters")?.addEventListener("click", () => {
    resetAllFilters();
  });

  await loadExpenses();
}
