/**
 * Minimal Expenses Ledger: simple filter row, clean table, View/Add/Edit/Delete modals, Excel & PDF export.
 */

import { apiDelete, apiGet, apiPost, apiPut, downloadAuthFile, fetchAuthBlobUrl } from "./api.js";
import { openModal, refreshAlertsBadge, showToast } from "./app.js";
import { escapeHtml, formatCurrency, formatDate, state } from "./state.js";

const filters = { q: "", category_id: "", start_date: "", end_date: "", page: 1, page_size: 20 };
let lastPage = null;

export function setExpensesSearch(query) {
  filters.q = String(query || "").trim();
  filters.page = 1;
}

function $(id) {
  return document.getElementById(id);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function categoryOptions(selectedId, blankLabel = "All categories") {
  const cats = Array.isArray(state.categories) ? state.categories : [];
  return [
    `<option value="">${escapeHtml(blankLabel)}</option>`,
    ...cats.map(
      (c) =>
        `<option value="${escapeHtml(c.id)}" ${
          selectedId !== "" && selectedId !== null && Number(c.id) === Number(selectedId) ? "selected" : ""
        }>${escapeHtml(c.name)}</option>`
    ),
  ].join("");
}

function filterParams(includePaging = false) {
  const p = {};
  if (filters.q.trim()) p.q = filters.q.trim();
  if (filters.category_id !== "") p.category_id = Number(filters.category_id);
  if (filters.start_date) p.start_date = filters.start_date;
  if (filters.end_date) p.end_date = filters.end_date;
  if (includePaging) {
    p.page = filters.page;
    p.page_size = filters.page_size;
    p.sort_by = "invoice_date";
    p.sort_dir = "desc";
  }
  return p;
}

function hasFilters() {
  return Boolean(filters.q.trim() || filters.category_id !== "" || filters.start_date || filters.end_date);
}

function exportUrl(base) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(filterParams(false))) {
    qs.set(k, String(v));
  }
  const str = qs.toString();
  return str ? `${base}?${str}` : base;
}

function openDeleteModal(expense) {
  openModal(
    "Delete Expense",
    `<div class="form-stack">
      <p style="margin:0;">Delete <strong>${escapeHtml(expense.merchant_name)}</strong> (${escapeHtml(formatCurrency(expense.total_amount, expense.currency))})?</p>
      <div class="row-between" style="padding-top:6px;">
        <button type="button" class="btn btn-secondary btn-sm" data-modal-close>Cancel</button>
        <button type="button" class="btn btn-danger btn-sm" id="btn-confirm-delete">Delete</button>
      </div>
    </div>`,
    (dialog, closeFn) => {
      dialog.querySelector("#btn-confirm-delete")?.addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          await apiDelete(`/api/expenses/${encodeURIComponent(expense.id)}`);
          closeFn();
          await refreshAlertsBadge();
          if (lastPage?.items?.length <= 1 && filters.page > 1) filters.page -= 1;
          showToast("Expense deleted.", "success");
          await loadTable();
        } catch (err) {
          btn.disabled = false;
          showToast(err.message || "Delete failed.", "error");
        }
      });
    }
  );
}

async function openViewModal(expense) {
  const items = Array.isArray(expense.line_items) ? expense.line_items : [];
  const hasPreview = Boolean(expense.preview_url || expense.has_file);

  openModal(
    expense.merchant_name || "Expense",
    `<div class="${hasPreview ? "detail-grid" : "form-stack"}">
      ${
        hasPreview
          ? `<div class="form-stack" style="gap:10px;">
              <div class="preview-box" style="min-height:220px;">
                <img id="detail-img" alt="Receipt" style="display:none; max-height:360px;" />
                <span id="detail-img-loading" class="muted">Loading preview...</span>
              </div>
              ${expense.has_file ? `<button type="button" id="btn-download-file" class="btn btn-secondary btn-sm">Download Original</button>` : ""}
            </div>`
          : ""
      }

      <div class="form-stack">
        <div class="kv-grid">
          <div><div class="kv-label">Date</div><div class="kv-val">${escapeHtml(formatDate(expense.invoice_date))}</div></div>
          <div><div class="kv-label">Category</div><div class="kv-val">${escapeHtml(expense.category_name || "Uncategorized")}</div></div>
          <div><div class="kv-label">Invoice #</div><div class="kv-val mono">${escapeHtml(expense.invoice_number || "—")}</div></div>
          <div><div class="kv-label">Payment</div><div class="kv-val">${escapeHtml(expense.payment_method || "—")}</div></div>
          ${expense.gstin ? `<div><div class="kv-label">GSTIN</div><div class="kv-val mono">${escapeHtml(expense.gstin)}</div></div>` : ""}
        </div>

        <div style="border-top:1px solid var(--border); padding-top:10px;">
          <div class="line-row"><span class="muted">Subtotal</span><span class="tabular">${escapeHtml(formatCurrency(expense.subtotal || 0, expense.currency))}</span></div>
          ${Number(expense.cgst_amount) > 0 ? `<div class="line-row"><span class="muted">CGST</span><span class="tabular">${escapeHtml(formatCurrency(expense.cgst_amount, expense.currency))}</span></div>` : ""}
          ${Number(expense.sgst_amount) > 0 ? `<div class="line-row"><span class="muted">SGST</span><span class="tabular">${escapeHtml(formatCurrency(expense.sgst_amount, expense.currency))}</span></div>` : ""}
          ${Number(expense.igst_amount) > 0 ? `<div class="line-row"><span class="muted">IGST</span><span class="tabular">${escapeHtml(formatCurrency(expense.igst_amount, expense.currency))}</span></div>` : ""}
          ${Number(expense.other_tax_amount) > 0 ? `<div class="line-row"><span class="muted">Other Tax</span><span class="tabular">${escapeHtml(formatCurrency(expense.other_tax_amount, expense.currency))}</span></div>` : ""}
          <div class="line-row"><span class="muted">Total Tax</span><span class="tabular">${escapeHtml(formatCurrency(expense.total_tax || 0, expense.currency))}</span></div>
          <div class="line-row line-total"><span>Total</span><span class="tabular">${escapeHtml(formatCurrency(expense.total_amount || 0, expense.currency))}</span></div>
        </div>

        ${
          items.length > 0
            ? `<div style="border-top:1px solid var(--border); padding-top:10px;">
                <div class="kv-label" style="margin-bottom:6px;">Items</div>
                ${items
                  .map(
                    (it) =>
                      `<div class="line-row"><span>${escapeHtml(it.description)} × ${escapeHtml(it.quantity)}</span><span class="tabular">${escapeHtml(formatCurrency(it.total_price, expense.currency))}</span></div>`
                  )
                  .join("")}
              </div>`
            : ""
        }

        ${expense.notes ? `<div style="border-top:1px solid var(--border); padding-top:10px;"><div class="kv-label">Notes</div><div>${escapeHtml(expense.notes)}</div></div>` : ""}

        <div class="row-between" style="padding-top:8px;">
          <button type="button" class="btn btn-danger-outline btn-sm" id="btn-detail-delete">Delete</button>
          <button type="button" class="btn btn-primary btn-sm" id="btn-detail-edit">Edit</button>
        </div>
      </div>
    </div>`,
    async (dialog, closeFn) => {
      if (hasPreview) dialog.classList.add("modal-lg");
      dialog.querySelector("#btn-detail-edit")?.addEventListener("click", () => {
        closeFn();
        openExpenseFormModal(expense);
      });
      dialog.querySelector("#btn-detail-delete")?.addEventListener("click", () => {
        closeFn();
        openDeleteModal(expense);
      });
      dialog.querySelector("#btn-download-file")?.addEventListener("click", async () => {
        try {
          await downloadAuthFile(`/api/expenses/${encodeURIComponent(expense.id)}/file`, `invoice-${expense.id}`);
        } catch (err) {
          showToast(err.message || "Download failed.", "error");
        }
      });

      if (hasPreview) {
        const img = dialog.querySelector("#detail-img");
        const loading = dialog.querySelector("#detail-img-loading");
        try {
          const url = await fetchAuthBlobUrl(expense.preview_url || `/api/expenses/${encodeURIComponent(expense.id)}/preview`);
          if (img && loading) {
            img.src = url;
            img.style.display = "block";
            loading.style.display = "none";
          }
          const obs = new MutationObserver(() => {
            if (!dialog.isConnected) {
              URL.revokeObjectURL(url);
              obs.disconnect();
            }
          });
          obs.observe(document.getElementById("modal-root"), { childList: true });
        } catch {
          if (loading) loading.textContent = "No preview available";
        }
      }
    }
  );
}

function openExpenseFormModal(existing = null) {
  const isEdit = Boolean(existing);
  const currencies = ["INR", "USD", "EUR", "GBP"];
  const payments = ["UPI", "Credit Card", "Debit Card", "Net Banking", "Cash", "Bank Transfer", "Other"];

  const w = {
    merchant_name: existing?.merchant_name || "",
    invoice_number: existing?.invoice_number || "",
    invoice_date: existing?.invoice_date || todayIso(),
    currency: existing?.currency || state.activeCurrency || "INR",
    payment_method: existing?.payment_method || "UPI",
    category_id: existing?.category_id ?? "",
    gstin: existing?.gstin || "",
    subtotal: round2(existing?.subtotal || 0),
    cgst_amount: round2(existing?.cgst_amount || 0),
    sgst_amount: round2(existing?.sgst_amount || 0),
    igst_amount: round2(existing?.igst_amount || 0),
    other_tax_amount: round2(existing?.other_tax_amount || 0),
    total_tax: round2(existing?.total_tax || 0),
    total_amount: round2(existing?.total_amount || 0),
    notes: existing?.notes || "",
    line_items: Array.isArray(existing?.line_items) ? existing.line_items.map((x) => ({ ...x })) : [],
  };

  openModal(
    isEdit ? "Edit Expense" : "Add Expense",
    `<form id="exp-form" class="form-stack" novalidate>
      <div class="form-grid-2">
        <div class="field">
          <label for="ef-merchant">Merchant *</label>
          <input id="ef-merchant" type="text" class="input" value="${escapeHtml(w.merchant_name)}" required />
        </div>
        <div class="field">
          <label for="ef-inv">Invoice #</label>
          <input id="ef-inv" type="text" class="input" value="${escapeHtml(w.invoice_number)}" />
        </div>
      </div>

      <div class="form-grid-2">
        <div class="field">
          <label for="ef-date">Date *</label>
          <input id="ef-date" type="date" class="input" value="${escapeHtml(w.invoice_date)}" required />
        </div>
        <div class="field">
          <label for="ef-cat">Category</label>
          <select id="ef-cat" class="select">${categoryOptions(w.category_id, "Uncategorized")}</select>
        </div>
      </div>

      <div class="form-grid-2">
        <div class="field">
          <label for="ef-tax">Tax / GST</label>
          <input id="ef-tax" type="number" class="input num" min="0" step="0.01" value="${escapeHtml(w.total_tax)}" />
        </div>
        <div class="field">
          <label for="ef-total">Total *</label>
          <input id="ef-total" type="number" class="input num" min="0" step="0.01" value="${escapeHtml(w.total_amount)}" required />
        </div>
      </div>

      <details class="details-box">
        <summary>More details</summary>
        <div class="details-body">
          <div class="form-grid-3">
            <div class="field">
              <label for="ef-curr">Currency</label>
              <select id="ef-curr" class="select">
                ${currencies.map((c) => `<option value="${c}" ${w.currency === c ? "selected" : ""}>${c}</option>`).join("")}
              </select>
            </div>
            <div class="field">
              <label for="ef-pay">Payment</label>
              <select id="ef-pay" class="select">
                ${payments.map((p) => `<option value="${p}" ${w.payment_method === p ? "selected" : ""}>${p}</option>`).join("")}
              </select>
            </div>
            <div class="field">
              <label for="ef-sub">Subtotal</label>
              <input id="ef-sub" type="number" class="input num" min="0" step="0.01" value="${escapeHtml(w.subtotal)}" />
            </div>
          </div>

          <div class="form-grid-4">
            <div class="field"><label for="ef-cgst">CGST</label><input id="ef-cgst" type="number" class="input num" min="0" step="0.01" value="${escapeHtml(w.cgst_amount)}" /></div>
            <div class="field"><label for="ef-sgst">SGST</label><input id="ef-sgst" type="number" class="input num" min="0" step="0.01" value="${escapeHtml(w.sgst_amount)}" /></div>
            <div class="field"><label for="ef-igst">IGST</label><input id="ef-igst" type="number" class="input num" min="0" step="0.01" value="${escapeHtml(w.igst_amount)}" /></div>
            <div class="field"><label for="ef-other">Other</label><input id="ef-other" type="number" class="input num" min="0" step="0.01" value="${escapeHtml(w.other_tax_amount)}" /></div>
          </div>

          <div class="field">
            <label for="ef-gstin">GSTIN</label>
            <input id="ef-gstin" type="text" class="input mono" value="${escapeHtml(w.gstin)}" />
          </div>
          <div class="field">
            <label for="ef-notes">Notes</label>
            <textarea id="ef-notes" class="textarea">${escapeHtml(w.notes)}</textarea>
          </div>
        </div>
      </details>

      <div id="ef-err" class="banner banner-danger hidden"></div>

      <div class="row-between" style="padding-top:4px;">
        <button type="button" class="btn btn-secondary btn-sm" data-modal-close>Cancel</button>
        <button type="submit" id="ef-submit" class="btn btn-primary btn-sm">${isEdit ? "Save Changes" : "Save Expense"}</button>
      </div>
    </form>`,
    (dialog, closeFn) => {
      dialog.querySelector("#ef-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const errEl = dialog.querySelector("#ef-err");
        const submitBtn = dialog.querySelector("#ef-submit");
        const merchant = (dialog.querySelector("#ef-merchant")?.value || "").trim();
        const invDate = dialog.querySelector("#ef-date")?.value || "";
        const total = Number(dialog.querySelector("#ef-total")?.value);

        if (!merchant || !invDate || !Number.isFinite(total) || total < 0) {
          if (errEl) {
            errEl.textContent = "Merchant, date, and valid total are required.";
            errEl.classList.remove("hidden");
          }
          return;
        }

        const catVal = dialog.querySelector("#ef-cat")?.value;
        const payload = {
          merchant_name: merchant,
          invoice_number: (dialog.querySelector("#ef-inv")?.value || "").trim() || null,
          invoice_date: invDate,
          currency: dialog.querySelector("#ef-curr")?.value || "INR",
          payment_method: dialog.querySelector("#ef-pay")?.value || "UPI",
          category_id: catVal ? Number(catVal) : null,
          gstin: (dialog.querySelector("#ef-gstin")?.value || "").trim().toUpperCase() || null,
          subtotal: round2(num(dialog.querySelector("#ef-sub")?.value)),
          cgst_amount: round2(num(dialog.querySelector("#ef-cgst")?.value)),
          sgst_amount: round2(num(dialog.querySelector("#ef-sgst")?.value)),
          igst_amount: round2(num(dialog.querySelector("#ef-igst")?.value)),
          other_tax_amount: round2(num(dialog.querySelector("#ef-other")?.value)),
          total_tax: round2(num(dialog.querySelector("#ef-tax")?.value)),
          total_amount: round2(total),
          notes: (dialog.querySelector("#ef-notes")?.value || "").trim() || null,
          line_items: w.line_items,
        };

        if (submitBtn) submitBtn.disabled = true;
        try {
          if (isEdit) {
            await apiPut(`/api/expenses/${encodeURIComponent(existing.id)}`, payload);
          } else {
            await apiPost("/api/expenses", payload);
          }
          closeFn();
          await refreshAlertsBadge();
          showToast(isEdit ? "Expense updated." : "Expense added.", "success");
          await loadTable();
        } catch (err) {
          if (submitBtn) submitBtn.disabled = false;
          if (errEl) {
            errEl.textContent = err.message || "Could not save expense.";
            errEl.classList.remove("hidden");
          }
        }
      });
    }
  );
}

async function loadTable() {
  const slot = $("expenses-table-slot");
  if (!slot) return;
  slot.innerHTML = `<div class="empty-box"><div class="spinner"></div></div>`;

  try {
    const data = await apiGet("/api/expenses", filterParams(true));
    lastPage = data;
    const items = Array.isArray(data?.items) ? data.items : [];
    const total = Number(data?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / filters.page_size));

    if (items.length === 0) {
      slot.innerHTML = `<div class="empty-box">${hasFilters() ? "No matching expenses." : "No expenses yet."}</div>`;
      return;
    }

    slot.innerHTML = `
      <div class="table-wrap desktop-table">
        <table class="table">
          <thead>
            <tr>
              <th>Merchant</th>
              <th>Category</th>
              <th>Date</th>
              <th class="num">Tax</th>
              <th class="num">Total</th>
              <th class="num">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${items
              .map(
                (exp) => `
                <tr>
                  <td>
                    <div style="font-weight:550;">${escapeHtml(exp.merchant_name)}</div>
                    ${exp.invoice_number ? `<div class="muted mono" style="font-size:0.74rem;">${escapeHtml(exp.invoice_number)}</div>` : ""}
                  </td>
                  <td class="muted">${escapeHtml(exp.category_name || "Uncategorized")}</td>
                  <td class="muted">${escapeHtml(formatDate(exp.invoice_date))}</td>
                  <td class="num muted">${escapeHtml(formatCurrency(exp.total_tax || 0, exp.currency))}</td>
                  <td class="num" style="font-weight:600;">${escapeHtml(formatCurrency(exp.total_amount, exp.currency))}</td>
                  <td class="num">
                    <div class="row-wrap" style="justify-content:flex-end; gap:4px;">
                      <button type="button" class="btn btn-ghost btn-xs" data-view-id="${escapeHtml(exp.id)}">View</button>
                      <button type="button" class="btn btn-ghost btn-xs" data-edit-id="${escapeHtml(exp.id)}">Edit</button>
                      <button type="button" class="btn btn-ghost btn-xs" data-del-id="${escapeHtml(exp.id)}" style="color:var(--danger);">Delete</button>
                    </div>
                  </td>
                </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>

      <div class="mobile-list">
        ${items
          .map(
            (exp) => `
            <div class="mobile-item">
              <div class="row-between">
                <strong>${escapeHtml(exp.merchant_name)}</strong>
                <span class="tabular" style="font-weight:600;">${escapeHtml(formatCurrency(exp.total_amount, exp.currency))}</span>
              </div>
              <div class="row-between muted" style="font-size:0.78rem;">
                <span>${escapeHtml(exp.category_name || "Uncategorized")} · ${escapeHtml(formatDate(exp.invoice_date))}</span>
                <span>Tax ${escapeHtml(formatCurrency(exp.total_tax || 0, exp.currency))}</span>
              </div>
              <div class="row-wrap" style="justify-content:flex-end;">
                <button type="button" class="btn btn-secondary btn-xs" data-view-id="${escapeHtml(exp.id)}">View</button>
                <button type="button" class="btn btn-secondary btn-xs" data-edit-id="${escapeHtml(exp.id)}">Edit</button>
                <button type="button" class="btn btn-danger-outline btn-xs" data-del-id="${escapeHtml(exp.id)}">Delete</button>
              </div>
            </div>`
          )
          .join("")}
      </div>

      ${
        totalPages > 1
          ? `<div class="row-between" style="padding-top:12px; border-top:1px solid var(--border); margin-top:10px;">
              <span class="muted" style="font-size:0.8rem;">Page ${filters.page} of ${totalPages} (${total})</span>
              <div class="row-wrap">
                <button type="button" class="btn btn-secondary btn-xs" id="btn-pg-prev" ${filters.page <= 1 ? "disabled" : ""}>Prev</button>
                <button type="button" class="btn btn-secondary btn-xs" id="btn-pg-next" ${filters.page >= totalPages ? "disabled" : ""}>Next</button>
              </div>
            </div>`
          : ""
      }
    `;

    const find = (id) => items.find((x) => Number(x.id) === Number(id));
    slot.querySelectorAll("[data-view-id]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const exp = find(btn.dataset.viewId);
        if (exp) openViewModal(exp);
      })
    );
    slot.querySelectorAll("[data-edit-id]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const exp = find(btn.dataset.editId);
        if (exp) openExpenseFormModal(exp);
      })
    );
    slot.querySelectorAll("[data-del-id]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const exp = find(btn.dataset.delId);
        if (exp) openDeleteModal(exp);
      })
    );
    slot.querySelector("#btn-pg-prev")?.addEventListener("click", () => {
      filters.page = Math.max(1, filters.page - 1);
      loadTable();
    });
    slot.querySelector("#btn-pg-next")?.addEventListener("click", () => {
      filters.page = Math.min(totalPages, filters.page + 1);
      loadTable();
    });
  } catch (err) {
    slot.innerHTML = `<div class="banner banner-danger">${escapeHtml(err.message || "Could not load expenses.")}</div>`;
  }
}

export async function renderExpenses() {
  const container = $("view-expenses");
  if (!container) return;

  container.innerHTML = `
    <div class="row-between">
      <div class="row-wrap">
        <button type="button" id="btn-add-expense" class="btn btn-primary btn-sm">+ Add Expense</button>
      </div>
      <div class="row-wrap">
        <button type="button" id="btn-export-excel" class="btn btn-secondary btn-sm">Excel</button>
        <button type="button" id="btn-export-pdf" class="btn btn-secondary btn-sm">PDF</button>
      </div>
    </div>

    <div class="card">
      <div class="filter-row">
        <div class="field">
          <label for="exp-q">Search</label>
          <input type="text" id="exp-q" class="input" placeholder="Merchant or invoice #" value="${escapeHtml(filters.q)}" />
        </div>
        <div class="field">
          <label for="exp-cat">Category</label>
          <select id="exp-cat" class="select">${categoryOptions(filters.category_id, "All")}</select>
        </div>
        <div class="field">
          <label for="exp-from">From</label>
          <input type="date" id="exp-from" class="input" value="${escapeHtml(filters.start_date)}" />
        </div>
        <div class="field">
          <label for="exp-to">To</label>
          <input type="date" id="exp-to" class="input" value="${escapeHtml(filters.end_date)}" />
        </div>
        <button type="button" id="btn-exp-clear" class="btn btn-secondary btn-sm ${hasFilters() ? "" : "hidden"}">Clear</button>
      </div>
    </div>

    <div class="card">
      <div id="expenses-table-slot"></div>
    </div>

    <button type="button" id="btn-fab-add" class="fab-btn" aria-label="Add expense">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
      </svg>
    </button>
  `;

  let qTimer = null;
  const syncClear = () => container.querySelector("#btn-exp-clear")?.classList.toggle("hidden", !hasFilters());

  container.querySelector("#exp-q")?.addEventListener("input", (e) => {
    filters.q = e.target.value;
    filters.page = 1;
    syncClear();
    clearTimeout(qTimer);
    qTimer = setTimeout(loadTable, 220);
  });
  container.querySelector("#exp-cat")?.addEventListener("change", (e) => {
    filters.category_id = e.target.value;
    filters.page = 1;
    syncClear();
    loadTable();
  });
  container.querySelector("#exp-from")?.addEventListener("change", (e) => {
    filters.start_date = e.target.value;
    filters.page = 1;
    syncClear();
    loadTable();
  });
  container.querySelector("#exp-to")?.addEventListener("change", (e) => {
    filters.end_date = e.target.value;
    filters.page = 1;
    syncClear();
    loadTable();
  });
  container.querySelector("#btn-exp-clear")?.addEventListener("click", () => {
    filters.q = "";
    filters.category_id = "";
    filters.start_date = "";
    filters.end_date = "";
    filters.page = 1;
    renderExpenses();
  });

  container.querySelector("#btn-add-expense")?.addEventListener("click", () => openExpenseFormModal(null));
  container.querySelector("#btn-fab-add")?.addEventListener("click", () => openExpenseFormModal(null));
  container.querySelector("#btn-export-excel")?.addEventListener("click", async () => {
    try {
      await downloadAuthFile(exportUrl("/api/exports/excel"), "expenses.xlsx");
      showToast("Excel exported.", "success");
    } catch (err) {
      showToast(err.message || "Export failed.", "error");
    }
  });
  container.querySelector("#btn-export-pdf")?.addEventListener("click", async () => {
    try {
      await downloadAuthFile(exportUrl("/api/exports/pdf"), "expenses.pdf");
      showToast("PDF exported.", "success");
    } catch (err) {
      showToast(err.message || "Export failed.", "error");
    }
  });

  await loadTable();
}
