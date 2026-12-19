/**
 * Minimal fixed 2-column OCR confirmation screen.
 * DB writes occur strictly on explicit Save Expense click.
 */

import { apiDelete, apiPost, fetchAuthBlobUrl } from "./api.js";
import { navigateTo, openModal, refreshAlertsBadge, refreshCategories, showToast } from "./app.js";
import { renderScanner } from "./scanner.js";
import { escapeHtml, formatCurrency, formatDate, setState, state } from "./state.js";

const workingMap = new Map();
const previewBlobMap = new Map();
const transformMap = new Map();
let submitting = false;

function $(id) {
  return document.getElementById(id);
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function getWorking(draft) {
  if (!workingMap.has(draft.draft_id)) {
    workingMap.set(draft.draft_id, {
      merchant_name: draft.merchant_name || "",
      invoice_number: draft.invoice_number || "",
      invoice_date: draft.invoice_date || "",
      currency: draft.currency || state.activeCurrency || "INR",
      payment_method: "UPI",
      category_id: draft.suggested_category_id ?? "",
      gstin: draft.gstin || "",
      subtotal: round2(draft.subtotal),
      cgst_amount: round2(draft.cgst_amount),
      sgst_amount: round2(draft.sgst_amount),
      igst_amount: round2(draft.igst_amount),
      other_tax_amount: round2(draft.other_tax_amount),
      total_tax: round2(draft.total_tax),
      total_amount: round2(draft.total_amount),
      notes: "",
      line_items: Array.isArray(draft.line_items)
        ? draft.line_items.map((it) => ({
            description: it.description || "",
            quantity: Number(it.quantity) || 1,
            unit_price: round2(it.unit_price),
            tax_rate: Number(it.tax_rate) || 0,
            total_price: round2(it.total_price),
          }))
        : [],
    });
  }
  return workingMap.get(draft.draft_id);
}

function cleanupDraft(draftId) {
  workingMap.delete(draftId);
  transformMap.delete(draftId);
  const url = previewBlobMap.get(draftId);
  if (url) {
    URL.revokeObjectURL(url);
    previewBlobMap.delete(draftId);
  }
}

function getTransform(draftId) {
  if (!transformMap.has(draftId)) transformMap.set(draftId, { zoom: 1, rotate: 0 });
  return transformMap.get(draftId);
}

function categoryOptions(selectedId) {
  const cats = Array.isArray(state.categories) ? state.categories : [];
  return [
    `<option value="">Uncategorized</option>`,
    ...cats.map(
      (c) =>
        `<option value="${escapeHtml(c.id)}" ${
          selectedId !== "" && selectedId !== null && Number(c.id) === Number(selectedId) ? "selected" : ""
        }>${escapeHtml(c.name)}</option>`
    ),
  ].join("");
}

function isLowConf(draft, field) {
  const info = draft?.confidences?.[field];
  return info && String(info.level || "").toLowerCase() === "low";
}

function lineItemRowsHtml(items) {
  if (!items.length) {
    return `<tr><td colspan="5" class="muted" style="text-align:center; padding:12px;">No line items</td></tr>`;
  }
  return items
    .map(
      (it, idx) => `
      <tr data-line-idx="${idx}">
        <td><input type="text" class="input" data-lf="description" value="${escapeHtml(it.description)}" style="height:32px;" /></td>
        <td style="width:68px;"><input type="number" class="input num" data-lf="quantity" value="${escapeHtml(it.quantity)}" min="0" step="0.01" style="height:32px;" /></td>
        <td style="width:94px;"><input type="number" class="input num" data-lf="unit_price" value="${escapeHtml(it.unit_price)}" min="0" step="0.01" style="height:32px;" /></td>
        <td style="width:94px;"><input type="number" class="input num" data-lf="total_price" value="${escapeHtml(it.total_price)}" min="0" step="0.01" style="height:32px;" /></td>
        <td style="width:36px;"><button type="button" class="btn btn-ghost btn-xs" data-del-line="${idx}" aria-label="Remove item">×</button></td>
      </tr>`
    )
    .join("");
}

function openNewCategoryModal(working) {
  openModal(
    "New Category",
    `<form id="new-cat-form" class="form-stack">
      <div class="field">
        <label for="new-cat-name">Name</label>
        <input type="text" id="new-cat-name" class="input" maxlength="80" required />
      </div>
      <div id="new-cat-err" class="banner banner-danger hidden"></div>
      <div class="row-between">
        <button type="button" class="btn btn-secondary btn-sm" data-modal-close>Cancel</button>
        <button type="submit" class="btn btn-primary btn-sm">Add</button>
      </div>
    </form>`,
    (dialog, closeFn) => {
      dialog.querySelector("#new-cat-name")?.focus();
      dialog.querySelector("#new-cat-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const name = (dialog.querySelector("#new-cat-name")?.value || "").trim();
        const errEl = dialog.querySelector("#new-cat-err");
        if (!name) return;
        try {
          const created = await apiPost("/api/categories/", { name, color: "#52525b" });
          await refreshCategories();
          working.category_id = created.id;
          const sel = $("review-category");
          if (sel) {
            sel.innerHTML = categoryOptions(created.id);
            sel.value = String(created.id);
          }
          closeFn();
        } catch (err) {
          if (errEl) {
            errEl.textContent = err.message || "Could not create category.";
            errEl.classList.remove("hidden");
          }
        }
      });
    }
  );
}

async function advanceQueue(draftId) {
  cleanupDraft(draftId);
  const remaining = (state.reviewQueue || []).filter((d) => d.draft_id !== draftId);
  const nextIdx = remaining.length === 0 ? 0 : Math.min(state.reviewIndex || 0, remaining.length - 1);
  setState({ reviewQueue: remaining, reviewIndex: nextIdx });
  submitting = false;

  if (remaining.length === 0) {
    $("review-panel")?.classList.add("hidden");
    $("scanner-panel")?.classList.remove("hidden");
    await navigateTo("dashboard");
  } else {
    await renderReviewQueue();
  }
}

async function discardDraft(draft) {
  if (submitting) return;
  submitting = true;
  try {
    await apiDelete(`/api/ocr/drafts/${encodeURIComponent(draft.draft_id)}`);
    const remaining = (state.reviewQueue || []).filter((d) => d.draft_id !== draft.draft_id);
    cleanupDraft(draft.draft_id);
    setState({ reviewQueue: remaining, reviewIndex: Math.min(state.reviewIndex || 0, Math.max(0, remaining.length - 1)) });
    submitting = false;
    showToast("Draft discarded.", "info");
    if (remaining.length === 0) {
      $("review-panel")?.classList.add("hidden");
      $("scanner-panel")?.classList.remove("hidden");
      await renderScanner();
    } else {
      await renderReviewQueue();
    }
  } catch (err) {
    submitting = false;
    showToast(err.message || "Failed to discard draft.", "error");
  }
}

async function confirmDraft(draft, overrideDuplicate = false) {
  if (submitting) return;
  const w = getWorking(draft);
  const merchant = w.merchant_name.trim();
  const total = Number(w.total_amount);
  if (!merchant) {
    showToast("Merchant name is required.", "warning");
    return;
  }
  if (!w.invoice_date) {
    showToast("Invoice date is required.", "warning");
    return;
  }
  if (!Number.isFinite(total) || total < 0) {
    showToast("Enter a valid total amount.", "warning");
    return;
  }

  const lineItems = w.line_items
    .filter((it) => it.description.trim() || num(it.total_price) > 0)
    .map((it, idx) => ({
      description: it.description.trim() || `Item ${idx + 1}`,
      quantity: num(it.quantity, 1) || 1,
      unit_price: round2(num(it.unit_price)),
      tax_rate: num(it.tax_rate),
      total_price: round2(num(it.total_price)),
      sort_order: idx,
    }));

  const payload = {
    draft_id: draft.draft_id,
    predicted_category_name: draft.suggested_category_name || null,
    duplicate_override: overrideDuplicate || Boolean(draft.duplicate_matches?.length),
    merchant_name: merchant,
    invoice_number: w.invoice_number.trim() || null,
    invoice_date: w.invoice_date,
    currency: (w.currency || "INR").toUpperCase(),
    category_id: w.category_id !== "" && w.category_id !== null ? Number(w.category_id) : null,
    subtotal: round2(num(w.subtotal)),
    cgst_amount: round2(num(w.cgst_amount)),
    sgst_amount: round2(num(w.sgst_amount)),
    igst_amount: round2(num(w.igst_amount)),
    other_tax_amount: round2(num(w.other_tax_amount)),
    total_tax: round2(num(w.total_tax)),
    total_amount: round2(total),
    gstin: w.gstin.trim().toUpperCase() || null,
    payment_method: w.payment_method || "UPI",
    notes: w.notes.trim() || null,
    line_items: lineItems,
  };

  submitting = true;
  const saveBtn = $("btn-review-save");
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving...";
  }

  try {
    await apiPost("/api/expenses/confirm", payload);
    await refreshAlertsBadge();
    showToast(`Saved ${merchant}.`, "success");
    await advanceQueue(draft.draft_id);
  } catch (err) {
    submitting = false;
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = "Save Expense";
    }
    showToast(err.message || "Could not save expense.", "error");
  }
}

export async function renderReviewQueue() {
  const panel = $("review-panel");
  if (!panel) return;
  const queue = Array.isArray(state.reviewQueue) ? state.reviewQueue : [];
  if (queue.length === 0) {
    panel.classList.add("hidden");
    $("scanner-panel")?.classList.remove("hidden");
    await renderScanner();
    return;
  }

  const idx = Math.max(0, Math.min(state.reviewIndex || 0, queue.length - 1));
  const draft = queue[idx];
  const w = getWorking(draft);
  const tf = getTransform(draft.draft_id);
  const dups = Array.isArray(draft.duplicate_matches) ? draft.duplicate_matches : [];
  const hasLowConf = ["merchant_name", "invoice_number", "invoice_date", "total_amount"].some((f) => isLowConf(draft, f));

  const currencies = ["INR", "USD", "EUR", "GBP"];
  const payments = ["UPI", "Credit Card", "Debit Card", "Net Banking", "Cash", "Bank Transfer", "Other"];

  panel.innerHTML = `
    <div class="form-stack">
      ${
        queue.length > 1
          ? `<div class="row-between">
              <span class="muted" style="font-size:0.85rem;">Invoice ${idx + 1} of ${queue.length}</span>
              <div class="row-wrap">
                <button type="button" class="btn btn-secondary btn-xs" id="btn-rev-prev" ${idx === 0 ? "disabled" : ""}>Prev</button>
                <button type="button" class="btn btn-secondary btn-xs" id="btn-rev-next" ${idx === queue.length - 1 ? "disabled" : ""}>Next</button>
              </div>
            </div>`
          : ""
      }

      ${
        dups.length > 0
          ? `<div class="banner banner-warn">
              <span>Possible duplicate: ${escapeHtml(dups[0].merchant_name)} (${escapeHtml(formatDate(dups[0].invoice_date))} · ${escapeHtml(formatCurrency(dups[0].total_amount, dups[0].currency || w.currency))})</span>
              <div class="row-wrap">
                <button type="button" class="btn btn-secondary btn-xs" id="btn-dup-discard">Discard</button>
                <button type="button" class="btn btn-primary btn-xs" id="btn-dup-save">Save Anyway</button>
              </div>
            </div>`
          : ""
      }

      <div class="review-grid">
        <div class="card review-preview-col">
          <div class="card-header" style="margin-bottom:10px;">
            <span class="muted" style="font-size:0.8rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(draft.original_filename || "Receipt")}</span>
            <div class="row-wrap">
              <button type="button" class="btn btn-secondary btn-xs" id="btn-zoom-out" aria-label="Zoom out">−</button>
              <button type="button" class="btn btn-secondary btn-xs" id="btn-zoom-in" aria-label="Zoom in">+</button>
              <button type="button" class="btn btn-secondary btn-xs" id="btn-rotate">Rotate</button>
            </div>
          </div>
          <div class="preview-box">
            <img id="review-preview-img" alt="Receipt preview" style="display:none; transform:scale(${tf.zoom}) rotate(${tf.rotate}deg);" />
            <div id="review-preview-loading" class="spinner"></div>
          </div>
        </div>

        <form id="review-form" class="card form-stack" novalidate>
          ${hasLowConf ? `<div class="banner banner-warn">Please double-check highlighted fields.</div>` : ""}

          <div class="form-grid-2">
            <div class="field ${isLowConf(draft, "merchant_name") ? "field-low-conf" : ""}">
              <label for="review-merchant">Merchant *</label>
              <input type="text" id="review-merchant" class="input" value="${escapeHtml(w.merchant_name)}" required />
            </div>
            <div class="field ${isLowConf(draft, "invoice_number") ? "field-low-conf" : ""}">
              <label for="review-inv-num">Invoice #</label>
              <input type="text" id="review-inv-num" class="input" value="${escapeHtml(w.invoice_number)}" />
            </div>
          </div>

          <div class="form-grid-2">
            <div class="field ${isLowConf(draft, "invoice_date") ? "field-low-conf" : ""}">
              <label for="review-date">Date *</label>
              <input type="date" id="review-date" class="input" value="${escapeHtml(w.invoice_date)}" required />
            </div>
            <div class="field">
              <label for="review-category">Category</label>
              <div class="input-row">
                <select id="review-category" class="select">${categoryOptions(w.category_id)}</select>
                <button type="button" id="btn-new-cat" class="btn btn-secondary btn-sm" title="Add category">+</button>
              </div>
            </div>
          </div>

          <div class="form-grid-2">
            <div class="field">
              <label for="review-tax">Tax / GST</label>
              <input type="number" id="review-tax" class="input num" min="0" step="0.01" value="${escapeHtml(w.total_tax)}" />
            </div>
            <div class="field ${isLowConf(draft, "total_amount") ? "field-low-conf" : ""}">
              <label for="review-total">Total *</label>
              <input type="number" id="review-total" class="input num" min="0" step="0.01" value="${escapeHtml(w.total_amount)}" required />
            </div>
          </div>

          <details class="details-box">
            <summary>More details</summary>
            <div class="details-body">
              <div class="form-grid-3">
                <div class="field">
                  <label for="review-currency">Currency</label>
                  <select id="review-currency" class="select">
                    ${currencies.map((c) => `<option value="${c}" ${w.currency === c ? "selected" : ""}>${c}</option>`).join("")}
                  </select>
                </div>
                <div class="field">
                  <label for="review-payment">Payment</label>
                  <select id="review-payment" class="select">
                    ${payments.map((p) => `<option value="${p}" ${w.payment_method === p ? "selected" : ""}>${p}</option>`).join("")}
                  </select>
                </div>
                <div class="field">
                  <label for="review-subtotal">Subtotal</label>
                  <input type="number" id="review-subtotal" class="input num" min="0" step="0.01" value="${escapeHtml(w.subtotal)}" />
                </div>
              </div>

              <div class="form-grid-4">
                <div class="field">
                  <label for="review-cgst">CGST</label>
                  <input type="number" id="review-cgst" class="input num" min="0" step="0.01" value="${escapeHtml(w.cgst_amount)}" />
                </div>
                <div class="field">
                  <label for="review-sgst">SGST</label>
                  <input type="number" id="review-sgst" class="input num" min="0" step="0.01" value="${escapeHtml(w.sgst_amount)}" />
                </div>
                <div class="field">
                  <label for="review-igst">IGST</label>
                  <input type="number" id="review-igst" class="input num" min="0" step="0.01" value="${escapeHtml(w.igst_amount)}" />
                </div>
                <div class="field">
                  <label for="review-other-tax">Other Tax</label>
                  <input type="number" id="review-other-tax" class="input num" min="0" step="0.01" value="${escapeHtml(w.other_tax_amount)}" />
                </div>
              </div>

              <div class="field">
                <label for="review-gstin">GSTIN</label>
                <input type="text" id="review-gstin" class="input mono" value="${escapeHtml(w.gstin)}" />
              </div>

              <div class="field">
                <div class="row-between">
                  <span class="field-label">Line Items</span>
                  <button type="button" id="btn-add-line" class="btn btn-secondary btn-xs">+ Add item</button>
                </div>
                <div class="table-wrap">
                  <table class="table">
                    <thead>
                      <tr>
                        <th>Item</th>
                        <th class="num">Qty</th>
                        <th class="num">Price</th>
                        <th class="num">Total</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody id="review-lines-body">${lineItemRowsHtml(w.line_items)}</tbody>
                  </table>
                </div>
              </div>

              <div class="field">
                <label for="review-notes">Notes</label>
                <textarea id="review-notes" class="textarea">${escapeHtml(w.notes)}</textarea>
              </div>

              ${draft.raw_ocr_text ? `<div class="field"><span class="field-label">Raw Text</span><pre class="raw-text">${escapeHtml(draft.raw_ocr_text)}</pre></div>` : ""}
            </div>
          </details>

          <div class="row-between" style="padding-top:6px;">
            <button type="button" id="btn-review-discard" class="btn btn-secondary">Discard</button>
            <button type="submit" id="btn-review-save" class="btn btn-primary">Save Expense</button>
          </div>
        </form>
      </div>
    </div>
  `;

  // Load receipt preview blob
  const imgEl = panel.querySelector("#review-preview-img");
  const loadEl = panel.querySelector("#review-preview-loading");
  try {
    let url = previewBlobMap.get(draft.draft_id);
    if (!url) {
      url = await fetchAuthBlobUrl(`/api/ocr/drafts/${encodeURIComponent(draft.draft_id)}/preview`);
      previewBlobMap.set(draft.draft_id, url);
    }
    if (imgEl && loadEl) {
      imgEl.src = url;
      imgEl.style.display = "block";
      loadEl.style.display = "none";
    }
  } catch {
    if (loadEl) loadEl.textContent = "Preview unavailable";
  }

  const applyTf = () => {
    if (imgEl) imgEl.style.transform = `scale(${tf.zoom}) rotate(${tf.rotate}deg)`;
  };
  panel.querySelector("#btn-zoom-in")?.addEventListener("click", () => {
    tf.zoom = Math.min(2.4, round2(tf.zoom + 0.25));
    applyTf();
  });
  panel.querySelector("#btn-zoom-out")?.addEventListener("click", () => {
    tf.zoom = Math.max(0.5, round2(tf.zoom - 0.25));
    applyTf();
  });
  panel.querySelector("#btn-rotate")?.addEventListener("click", () => {
    tf.rotate = (tf.rotate + 90) % 360;
    applyTf();
  });

  // Queue navigation
  panel.querySelector("#btn-rev-prev")?.addEventListener("click", () => {
    setState({ reviewIndex: Math.max(0, idx - 1) });
    renderReviewQueue();
  });
  panel.querySelector("#btn-rev-next")?.addEventListener("click", () => {
    setState({ reviewIndex: Math.min(queue.length - 1, idx + 1) });
    renderReviewQueue();
  });

  // Duplicate actions
  panel.querySelector("#btn-dup-discard")?.addEventListener("click", () => discardDraft(draft));
  panel.querySelector("#btn-dup-save")?.addEventListener("click", () => confirmDraft(draft, true));

  // Form bindings
  const bind = (id, key, parse = (v) => v) => {
    panel.querySelector(`#${id}`)?.addEventListener("input", (e) => {
      w[key] = parse(e.target.value);
    });
  };
  bind("review-merchant", "merchant_name");
  bind("review-inv-num", "invoice_number");
  bind("review-date", "invoice_date");
  bind("review-currency", "currency");
  bind("review-payment", "payment_method");
  bind("review-category", "category_id");
  bind("review-gstin", "gstin");
  bind("review-notes", "notes");
  bind("review-subtotal", "subtotal", (v) => num(v));
  bind("review-tax", "total_tax", (v) => num(v));
  bind("review-total", "total_amount", (v) => num(v));

  const recalcTax = () => {
    const sum = round2(num(w.cgst_amount) + num(w.sgst_amount) + num(w.igst_amount) + num(w.other_tax_amount));
    w.total_tax = sum;
    const taxInput = $("review-tax");
    if (taxInput) taxInput.value = String(sum);
  };
  ["cgst", "sgst", "igst", "other-tax"].forEach((part) => {
    const key = part === "other-tax" ? "other_tax_amount" : `${part}_amount`;
    panel.querySelector(`#review-${part}`)?.addEventListener("input", (e) => {
      w[key] = num(e.target.value);
      recalcTax();
    });
  });

  // Line items editor
  const linesBody = panel.querySelector("#review-lines-body");
  const wireLines = () => {
    linesBody?.querySelectorAll("tr[data-line-idx]").forEach((tr) => {
      const i = Number(tr.dataset.lineIdx);
      tr.querySelectorAll("[data-lf]").forEach((inp) => {
        inp.addEventListener("input", () => {
          const f = inp.dataset.lf;
          w.line_items[i][f] = f === "description" ? inp.value : num(inp.value);
        });
      });
      tr.querySelector("[data-del-line]")?.addEventListener("click", () => {
        w.line_items.splice(i, 1);
        linesBody.innerHTML = lineItemRowsHtml(w.line_items);
        wireLines();
      });
    });
  };
  wireLines();

  panel.querySelector("#btn-add-line")?.addEventListener("click", () => {
    w.line_items.push({ description: "", quantity: 1, unit_price: 0, tax_rate: 0, total_price: 0 });
    if (linesBody) {
      linesBody.innerHTML = lineItemRowsHtml(w.line_items);
      wireLines();
    }
  });

  panel.querySelector("#btn-new-cat")?.addEventListener("click", () => openNewCategoryModal(w));
  panel.querySelector("#btn-review-discard")?.addEventListener("click", () => discardDraft(draft));
  panel.querySelector("#review-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    confirmDraft(draft, false);
  });
}
