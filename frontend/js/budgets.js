/**
 * Minimal Budgets & Alerts view: month picker, simple limit form, flat progress bars, alerts list.
 */

import { apiDelete, apiGet, apiPost, apiPut } from "./api.js";
import { openModal, refreshAlertsBadge, showToast } from "./app.js";
import { currentMonthKey, escapeHtml, formatCurrency, formatDate, state } from "./state.js";

let monthKey = currentMonthKey();

function $(id) {
  return document.getElementById(id);
}

function statusMeta(status) {
  if (status === "exceeded") return { bar: "is-over", cls: "is-over", label: "Over" };
  if (status === "warning") return { bar: "is-warn", cls: "is-warn", label: "Near" };
  return { bar: "", cls: "is-ok", label: "On track" };
}

function scopeOptions(selected) {
  const cats = Array.isArray(state.categories) ? state.categories : [];
  return [
    `<option value="" ${selected === "" ? "selected" : ""}>Overall Monthly</option>`,
    ...cats.map(
      (c) => `<option value="${escapeHtml(c.id)}" ${String(c.id) === String(selected) ? "selected" : ""}>${escapeHtml(c.name)}</option>`
    ),
  ].join("");
}

function openDeleteBudgetModal(budget) {
  openModal(
    "Delete Budget",
    `<div class="form-stack">
      <p style="margin:0;">Remove the budget for <strong>${escapeHtml(budget.category_name)}</strong> (${escapeHtml(budget.month_key)})?</p>
      <div class="row-between">
        <button type="button" class="btn btn-secondary btn-sm" data-modal-close>Cancel</button>
        <button type="button" class="btn btn-danger btn-sm" id="btn-del-budget-ok">Delete</button>
      </div>
    </div>`,
    (dialog, closeFn) => {
      dialog.querySelector("#btn-del-budget-ok")?.addEventListener("click", async () => {
        try {
          await apiDelete(`/api/budgets/${encodeURIComponent(budget.id)}`);
          closeFn();
          await refreshAlertsBadge();
          showToast("Budget deleted.", "success");
          await renderBudgets();
        } catch (err) {
          showToast(err.message || "Could not delete budget.", "error");
        }
      });
    }
  );
}

export async function renderBudgets() {
  const container = $("view-budgets");
  if (!container) return;

  container.innerHTML = `<div class="empty-box"><div class="spinner"></div></div>`;

  try {
    const [budgets, alerts] = await Promise.all([
      apiGet("/api/budgets", { month_key: monthKey }),
      apiGet("/api/alerts", { unread_only: false, limit: 50 }),
    ]);

    const currency = state.activeCurrency || state.user?.default_currency || "INR";
    const bList = Array.isArray(budgets) ? budgets : [];
    const aList = Array.isArray(alerts) ? alerts : [];
    const unread = aList.filter((a) => !a.is_read).length;

    container.innerHTML = `
      <div class="row-between">
        <div class="field" style="width:170px;">
          <label for="budget-month">Month</label>
          <input type="month" id="budget-month" class="input" value="${escapeHtml(monthKey)}" />
        </div>
      </div>

      <div class="card">
        <h2 class="card-title" style="margin-bottom:12px;">Set Limit</h2>
        <form id="budget-form" class="form-grid-3" style="align-items:end;" novalidate>
          <div class="field">
            <label for="bf-scope">Scope</label>
            <select id="bf-scope" class="select">${scopeOptions("")}</select>
          </div>
          <div class="field">
            <label for="bf-limit">Monthly Limit (${escapeHtml(currency)})</label>
            <input type="number" id="bf-limit" class="input num" min="0" step="0.01" placeholder="25000" required />
          </div>
          <button type="submit" class="btn btn-primary">Save</button>
        </form>
      </div>

      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Limits</h2>
        </div>
        ${
          bList.length === 0
            ? `<div class="empty-box">No budgets set for ${escapeHtml(monthKey)}.</div>`
            : `<div class="budget-grid">
                ${bList
                  .map((b) => {
                    const meta = statusMeta(b.status);
                    const pct = Math.min(100, Math.max(0, Number(b.pct_used || 0)));
                    return `
                      <div class="card" style="padding:14px 16px;">
                        <div class="row-between" style="margin-bottom:8px;">
                          <strong>${escapeHtml(b.category_name)}</strong>
                          <span class="status-text ${meta.cls}">${meta.label} (${Number(b.pct_used || 0).toFixed(0)}%)</span>
                        </div>
                        <div class="progress-track" style="margin-bottom:8px;">
                          <div class="progress-fill ${meta.bar}" style="width:${pct}%;"></div>
                        </div>
                        <div class="row-between" style="font-size:0.82rem;">
                          <span class="tabular">${escapeHtml(formatCurrency(b.spent_amount, currency))} / ${escapeHtml(formatCurrency(b.amount_limit, currency))}</span>
                          <div class="row-wrap" style="gap:4px;">
                            <button type="button" class="btn btn-ghost btn-xs" data-edit-b="${escapeHtml(b.id)}">Edit</button>
                            <button type="button" class="btn btn-ghost btn-xs" data-del-b="${escapeHtml(b.id)}" style="color:var(--danger);">Delete</button>
                          </div>
                        </div>
                      </div>`;
                  })
                  .join("")}
              </div>`
        }
      </div>

      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Alerts</h2>
          ${unread > 0 ? `<button type="button" id="btn-budgets-read-all" class="btn btn-secondary btn-xs">Mark all read</button>` : ""}
        </div>
        ${
          aList.length === 0
            ? `<div class="empty-box">No alerts.</div>`
            : `<div class="table-wrap">
                <table class="table">
                  <thead>
                    <tr>
                      <th>Alert</th>
                      <th>Date</th>
                      <th class="num">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${aList
                      .map(
                        (a) => `
                        <tr>
                          <td>
                            <div style="font-weight:${a.is_read ? "400" : "600"};">${escapeHtml(a.title)}</div>
                            <div class="muted" style="font-size:0.78rem;">${escapeHtml(a.message)}</div>
                          </td>
                          <td class="muted">${escapeHtml(formatDate(a.created_at))}</td>
                          <td class="num">
                            ${!a.is_read ? `<button type="button" class="btn btn-ghost btn-xs" data-read-a="${escapeHtml(a.id)}">Mark read</button>` : `<span class="muted" style="font-size:0.76rem;">Read</span>`}
                          </td>
                        </tr>`
                      )
                      .join("")}
                  </tbody>
                </table>
              </div>`
        }
      </div>
    `;

    container.querySelector("#budget-month")?.addEventListener("change", (e) => {
      if (e.target.value) {
        monthKey = e.target.value;
        renderBudgets();
      }
    });

    container.querySelector("#budget-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const scopeVal = container.querySelector("#bf-scope")?.value;
      const limit = Number(container.querySelector("#bf-limit")?.value);
      if (!Number.isFinite(limit) || limit <= 0) {
        showToast("Enter a valid monthly limit.", "warning");
        return;
      }
      try {
        await apiPut("/api/budgets", {
          category_id: scopeVal ? Number(scopeVal) : null,
          month_key: monthKey,
          amount_limit: limit,
          warning_pct: 80,
        });
        await refreshAlertsBadge();
        showToast("Budget saved.", "success");
        await renderBudgets();
      } catch (err) {
        showToast(err.message || "Could not save budget.", "error");
      }
    });

    container.querySelectorAll("[data-edit-b]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const b = bList.find((x) => Number(x.id) === Number(btn.dataset.editB));
        if (!b) return;
        const scope = container.querySelector("#bf-scope");
        const limit = container.querySelector("#bf-limit");
        if (scope) scope.value = b.category_id === null ? "" : String(b.category_id);
        if (limit) {
          limit.value = String(b.amount_limit);
          limit.focus();
        }
      });
    });

    container.querySelectorAll("[data-del-b]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const b = bList.find((x) => Number(x.id) === Number(btn.dataset.delB));
        if (b) openDeleteBudgetModal(b);
      });
    });

    container.querySelector("#btn-budgets-read-all")?.addEventListener("click", async () => {
      try {
        await apiPost("/api/alerts/read-all");
        await refreshAlertsBadge();
        await renderBudgets();
      } catch (err) {
        showToast(err.message || "Failed to update alerts.", "error");
      }
    });

    container.querySelectorAll("[data-read-a]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await apiPost(`/api/alerts/${encodeURIComponent(btn.dataset.readA)}/read`);
          await refreshAlertsBadge();
          await renderBudgets();
        } catch (err) {
          showToast(err.message || "Failed to mark alert read.", "error");
        }
      });
    });
  } catch (err) {
    container.innerHTML = `<div class="banner banner-danger">${escapeHtml(err.message || "Could not load budgets.")}</div>`;
  }
}
