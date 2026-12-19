/**
 * Editable OCR confirmation queue: split-pane preview, confidence highlights,
 * 3-tier duplicate warning & live recheck, category creation, and line-item editor.
 */

import { apiDelete, apiGet, apiPost, fetchAuthBlobUrl } from "./api.js";
import { renderScanner } from "./scanner.js";
import {
  escapeHtml,
  formatCurrency,
  formatDate,
  setState,
  state,
  subscribe,
} from "./state.js";
import {
  openModal,
  refreshAlertsBadge,
  refreshUserBootstrap,
  showToast,
  navigateTo,
} from "./app.js";
import { hapticPulse, playChime } from "./sound_haptics.js";

const SPLIT_STORAGE_KEY = "iet_review_split_pct";
let reviewShortcutsBound = false;

function readSplitPct() {
  try {
    const val = Number(localStorage.getItem(SPLIT_STORAGE_KEY));
    if (Number.isFinite(val) && val >= 28 && val <= 62) return val;
  } catch {
    // ignore
  }
  return 42;
}

function saveSplitPct(pct) {
  try {
    localStorage.setItem(SPLIT_STORAGE_KEY, String(pct.toFixed(1)));
  } catch {
    // ignore
  }
}

function prefersReducedMotion() {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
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

const previewBlobUrls = new Map();
const previewTransforms = new Map();
const draftEdits = new Map();

let lifecycleSubscribed = false;
let recheckTimer = null;
let recheckSeq = 0;
let isSubmitting = false;

function $(id) {
  return document.getElementById(id);
}

function round2(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

function parseNonNegNumber(value, fallback = 0) {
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

function cleanupDraftResources(draftId) {
  if (!draftId) return;
  const url = previewBlobUrls.get(draftId);
  if (url) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors
    }
    previewBlobUrls.delete(draftId);
  }
  previewTransforms.delete(draftId);
  draftEdits.delete(draftId);
}

function cleanupAllResources() {
  if (recheckTimer) {
    clearTimeout(recheckTimer);
    recheckTimer = null;
  }
  for (const url of previewBlobUrls.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore
    }
  }
  previewBlobUrls.clear();
  previewTransforms.clear();
  draftEdits.clear();
  isSubmitting = false;
}

function ensureLifecycleSubscription() {
  if (lifecycleSubscribed) return;
  lifecycleSubscribed = true;
  subscribe((nextState) => {
    if (!nextState.user) {
      cleanupAllResources();
    }
  });
}

function getWorkingDraft(draft) {
  if (draftEdits.has(draft.draft_id)) {
    return draftEdits.get(draft.draft_id);
  }

  const categories = Array.isArray(state.categories) ? state.categories : [];
  const suggestedId =
    draft.suggested_category_id !== null &&
    draft.suggested_category_id !== undefined &&
    categories.some((c) => Number(c.id) === Number(draft.suggested_category_id))
      ? Number(draft.suggested_category_id)
      : "";

  const working = {
    draft_id: draft.draft_id,
    merchant_name: String(draft.merchant_name || ""),
    invoice_number: draft.invoice_number ? String(draft.invoice_number) : "",
    invoice_date: normalizeDateInput(draft.invoice_date),
    currency: String(draft.currency || state.activeCurrency || "INR").toUpperCase() || "INR",
    category_id: suggestedId,
    payment_method: "UPI",
    gstin: draft.gstin ? String(draft.gstin) : "",
    subtotal: round2(draft.subtotal ?? 0),
    cgst_amount: round2(draft.cgst_amount ?? 0),
    sgst_amount: round2(draft.sgst_amount ?? 0),
    igst_amount: round2(draft.igst_amount ?? 0),
    other_tax_amount: round2(draft.other_tax_amount ?? 0),
    total_tax: round2(draft.total_tax ?? 0),
    total_amount: round2(draft.total_amount ?? 0),
    notes: "",
    line_items: Array.isArray(draft.line_items)
      ? draft.line_items.map((item, idx) => ({
          description: String(item.description || ""),
          quantity: Number(item.quantity ?? 1) || 1,
          unit_price: round2(item.unit_price ?? 0),
          tax_rate: round2(item.tax_rate ?? 0),
          total_price: round2(item.total_price ?? 0),
          sort_order: Number(item.sort_order ?? idx),
        }))
      : [],
    duplicate_override: false,
  };

  draftEdits.set(draft.draft_id, working);
  return working;
}

function getPreviewTransform(draftId) {
  if (!previewTransforms.has(draftId)) {
    previewTransforms.set(draftId, { zoom: 1, rotation: 0 });
  }
  return previewTransforms.get(draftId);
}

function getOcrSourceMeta(source) {
  const key = String(source || "").toLowerCase();
  if (key === "pdf_text") return { label: "PDF Text", cls: "badge-success" };
  if (key === "hybrid_ai") return { label: "Hybrid Vision AI", cls: "badge-success" };
  if (key === "windows_ocr") return { label: "Windows OCR", cls: "badge-primary" };
  if (key === "rapidocr") return { label: "RapidOCR", cls: "badge-primary" };
  return { label: source || "OCR", cls: "badge-neutral" };
}

function getConfidenceInfo(draft, fieldName) {
  const entry = draft?.confidences?.[fieldName];
  const level = String(entry?.level || "").toLowerCase();
  if (!["high", "medium", "low"].includes(level)) {
    return { level: "", reason: "" };
  }
  return { level, reason: String(entry?.reason || "") };
}

function renderConfidenceBadge(draft, fieldName) {
  const { level, reason } = getConfidenceInfo(draft, fieldName);
  if (!level) return "";
  return `<span class="conf-badge conf-${level}" title="${escapeHtml(reason || `${level} confidence`)}">${escapeHtml(level)}</span>`;
}

function getConfidenceGroupClass(draft, fieldName) {
  const { level } = getConfidenceInfo(draft, fieldName);
  return level ? `field-conf-${level}` : "";
}

function renderLowConfidenceHint(draft, fieldName) {
  const { level, reason } = getConfidenceInfo(draft, fieldName);
  if (level !== "low") return "";
  return `<span style="font-size:0.75rem; color:var(--danger);">${escapeHtml(
    reason || "Low OCR confidence — please verify manually."
  )}</span>`;
}

function renderCategoryOptions(selectedId) {
  const categories = Array.isArray(state.categories) ? state.categories : [];
  const options = ['<option value="">&mdash; Uncategorized &mdash;</option>'];
  for (const cat of categories) {
    const isSelected = selectedId !== "" && selectedId !== null && Number(cat.id) === Number(selectedId);
    options.push(
      `<option value="${escapeHtml(cat.id)}" ${isSelected ? "selected" : ""}>${escapeHtml(cat.name)}</option>`
    );
  }
  return options.join("");
}

function renderCategoryChip(draft) {
  if (!draft.suggested_category_name) {
    return `<span class="badge badge-neutral">No AI match</span>`;
  }
  const pct = Math.round(Number(draft.category_confidence || 0) * 100);
  const srcMap = {
    feedback: "Learned",
    rule: "Rule",
    ml: "ML",
  };
  const srcLabel = srcMap[String(draft.category_source || "").toLowerCase()] || "AI";
  return `<span class="badge badge-primary" title="Auto-categorization source: ${escapeHtml(
    draft.category_source || "ai"
  )}">${escapeHtml(srcLabel)}: ${escapeHtml(draft.suggested_category_name)} (${pct}%)</span>`;
}

function buildDuplicateBannerHtml(draft, working) {
  const matches = Array.isArray(draft.duplicate_matches) ? draft.duplicate_matches : [];
  if (matches.length === 0) {
    return "";
  }

  const top = matches[0];
  const simPct = Math.round(Number(top.similarity || 0) * 100);
  const extraMatchesHtml =
    matches.length > 1
      ? `
        <div style="font-size:0.8rem; color:var(--text-muted); border-top:1px solid var(--border); padding-top:8px;">
          <strong>Other matching expense${matches.length > 2 ? "s" : ""}:</strong>
          ${matches
            .slice(1)
            .map(
              (m) =>
                `#${escapeHtml(m.expense_id)} ${escapeHtml(m.merchant_name)} (${escapeHtml(
                  formatDate(m.invoice_date)
                )}, ${escapeHtml(formatCurrency(m.total_amount, m.currency))} &middot; ${escapeHtml(
                  m.reason
                )} ${Math.round(Number(m.similarity || 0) * 100)}%)`
            )
            .join(" | ")}
        </div>
      `
      : "";

  return `
    <div class="duplicate-banner" role="alert">
      <div class="duplicate-banner-header">
        <div class="duplicate-banner-title">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:20px; height:20px; flex-shrink:0;" aria-hidden="true">
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <span>Potential Duplicate Detected (${matches.length} match${matches.length === 1 ? "" : "es"})</span>
        </div>
        <div class="toolbar-group">
          <span class="badge badge-danger">${simPct}% similarity</span>
          <span class="badge badge-warning">${escapeHtml(top.reason)}</span>
        </div>
      </div>

      <div class="duplicate-compare">
        <div class="duplicate-compare-col">
          <h4>Current Draft</h4>
          <div><strong>Merchant:</strong> ${escapeHtml(working.merchant_name || "—")}</div>
          <div><strong>Invoice #:</strong> ${escapeHtml(working.invoice_number || "—")}</div>
          <div><strong>Date:</strong> ${escapeHtml(formatDate(working.invoice_date) || working.invoice_date)}</div>
          <div><strong>Total:</strong> ${escapeHtml(formatCurrency(working.total_amount, working.currency))}</div>
        </div>
        <div class="duplicate-compare-col">
          <h4>Existing Saved Expense #${escapeHtml(top.expense_id)}</h4>
          <div><strong>Merchant:</strong> ${escapeHtml(top.merchant_name)}</div>
          <div><strong>Invoice #:</strong> ${escapeHtml(top.invoice_number || "—")}</div>
          <div><strong>Date:</strong> ${escapeHtml(formatDate(top.invoice_date) || top.invoice_date)}</div>
          <div><strong>Total:</strong> ${escapeHtml(formatCurrency(top.total_amount, top.currency))}</div>
        </div>
      </div>

      ${extraMatchesHtml}

      <div class="duplicate-actions" style="justify-content:space-between;">
        <label class="checkbox-label">
          <input type="checkbox" id="chk-duplicate-override" ${working.duplicate_override ? "checked" : ""} />
          <span>Confirm &amp; Save Anyway (override duplicate warning)</span>
        </label>
        <div class="toolbar-group">
          <button type="button" id="btn-discard-duplicate" class="btn btn-danger btn-sm" ${isSubmitting ? "disabled" : ""}>
            Discard Duplicate
          </button>
          <button type="button" id="btn-confirm-override" class="btn btn-warning btn-sm" ${isSubmitting ? "disabled" : ""}>
            Confirm &amp; Save Anyway
          </button>
        </div>
      </div>
    </div>
  `;
}

function renderLineItemsRows(lineItems) {
  if (!Array.isArray(lineItems) || lineItems.length === 0) {
    return `
      <tr>
        <td colspan="6" class="muted" style="text-align:center; padding:16px;">
          No line items extracted. Click <strong>+ Add Line Item</strong> to add one manually.
        </td>
      </tr>
    `;
  }

  return lineItems
    .map(
      (item, idx) => `
      <tr data-line-idx="${idx}">
        <td style="min-width:170px;">
          <input
            type="text"
            class="form-control"
            data-line-field="description"
            data-line-idx="${idx}"
            value="${escapeHtml(item.description)}"
            placeholder="Item description"
            maxlength="500"
          />
        </td>
        <td style="width:82px;">
          <input
            type="number"
            class="form-control num-col"
            data-line-field="quantity"
            data-line-idx="${idx}"
            value="${escapeHtml(item.quantity)}"
            min="0"
            step="any"
          />
        </td>
        <td style="width:105px;">
          <input
            type="number"
            class="form-control num-col"
            data-line-field="unit_price"
            data-line-idx="${idx}"
            value="${escapeHtml(item.unit_price)}"
            min="0"
            step="0.01"
          />
        </td>
        <td style="width:86px;">
          <input
            type="number"
            class="form-control num-col"
            data-line-field="tax_rate"
            data-line-idx="${idx}"
            value="${escapeHtml(item.tax_rate)}"
            min="0"
            step="0.01"
          />
        </td>
        <td style="width:112px;">
          <input
            type="number"
            class="form-control num-col"
            data-line-field="total_price"
            data-line-idx="${idx}"
            value="${escapeHtml(item.total_price)}"
            min="0"
            step="0.01"
          />
        </td>
        <td style="width:44px; text-align:center;">
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            data-remove-line="${idx}"
            aria-label="Remove line item ${idx + 1}"
            title="Remove row"
          >
            &times;
          </button>
        </td>
      </tr>
    `
    )
    .join("");
}

function applyPreviewTransform(draftId) {
  const img = $("review-preview-img");
  const zoomLabel = $("review-zoom-label");
  const canvas = $("review-preview-canvas");
  const transform = getPreviewTransform(draftId);

  if (zoomLabel) {
    zoomLabel.textContent = `${Math.round(transform.zoom * 100)}%`;
  }
  if (!img) return;

  if (transform.zoom === 1) {
    img.style.width = "auto";
    img.style.maxWidth = "100%";
    img.style.maxHeight = "62vh";
  } else {
    img.style.maxWidth = "none";
    img.style.maxHeight = "none";
    img.style.width = `${Math.round(transform.zoom * 100)}%`;
  }

  img.style.transform = `rotate(${transform.rotation}deg)`;
  img.style.transformOrigin = "center center";

  if (canvas) {
    canvas.style.padding = transform.rotation % 180 !== 0 ? "48px" : "12px";
  }
}

async function loadPreviewImage(draft) {
  const canvas = $("review-preview-canvas");
  if (!canvas) return;

  if (!draft.preview_url) {
    canvas.innerHTML = `<span class="muted">No preview available for this draft.</span>`;
    return;
  }

  let blobUrl = previewBlobUrls.get(draft.draft_id);
  if (!blobUrl) {
    canvas.innerHTML = `
      <div style="display:flex; flex-direction:column; align-items:center; gap:8px;">
        <span class="spinner" aria-hidden="true"></span>
        <span class="muted" style="font-size:0.85rem;">Loading secure invoice preview...</span>
      </div>
    `;
    try {
      blobUrl = await fetchAuthBlobUrl(draft.preview_url);
      // Verify draft is still the currently displayed draft
      const currentDraft = state.reviewQueue?.[state.reviewIndex];
      if (!currentDraft || currentDraft.draft_id !== draft.draft_id) {
        if (!state.reviewQueue?.some((d) => d.draft_id === draft.draft_id)) {
          URL.revokeObjectURL(blobUrl);
        } else {
          previewBlobUrls.set(draft.draft_id, blobUrl);
        }
        return;
      }
      previewBlobUrls.set(draft.draft_id, blobUrl);
    } catch (err) {
      canvas.innerHTML = `
        <div style="text-align:center; padding:16px;">
          <p class="muted" style="margin:0 0 8px;">${escapeHtml(
            err?.message || "Failed to load invoice preview."
          )}</p>
          <button type="button" id="btn-retry-preview" class="btn btn-secondary btn-sm">Retry Preview</button>
        </div>
      `;
      $("btn-retry-preview")?.addEventListener("click", () => loadPreviewImage(draft));
      return;
    }
  }

  canvas.innerHTML = `<img id="review-preview-img" class="preview-img" src="${escapeHtml(
    blobUrl
  )}" alt="Preview of ${escapeHtml(draft.original_filename || "invoice")}" />`;
  applyPreviewTransform(draft.draft_id);
}

function bindDuplicateSlotActions(draft, working) {
  const slot = $("duplicate-warning-slot");
  if (!slot) return;
  slot.innerHTML = buildDuplicateBannerHtml(draft, working);

  const overrideCheckbox = $("chk-duplicate-override");
  overrideCheckbox?.addEventListener("change", () => {
    working.duplicate_override = Boolean(overrideCheckbox.checked);
  });

  $("btn-discard-duplicate")?.addEventListener("click", () => {
    discardCurrentDraft(draft);
  });

  $("btn-confirm-override")?.addEventListener("click", () => {
    working.duplicate_override = true;
    const chk = $("chk-duplicate-override");
    if (chk) chk.checked = true;
    confirmCurrentDraft(draft, true);
  });
}

function scheduleDuplicateRecheck(draft, working) {
  if (recheckTimer) {
    clearTimeout(recheckTimer);
  }
  recheckTimer = setTimeout(async () => {
    const merchant = working.merchant_name.trim();
    const invDate = working.invoice_date;
    const totalVal = Number(working.total_amount);
    if (!merchant || !/^\d{4}-\d{2}-\d{2}$/.test(invDate) || !Number.isFinite(totalVal)) {
      return;
    }

    const requestSeq = ++recheckSeq;
    const targetDraftId = draft.draft_id;

    try {
      const matches = await apiPost("/api/ocr/recheck-duplicate", {
        merchant_name: merchant,
        invoice_number: working.invoice_number.trim() || null,
        invoice_date: invDate,
        total_amount: totalVal,
        file_hash: draft.file_hash || null,
      });

      if (requestSeq !== recheckSeq) return;
      const activeDraft = state.reviewQueue?.[state.reviewIndex];
      if (!activeDraft || activeDraft.draft_id !== targetDraftId) return;

      const updatedMatches = Array.isArray(matches) ? matches : [];
      activeDraft.duplicate_matches = updatedMatches;
      if (updatedMatches.length === 0) {
        working.duplicate_override = false;
      }
      bindDuplicateSlotActions(activeDraft, working);
    } catch {
      // Non-fatal: keep existing duplicate matches on transient recheck failure
    }
  }, 400);
}

function openQuickCategoryModal(working) {
  const swatches = [
    "#4f46e5",
    "#10b981",
    "#f59e0b",
    "#ef4444",
    "#06b6d4",
    "#8b5cf6",
    "#ec4899",
    "#64748b",
  ];

  const html = `
    <form id="quick-category-form" style="display:flex; flex-direction:column; gap:14px;">
      <div class="form-group">
        <label for="quick-cat-name" class="form-label">Category Name</label>
        <input type="text" id="quick-cat-name" class="form-control" placeholder="e.g. Cloud Hosting, Subscriptions" maxlength="80" required />
      </div>
      <div class="form-grid-2">
        <div class="form-group">
          <label for="quick-cat-color" class="form-label">Accent Color</label>
          <div style="display:flex; align-items:center; gap:8px;">
            <input type="color" id="quick-cat-color" value="#4f46e5" style="width:42px; height:38px; padding:2px; border:1px solid var(--border-strong); border-radius:var(--radius-sm); background:var(--surface);" />
            <div style="display:flex; flex-wrap:wrap; gap:5px;">
              ${swatches
                .map(
                  (hex) =>
                    `<button type="button" data-color-swatch="${hex}" aria-label="Color ${hex}" style="width:20px; height:20px; border-radius:50%; border:1px solid var(--border-strong); background:${hex};"></button>`
                )
                .join("")}
            </div>
          </div>
        </div>
        <div class="form-group">
          <label for="quick-cat-icon" class="form-label">Icon Tag</label>
          <select id="quick-cat-icon" class="form-control">
            <option value="tag" selected>Tag</option>
            <option value="shopping-bag">Shopping</option>
            <option value="utensils">Dining</option>
            <option value="car">Travel &amp; Fuel</option>
            <option value="bolt">Utilities</option>
            <option value="heart">Healthcare</option>
            <option value="briefcase">Office / Work</option>
            <option value="film">Entertainment</option>
          </select>
        </div>
      </div>
      <div id="quick-cat-err" class="alert-box alert-danger hidden" role="alert"></div>
      <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:4px;">
        <button type="button" class="btn btn-secondary" data-modal-close>Cancel</button>
        <button type="submit" id="btn-save-quick-cat" class="btn btn-primary">Create Category</button>
      </div>
    </form>
  `;

  openModal("New Expense Category", html, (dialogEl, closeFn) => {
    const form = dialogEl.querySelector("#quick-category-form");
    const nameInput = dialogEl.querySelector("#quick-cat-name");
    const colorInput = dialogEl.querySelector("#quick-cat-color");
    const iconSelect = dialogEl.querySelector("#quick-cat-icon");
    const errBox = dialogEl.querySelector("#quick-cat-err");
    const saveBtn = dialogEl.querySelector("#btn-save-quick-cat");

    dialogEl.querySelectorAll("[data-color-swatch]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (colorInput) {
          colorInput.value = btn.getAttribute("data-color-swatch") || "#4f46e5";
        }
      });
    });

    nameInput?.focus();

    form?.addEventListener("submit", async (event) => {
      event.preventDefault();
      errBox?.classList.add("hidden");

      const name = String(nameInput?.value || "").trim();
      const color = String(colorInput?.value || "#4f46e5").trim() || "#4f46e5";
      const icon = String(iconSelect?.value || "tag").trim() || "tag";

      if (!name) {
        if (errBox) {
          errBox.textContent = "Please enter a category name.";
          errBox.classList.remove("hidden");
        }
        return;
      }

      if (saveBtn) saveBtn.disabled = true;
      try {
        const created = await apiPost("/api/categories/", { name, color, icon });
        const latestCategories = await apiGet("/api/categories/").catch(() => [
          ...(state.categories || []),
          created,
        ]);
        setState({ categories: Array.isArray(latestCategories) ? latestCategories : [created] });
        working.category_id = created.id;

        const categorySelect = $("review-category-id");
        if (categorySelect) {
          categorySelect.innerHTML = renderCategoryOptions(created.id);
          categorySelect.value = String(created.id);
        }

        closeFn();
        showToast(`Category "${created.name}" created & selected.`, "success");
      } catch (err) {
        if (errBox) {
          errBox.textContent = err?.message || "Could not create category.";
          errBox.classList.remove("hidden");
        }
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    });
  });
}

function setReviewActionsSubmitting(submitting) {
  isSubmitting = submitting;
  const buttonIds = [
    "btn-review-prev",
    "btn-review-next",
    "btn-back-to-upload",
    "btn-discard-draft",
    "btn-confirm-save",
    "btn-footer-discard",
    "btn-footer-confirm",
    "btn-discard-duplicate",
    "btn-confirm-override",
  ];
  for (const id of buttonIds) {
    const el = $(id);
    if (el) el.disabled = submitting;
  }
  document.querySelectorAll("#review-panel [data-queue-idx]").forEach((btn) => {
    btn.disabled = submitting;
  });
  const confirmTopBtn = $("btn-confirm-save");
  if (confirmTopBtn) {
    confirmTopBtn.innerHTML = submitting
      ? `<span class="spinner" style="width:14px; height:14px; border-width:2px; border-top-color:#fff;" aria-hidden="true"></span><span>Saving...</span>`
      : `<span>Confirm &amp; Save</span>`;
  }
  const confirmFooterBtn = $("btn-footer-confirm");
  if (confirmFooterBtn) {
    confirmFooterBtn.textContent = submitting ? "Saving..." : "Confirm & Save Expense";
  }
}

async function discardCurrentDraft(draft) {
  if (isSubmitting) return;
  setReviewActionsSubmitting(true);

  try {
    await apiDelete(`/api/ocr/drafts/${encodeURIComponent(draft.draft_id)}`);
    cleanupDraftResources(draft.draft_id);

    const remaining = (state.reviewQueue || []).filter((d) => d.draft_id !== draft.draft_id);
    const nextIndex = remaining.length === 0 ? 0 : Math.min(state.reviewIndex || 0, remaining.length - 1);
    setState({ reviewQueue: remaining, reviewIndex: nextIndex });

    setReviewActionsSubmitting(false);
    showToast(`Discarded draft "${draft.original_filename || draft.merchant_name}".`, "info");

    if (remaining.length === 0) {
      $("review-panel")?.classList.add("hidden");
      $("scanner-panel")?.classList.remove("hidden");
      await renderScanner();
    } else {
      await renderReviewQueue();
    }
  } catch (err) {
    setReviewActionsSubmitting(false);
    showToast(err?.message || "Failed to discard draft.", "error");
  }
}

async function confirmCurrentDraft(draft, forceOverride = false) {
  if (isSubmitting) return;
  const working = getWorkingDraft(draft);

  const merchantName = working.merchant_name.trim();
  const invoiceNumber = working.invoice_number.trim();
  const invoiceDate = String(working.invoice_date || "").trim();
  const currency = String(working.currency || "INR").trim().toUpperCase() || "INR";
  const gstin = working.gstin.trim().toUpperCase();
  const totalAmount = Number(working.total_amount);

  if (!merchantName) {
    showToast("Merchant name is required before saving.", "warning");
    $("review-merchant-name")?.focus();
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) {
    showToast("Please enter a valid invoice date (YYYY-MM-DD).", "warning");
    $("review-invoice-date")?.focus();
    return;
  }
  if (!Number.isFinite(totalAmount) || totalAmount < 0) {
    showToast("Total amount must be a valid non-negative number.", "warning");
    $("review-total-amount")?.focus();
    return;
  }

  const hasDuplicates = Array.isArray(draft.duplicate_matches) && draft.duplicate_matches.length > 0;
  const duplicateOverride = Boolean(forceOverride || working.duplicate_override);
  if (hasDuplicates && !duplicateOverride) {
    showToast(
      "Potential duplicate detected. Tick 'Confirm & Save Anyway' or discard the duplicate draft.",
      "warning"
    );
    const slot = $("duplicate-warning-slot");
    slot?.scrollIntoView({ behavior: "smooth", block: "center" });
    $("chk-duplicate-override")?.focus();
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
      showToast(`Please enter a description for line item #${idx + 1} or remove it.`, "warning");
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
    working.category_id !== "" && working.category_id !== null && working.category_id !== undefined
      ? Number(working.category_id)
      : null;

  const payload = {
    draft_id: draft.draft_id,
    predicted_category_name: draft.suggested_category_name || null,
    duplicate_override: duplicateOverride,
    merchant_name: merchantName,
    invoice_number: invoiceNumber || null,
    invoice_date: invoiceDate,
    currency,
    category_id: Number.isFinite(categoryId) ? categoryId : null,
    subtotal: round2(parseNonNegNumber(working.subtotal, 0)),
    cgst_amount: round2(parseNonNegNumber(working.cgst_amount, 0)),
    sgst_amount: round2(parseNonNegNumber(working.sgst_amount, 0)),
    igst_amount: round2(parseNonNegNumber(working.igst_amount, 0)),
    other_tax_amount: round2(parseNonNegNumber(working.other_tax_amount, 0)),
    total_tax: round2(parseNonNegNumber(working.total_tax, 0)),
    total_amount: round2(totalAmount),
    gstin: gstin || null,
    payment_method: String(working.payment_method || "UPI").trim() || "UPI",
    notes: working.notes.trim() || null,
    line_items: preparedLineItems,
  };

  const prevAlertsMap = new Map(
    (Array.isArray(state.alerts) ? state.alerts : []).map((a) => [a.id, a])
  );

  setReviewActionsSubmitting(true);

  try {
    const saved = await apiPost("/api/expenses/confirm", payload);
    await refreshAlertsBadge();

    const currentAlerts = Array.isArray(state.alerts) ? state.alerts : [];
    for (const alert of currentAlerts) {
      const prev = prevAlertsMap.get(alert.id);
      if (!prev || prev.message !== alert.message || prev.level !== alert.level) {
        const toastType =
          String(alert.level || "").toLowerCase() === "exceeded" ? "error" : "warning";
        showToast(`${alert.title}: ${alert.message}`, toastType);
      }
    }

    cleanupDraftResources(draft.draft_id);
    playChime("save");
    hapticPulse(14);

    // Animated Verified & Saved stamp feedback before advancing queue
    const previewCanvas = $("review-preview-canvas");
    if (previewCanvas && !prefersReducedMotion()) {
      const overlay = document.createElement("div");
      overlay.className = "verified-stamp-overlay";
      overlay.innerHTML = `
        <div class="verified-stamp">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="20 6 9 17 4 12" />
          </svg>
          <span>VERIFIED &amp; SAVED</span>
        </div>
      `;
      previewCanvas.appendChild(overlay);
      await new Promise((resolve) => setTimeout(resolve, 440));
    }

    const remaining = (state.reviewQueue || []).filter((d) => d.draft_id !== draft.draft_id);
    const nextIndex =
      remaining.length === 0 ? 0 : Math.min(state.reviewIndex || 0, remaining.length - 1);
    setState({ reviewQueue: remaining, reviewIndex: nextIndex });

    setReviewActionsSubmitting(false);
    showToast(
      `Saved ${saved.merchant_name} (${formatCurrency(saved.total_amount, saved.currency)}).`,
      "success"
    );

    if (remaining.length === 0) {
      $("review-panel")?.classList.add("hidden");
      $("scanner-panel")?.classList.remove("hidden");
      await refreshUserBootstrap();
      await navigateTo("dashboard");
    } else {
      await renderReviewQueue();
    }
  } catch (err) {
    setReviewActionsSubmitting(false);
    showToast(err?.message || "Failed to confirm & save expense.", "error");
  }
}

/**
 * Render the OCR review queue & editable confirmation workspace into #review-panel.
 */
export async function renderReviewQueue() {
  ensureLifecycleSubscription();

  const reviewPanel = $("review-panel");
  const scannerPanel = $("scanner-panel");
  if (!reviewPanel) return;

  const queue = Array.isArray(state.reviewQueue) ? state.reviewQueue : [];
  if (queue.length === 0) {
    reviewPanel.classList.add("hidden");
    reviewPanel.innerHTML = "";
    scannerPanel?.classList.remove("hidden");
    await renderScanner();
    return;
  }

  const safeIndex = Math.max(0, Math.min(Number(state.reviewIndex || 0), queue.length - 1));
  if (safeIndex !== state.reviewIndex) {
    setState({ reviewIndex: safeIndex });
  }

  scannerPanel?.classList.add("hidden");
  reviewPanel.classList.remove("hidden");

  const draft = queue[safeIndex];
  const working = getWorkingDraft(draft);
  const transform = getPreviewTransform(draft.draft_id);
  const ocrMeta = getOcrSourceMeta(draft.ocr_source);

  const currencyChoices = [...CURRENCY_OPTIONS];
  if (working.currency && !currencyChoices.includes(working.currency)) {
    currencyChoices.unshift(working.currency);
  }

  const paymentChoices = [...PAYMENT_METHODS];
  if (working.payment_method && !paymentChoices.includes(working.payment_method)) {
    paymentChoices.unshift(working.payment_method);
  }

  const pillsHtml = queue
    .map((item, idx) => {
      const hasDup = Array.isArray(item.duplicate_matches) && item.duplicate_matches.length > 0;
      const itemEdits = draftEdits.get(item.draft_id);
      const label = (itemEdits?.merchant_name || item.merchant_name || `Invoice ${idx + 1}`).slice(
        0,
        18
      );
      return `
        <button
          type="button"
          class="queue-pill ${idx === safeIndex ? "active" : ""}"
          data-queue-idx="${idx}"
          title="${escapeHtml(item.original_filename || label)}"
          ${isSubmitting ? "disabled" : ""}
        >
          #${idx + 1} ${escapeHtml(label)}${hasDup ? " !" : ""}
        </button>
      `;
    })
    .join("");

  const warningsHtml =
    Array.isArray(draft.warnings) && draft.warnings.length > 0
      ? `
        <div class="alert-box alert-warning" style="flex-direction:column; align-items:flex-start; gap:6px;">
          <strong>OCR Parser Warnings</strong>
          <ul style="margin:0; padding-left:18px; font-size:0.82rem;">
            ${draft.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}
          </ul>
        </div>
      `
      : "";

  const reviewFields = [
    "merchant_name",
    "invoice_number",
    "invoice_date",
    "total_amount",
    "total_tax",
    "gstin",
  ];
  const needsAttentionCount = reviewFields.filter((f) => {
    const lvl = getConfidenceInfo(draft, f).level;
    return lvl === "low" || lvl === "medium";
  }).length;
  const smartBannerHtml =
    needsAttentionCount === 0
      ? `
        <div class="smart-review-banner" role="status">
          <div style="display:flex; align-items:center; gap:9px;">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="var(--primary-text)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>
            <span><strong>All clear</strong> — every extracted field looks high-confidence. Give it a quick glance and confirm.</span>
          </div>
          <kbd class="kbd-chip">Ctrl+↵</kbd>
        </div>
      `
      : `
        <div class="smart-review-banner needs-review" role="status">
          <div style="display:flex; align-items:center; gap:10px;">
            <span class="pulse-dot" aria-hidden="true"></span>
            <span><strong>${needsAttentionCount} field${needsAttentionCount === 1 ? "" : "s"} need${needsAttentionCount === 1 ? "s" : ""} your eyes</strong> — highlighted below before saving.</span>
          </div>
          <kbd class="kbd-chip">Ctrl+↵</kbd>
        </div>
      `;
  const splitPct = readSplitPct();

  reviewPanel.innerHTML = `
    <div style="display:flex; flex-direction:column; gap:16px;">
      <div class="guided-ribbon" aria-label="Invoice verification progress">
        <div class="guided-step is-done">
          <span class="guided-step-num">&#10003;</span>
          <span>Drop or Capture</span>
        </div>
        <div class="guided-line" aria-hidden="true"></div>
        <div class="guided-step is-active">
          <span class="guided-step-num">2</span>
          <span>Quick Verify (${safeIndex + 1} of ${queue.length})</span>
        </div>
        <div class="guided-line" aria-hidden="true"></div>
        <div class="guided-step">
          <span class="guided-step-num">3</span>
          <span>Saved &amp; Tracked</span>
        </div>
      </div>

      <!-- Queue Stepper Header -->
      <div class="review-stepper">
        <div class="toolbar-group">
          <span class="badge badge-primary" style="font-size:0.82rem;">
            Invoice ${safeIndex + 1} of ${queue.length}
          </span>
          <span class="muted" style="font-size:0.86rem; max-width:260px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${escapeHtml(
            draft.original_filename
          )}">
            ${escapeHtml(draft.original_filename)}
          </span>
        </div>

        <div class="queue-pills" role="tablist" aria-label="Queued invoices">
          ${pillsHtml}
        </div>

        <div class="toolbar-group">
          <button type="button" id="btn-review-prev" class="btn btn-secondary btn-sm" ${
            safeIndex <= 0 || isSubmitting ? "disabled" : ""
          }>
            Prev
          </button>
          <button type="button" id="btn-review-next" class="btn btn-secondary btn-sm" ${
            safeIndex >= queue.length - 1 || isSubmitting ? "disabled" : ""
          }>
            Next
          </button>
          <button type="button" id="btn-back-to-upload" class="btn btn-outline btn-sm" ${
            isSubmitting ? "disabled" : ""
          }>
            Back to Upload
          </button>
          <button type="button" id="btn-discard-draft" class="btn btn-danger btn-sm" ${
            isSubmitting ? "disabled" : ""
          }>
            Discard Draft
          </button>
          <button type="button" id="btn-confirm-save" class="btn btn-primary btn-sm" ${
            isSubmitting ? "disabled" : ""
          }>
            ${
              isSubmitting
                ? `<span class="spinner" style="width:14px; height:14px; border-width:2px; border-top-color:#fff;" aria-hidden="true"></span><span>Saving...</span>`
                : `<span>Confirm &amp; Save</span>`
            }
          </button>
        </div>
      </div>

      <!-- Resizable Split-Pane Review Body -->
      <div id="review-split-container" class="review-layout" style="--review-split-pct:${splitPct}%;">
        <!-- Left Pane: Authenticated Preview + OCR Metadata -->
        <div class="review-preview-pane">
          <div class="review-preview-sticky">
            <div class="card">
              <div class="card-header">
                <div class="preview-toolbar" style="width:100%;">
                  <span class="badge ${ocrMeta.cls}">${escapeHtml(ocrMeta.label)}</span>
                  <div class="toolbar-group" style="gap:6px;">
                    <button type="button" id="btn-preview-zoom-out" class="btn btn-secondary btn-xs" title="Zoom Out (Alt+-)">&minus;</button>
                    <span id="review-zoom-label" class="mono" style="font-size:0.78rem; min-width:44px; text-align:center;">
                      ${Math.round(transform.zoom * 100)}%
                    </span>
                    <button type="button" id="btn-preview-zoom-in" class="btn btn-secondary btn-xs" title="Zoom In (Alt+=)">+</button>
                    <button type="button" id="btn-preview-reset" class="btn btn-ghost btn-xs">Reset</button>
                    <button type="button" id="btn-preview-rotate" class="btn btn-secondary btn-xs" title="Rotate 90 degrees (Alt+R)">Rotate 90&deg;</button>
                  </div>
                </div>
              </div>
              <div class="card-body">
                <div id="review-preview-canvas" class="preview-canvas">
                  <span class="spinner" aria-label="Loading preview"></span>
                </div>
              </div>
            </div>

            ${warningsHtml}

            <details class="raw-ocr-details">
              <summary>Raw OCR Text (${escapeHtml((draft.raw_ocr_text || "").length)} chars)</summary>
              <pre>${escapeHtml(draft.raw_ocr_text || "(No OCR text extracted)")}</pre>
            </details>
          </div>
        </div>

        <div id="review-split-handle" class="split-handle" role="separator" aria-orientation="vertical" aria-label="Drag to resize preview and form panes" title="Drag to resize panes"></div>

        <!-- Right Pane: Editable Confirmation Form -->
        <div class="review-form-pane">
          <form id="review-confirm-form" style="display:flex; flex-direction:column; flex:1;" novalidate>
            <div class="review-form-scroll">
              ${smartBannerHtml}
              <div id="duplicate-warning-slot">
                ${buildDuplicateBannerHtml(draft, working)}
              </div>

              <div>
                <h2 class="card-title">Verify &amp; Edit Extracted Details</h2>
                <p class="card-subtitle">
                  Confirm totals, tax breakdown, and category. Keyboard: <kbd class="kbd-chip">Ctrl+↵</kbd> Save · <kbd class="kbd-chip">Alt+R</kbd> Rotate
                </p>
              </div>
              <!-- Merchant & Invoice Metadata -->
              <div class="form-grid-2">
                <div class="form-group ${getConfidenceGroupClass(draft, "merchant_name")}">
                  <div class="form-label-row">
                    <label for="review-merchant-name" class="form-label">Merchant Name *</label>
                    ${renderConfidenceBadge(draft, "merchant_name")}
                  </div>
                  <input
                    type="text"
                    id="review-merchant-name"
                    class="form-control"
                    value="${escapeHtml(working.merchant_name)}"
                    maxlength="255"
                    required
                  />
                  ${renderLowConfidenceHint(draft, "merchant_name")}
                </div>

                <div class="form-group ${getConfidenceGroupClass(draft, "invoice_number")}">
                  <div class="form-label-row">
                    <label for="review-invoice-number" class="form-label">Invoice Number</label>
                    ${renderConfidenceBadge(draft, "invoice_number")}
                  </div>
                  <input
                    type="text"
                    id="review-invoice-number"
                    class="form-control"
                    value="${escapeHtml(working.invoice_number)}"
                    placeholder="Optional"
                    maxlength="120"
                  />
                  ${renderLowConfidenceHint(draft, "invoice_number")}
                </div>
              </div>

              <div class="form-grid-3">
                <div class="form-group ${getConfidenceGroupClass(draft, "invoice_date")}">
                  <div class="form-label-row">
                    <label for="review-invoice-date" class="form-label">Invoice Date *</label>
                    ${renderConfidenceBadge(draft, "invoice_date")}
                  </div>
                  <input
                    type="date"
                    id="review-invoice-date"
                    class="form-control"
                    value="${escapeHtml(working.invoice_date)}"
                    required
                  />
                  ${renderLowConfidenceHint(draft, "invoice_date")}
                </div>

                <div class="form-group">
                  <label for="review-currency" class="form-label">Currency</label>
                  <select id="review-currency" class="form-control">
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
                  <label for="review-payment-method" class="form-label">Payment Method</label>
                  <select id="review-payment-method" class="form-control">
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

              <!-- Category & GSTIN -->
              <div class="form-grid-2">
                <div class="form-group">
                  <div class="form-label-row">
                    <label for="review-category-id" class="form-label">Category</label>
                    ${renderCategoryChip(draft)}
                  </div>
                  <div class="input-with-action">
                    <select id="review-category-id" class="form-control">
                      ${renderCategoryOptions(working.category_id)}
                    </select>
                    <button type="button" id="btn-new-category" class="btn btn-secondary btn-sm">+ New</button>
                  </div>
                </div>

                <div class="form-group ${getConfidenceGroupClass(draft, "gstin")}">
                  <div class="form-label-row">
                    <label for="review-gstin" class="form-label">Supplier GSTIN</label>
                    ${renderConfidenceBadge(draft, "gstin")}
                  </div>
                  <input
                    type="text"
                    id="review-gstin"
                    class="form-control mono"
                    value="${escapeHtml(working.gstin)}"
                    placeholder="e.g. 29ABCDE1234F1Z5"
                    maxlength="20"
                  />
                  ${renderLowConfidenceHint(draft, "gstin")}
                </div>
              </div>

              <!-- Tax Breakdown -->
              <div class="tax-grid">
                <div class="form-group">
                  <label for="review-cgst" class="form-label">CGST</label>
                  <input type="number" id="review-cgst" class="form-control num-col" value="${escapeHtml(
                    working.cgst_amount
                  )}" min="0" step="0.01" />
                </div>
                <div class="form-group">
                  <label for="review-sgst" class="form-label">SGST</label>
                  <input type="number" id="review-sgst" class="form-control num-col" value="${escapeHtml(
                    working.sgst_amount
                  )}" min="0" step="0.01" />
                </div>
                <div class="form-group">
                  <label for="review-igst" class="form-label">IGST</label>
                  <input type="number" id="review-igst" class="form-control num-col" value="${escapeHtml(
                    working.igst_amount
                  )}" min="0" step="0.01" />
                </div>
                <div class="form-group">
                  <label for="review-other-tax" class="form-label">Other Tax</label>
                  <input type="number" id="review-other-tax" class="form-control num-col" value="${escapeHtml(
                    working.other_tax_amount
                  )}" min="0" step="0.01" />
                </div>
              </div>

              <!-- Subtotal, Total Tax, Grand Total -->
              <div class="form-grid-3">
                <div class="form-group">
                  <label for="review-subtotal" class="form-label">Subtotal</label>
                  <input type="number" id="review-subtotal" class="form-control num-col" value="${escapeHtml(
                    working.subtotal
                  )}" min="0" step="0.01" />
                </div>

                <div class="form-group ${getConfidenceGroupClass(draft, "total_tax")}">
                  <div class="form-label-row">
                    <label for="review-total-tax" class="form-label">Total Tax</label>
                    ${renderConfidenceBadge(draft, "total_tax")}
                  </div>
                  <input type="number" id="review-total-tax" class="form-control num-col" value="${escapeHtml(
                    working.total_tax
                  )}" min="0" step="0.01" />
                  ${renderLowConfidenceHint(draft, "total_tax")}
                </div>

                <div class="form-group ${getConfidenceGroupClass(draft, "total_amount")}">
                  <div class="form-label-row">
                    <label for="review-total-amount" class="form-label">Total Amount *</label>
                    ${renderConfidenceBadge(draft, "total_amount")}
                  </div>
                  <input type="number" id="review-total-amount" class="form-control num-col" value="${escapeHtml(
                    working.total_amount
                  )}" min="0" step="0.01" required />
                  <button type="button" id="btn-autosum-total" class="btn btn-secondary btn-xs" style="align-self:flex-start;" title="Set Total = Subtotal + Total Tax">
                    Auto-sum Subtotal + Tax
                  </button>
                  ${renderLowConfidenceHint(draft, "total_amount")}
                </div>
              </div>

              <!-- Dynamic Editable Line Items Table -->
              <div style="display:flex; flex-direction:column; gap:10px;">
                <div class="section-header">
                  <h3 class="card-title" style="font-size:0.95rem;">Line Items</h3>
                  <div class="toolbar-group">
                    <button type="button" id="btn-sum-items-subtotal" class="btn btn-ghost btn-xs" title="Calculate Subtotal from line items">
                      Sum Items &rarr; Subtotal
                    </button>
                    <button type="button" id="btn-add-line-item" class="btn btn-secondary btn-xs">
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
                    <tbody id="review-line-items-body">
                      ${renderLineItemsRows(working.line_items)}
                    </tbody>
                  </table>
                </div>
              </div>

              <!-- Notes -->
              <div class="form-group">
                <label for="review-notes" class="form-label">Notes</label>
                <textarea id="review-notes" class="textarea" placeholder="Optional expense memo, project code, or reimbursement note...">${escapeHtml(
                  working.notes
                )}</textarea>
              </div>
            </div>

            <div class="review-sticky-bar">
              <button type="button" id="btn-footer-discard" class="btn btn-danger btn-sm pressable" ${
                isSubmitting ? "disabled" : ""
              }>
                Discard Draft
              </button>
              <div class="toolbar-group">
                <span class="muted" style="font-size:0.76rem;">${escapeHtml(draft.suggested_category_name || "Uncategorized")}</span>
                <button type="submit" id="btn-footer-confirm" class="btn btn-primary pressable" ${
                  isSubmitting ? "disabled" : ""
                }>
                  <span>Confirm &amp; Save</span>
                  <kbd class="kbd-chip" style="background:rgba(0,0,0,0.18); border-color:rgba(255,255,255,0.22); color:#fff;">Ctrl+↵</kbd>
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </div>
  `;

  // Load authenticated preview image
  loadPreviewImage(draft);

  // Bind duplicate banner actions
  bindDuplicateSlotActions(draft, working);

  // Stepper & queue pill navigation
  reviewPanel.querySelectorAll("[data-queue-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (isSubmitting) return;
      const targetIdx = Number(btn.getAttribute("data-queue-idx"));
      if (Number.isInteger(targetIdx) && targetIdx >= 0 && targetIdx < queue.length && targetIdx !== safeIndex) {
        setState({ reviewIndex: targetIdx });
        renderReviewQueue();
      }
    });
  });

  $("btn-review-prev")?.addEventListener("click", () => {
    if (isSubmitting || safeIndex <= 0) return;
    setState({ reviewIndex: safeIndex - 1 });
    renderReviewQueue();
  });

  $("btn-review-next")?.addEventListener("click", () => {
    if (isSubmitting || safeIndex >= queue.length - 1) return;
    setState({ reviewIndex: safeIndex + 1 });
    renderReviewQueue();
  });

  $("btn-back-to-upload")?.addEventListener("click", () => {
    if (isSubmitting) return;
    reviewPanel.classList.add("hidden");
    scannerPanel?.classList.remove("hidden");
    renderScanner();
  });

  $("btn-discard-draft")?.addEventListener("click", () => discardCurrentDraft(draft));
  $("btn-footer-discard")?.addEventListener("click", () => discardCurrentDraft(draft));
  $("btn-confirm-save")?.addEventListener("click", () => confirmCurrentDraft(draft));

  $("review-confirm-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    confirmCurrentDraft(draft);
  });

  // Preview Zoom & Rotate controls
  $("btn-preview-zoom-in")?.addEventListener("click", () => {
    const t = getPreviewTransform(draft.draft_id);
    t.zoom = Math.min(3, +(t.zoom + 0.25).toFixed(2));
    applyPreviewTransform(draft.draft_id);
  });

  $("btn-preview-zoom-out")?.addEventListener("click", () => {
    const t = getPreviewTransform(draft.draft_id);
    t.zoom = Math.max(0.5, +(t.zoom - 0.25).toFixed(2));
    applyPreviewTransform(draft.draft_id);
  });

  $("btn-preview-reset")?.addEventListener("click", () => {
    const t = getPreviewTransform(draft.draft_id);
    t.zoom = 1;
    t.rotation = 0;
    applyPreviewTransform(draft.draft_id);
  });

  $("btn-preview-rotate")?.addEventListener("click", () => {
    const t = getPreviewTransform(draft.draft_id);
    t.rotation = (t.rotation + 90) % 360;
    applyPreviewTransform(draft.draft_id);
  });

  // Form field bindings
  $("review-merchant-name")?.addEventListener("input", (event) => {
    working.merchant_name = String(event.target?.value || "");
    scheduleDuplicateRecheck(draft, working);
  });

  $("review-invoice-number")?.addEventListener("input", (event) => {
    working.invoice_number = String(event.target?.value || "");
    scheduleDuplicateRecheck(draft, working);
  });

  $("review-invoice-date")?.addEventListener("change", (event) => {
    working.invoice_date = String(event.target?.value || "");
    scheduleDuplicateRecheck(draft, working);
  });

  $("review-currency")?.addEventListener("change", (event) => {
    working.currency = String(event.target?.value || "INR").toUpperCase();
  });

  $("review-payment-method")?.addEventListener("change", (event) => {
    working.payment_method = String(event.target?.value || "UPI");
  });

  $("review-category-id")?.addEventListener("change", (event) => {
    const val = event.target?.value;
    working.category_id = val ? Number(val) : "";
  });

  $("btn-new-category")?.addEventListener("click", () => {
    openQuickCategoryModal(working);
  });

  $("review-gstin")?.addEventListener("input", (event) => {
    working.gstin = String(event.target?.value || "").toUpperCase();
  });

  const recalcTaxSum = () => {
    const sum = round2(
      parseNonNegNumber(working.cgst_amount, 0) +
        parseNonNegNumber(working.sgst_amount, 0) +
        parseNonNegNumber(working.igst_amount, 0) +
        parseNonNegNumber(working.other_tax_amount, 0)
    );
    working.total_tax = sum;
    const taxInput = $("review-total-tax");
    if (taxInput) taxInput.value = String(sum);
  };

  $("review-cgst")?.addEventListener("input", (event) => {
    working.cgst_amount = parseNonNegNumber(event.target?.value, 0);
    recalcTaxSum();
  });
  $("review-sgst")?.addEventListener("input", (event) => {
    working.sgst_amount = parseNonNegNumber(event.target?.value, 0);
    recalcTaxSum();
  });
  $("review-igst")?.addEventListener("input", (event) => {
    working.igst_amount = parseNonNegNumber(event.target?.value, 0);
    recalcTaxSum();
  });
  $("review-other-tax")?.addEventListener("input", (event) => {
    working.other_tax_amount = parseNonNegNumber(event.target?.value, 0);
    recalcTaxSum();
  });

  $("review-subtotal")?.addEventListener("input", (event) => {
    working.subtotal = parseNonNegNumber(event.target?.value, 0);
  });

  $("review-total-tax")?.addEventListener("input", (event) => {
    working.total_tax = parseNonNegNumber(event.target?.value, 0);
  });

  $("review-total-amount")?.addEventListener("input", (event) => {
    working.total_amount = parseNonNegNumber(event.target?.value, 0);
    scheduleDuplicateRecheck(draft, working);
  });

  $("btn-autosum-total")?.addEventListener("click", () => {
    const summed = round2(
      parseNonNegNumber(working.subtotal, 0) + parseNonNegNumber(working.total_tax, 0)
    );
    working.total_amount = summed;
    const totalInput = $("review-total-amount");
    if (totalInput) totalInput.value = String(summed);
    scheduleDuplicateRecheck(draft, working);
  });

  $("review-notes")?.addEventListener("input", (event) => {
    working.notes = String(event.target?.value || "");
  });

  // Dynamic Line Items Table bindings
  const rebindLineItemsTable = () => {
    const tbody = $("review-line-items-body");
    if (!tbody) return;
    tbody.innerHTML = renderLineItemsRows(working.line_items);

    tbody.querySelectorAll("[data-line-field]").forEach((input) => {
      input.addEventListener("input", () => {
        const idx = Number(input.getAttribute("data-line-idx"));
        const field = input.getAttribute("data-line-field");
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
          const totalField = tbody.querySelector(
            `[data-line-idx="${idx}"][data-line-field="total_price"]`
          );
          if (totalField) {
            totalField.value = String(computed);
          }
        }
      });
    });

    tbody.querySelectorAll("[data-remove-line]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-remove-line"));
        if (!Number.isInteger(idx) || idx < 0 || idx >= working.line_items.length) return;
        working.line_items.splice(idx, 1);
        rebindLineItemsTable();
      });
    });
  };

  rebindLineItemsTable();

  $("btn-add-line-item")?.addEventListener("click", () => {
    working.line_items.push({
      description: "",
      quantity: 1,
      unit_price: 0,
      tax_rate: 0,
      total_price: 0,
      sort_order: working.line_items.length,
    });
    rebindLineItemsTable();
    const newIdx = working.line_items.length - 1;
    const descInput = reviewPanel.querySelector(
      `[data-line-idx="${newIdx}"][data-line-field="description"]`
    );
    descInput?.focus();
  });

  $("btn-sum-items-subtotal")?.addEventListener("click", () => {
    const itemsSum = round2(
      working.line_items.reduce((acc, row) => acc + parseNonNegNumber(row.total_price, 0), 0)
    );
    working.subtotal = itemsSum;
    const subtotalInput = $("review-subtotal");
    if (subtotalInput) subtotalInput.value = String(itemsSum);
    showToast(`Subtotal updated from ${working.line_items.length} line item(s).`, "info");
  });

  // Resizable Split-Pane Pointer Drag Handle
  const splitHandle = $("review-split-handle");
  const splitContainer = $("review-split-container");
  if (splitHandle && splitContainer) {
    let dragging = false;
    const onMove = (event) => {
      if (!dragging) return;
      const rect = splitContainer.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = Math.min(62, Math.max(28, ((event.clientX - rect.left) / rect.width) * 100));
      splitContainer.style.setProperty("--review-split-pct", `${pct.toFixed(1)}%`);
      saveSplitPct(pct);
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      splitHandle.classList.remove("is-dragging");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    splitHandle.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      dragging = true;
      splitHandle.classList.add("is-dragging");
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
  }

  // Review Queue Keyboard Shortcuts (bound once globally)
  if (!reviewShortcutsBound) {
    reviewShortcutsBound = true;
    document.addEventListener("keydown", (event) => {
      const panel = $("review-panel");
      if (!panel || panel.classList.contains("hidden") || state.activeView !== "scan") return;
      if (!Array.isArray(state.reviewQueue) || state.reviewQueue.length === 0) return;

      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        $("btn-footer-confirm")?.click();
      } else if (event.altKey && event.key === "ArrowLeft") {
        event.preventDefault();
        $("btn-review-prev")?.click();
      } else if (event.altKey && event.key === "ArrowRight") {
        event.preventDefault();
        $("btn-review-next")?.click();
      } else if (event.altKey && event.key.toLowerCase() === "r") {
        event.preventDefault();
        $("btn-preview-rotate")?.click();
      } else if (event.altKey && (event.key === "=" || event.key === "+")) {
        event.preventDefault();
        $("btn-preview-zoom-in")?.click();
      } else if (event.altKey && event.key === "-") {
        event.preventDefault();
        $("btn-preview-zoom-out")?.click();
      }
    });
  }
}
