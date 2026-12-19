/**
 * Budgets & Spending Alerts View: monthly budget configuration, color-coded
 * utilization cards, and interactive spending alerts history log.
 */

import { apiDelete, apiGet, apiPost, apiPut } from "./api.js";
import { refreshAlertsBadge, showToast } from "./app.js";
import { playChime } from "./sound_haptics.js";
import {
  currentMonthKey,
  escapeHtml,
  formatCurrency,
  formatDate,
  state,
} from "./state.js";
import {
  attachSpotlightCards,
  emptyStateSvgHtml,
  initSlidingPillTabs,
  renderRadialGaugeSvg,
} from "./ui_fx.js";

const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

let selectedMonth = currentMonthKey();
let alertsFilter = "all"; // "all" | "unread"
let lastUserId = null;
let activeRenderSeq = 0;
let activeAlertsSeq = 0;
let currentBudgets = [];
let currentAlerts = [];
let isSubmittingBudget = false;
let editingScopeLabel = "";

function resetUserStateIfChanged() {
  const currentUserId = state.user?.id ?? null;
  if (currentUserId !== lastUserId) {
    lastUserId = currentUserId;
    selectedMonth = currentMonthKey();
    alertsFilter = "all";
    currentBudgets = [];
    currentAlerts = [];
    isSubmittingBudget = false;
    editingScopeLabel = "";
  }
}

function getBudgetCurrency() {
  return String(state.user?.default_currency || "INR").trim().toUpperCase() || "INR";
}

function isValidMonthKey(value) {
  return MONTH_KEY_RE.test(String(value || "").trim());
}

function formatMonthLabel(monthKey) {
  const match = String(monthKey || "").match(/^(\d{4})-(\d{2})$/);
  if (!match) return String(monthKey || "");
  const dt = new Date(Number(match[1]), Number(match[2]) - 1, 1);
  return dt.toLocaleDateString("en-IN", { month: "long", year: "numeric" });
}

function formatAlertTimestamp(iso) {
  if (!iso) return "";
  const text = String(iso).trim();
  if (!text) return "";
  if (!text.includes("T") && !text.includes(" ")) {
    return formatDate(text);
  }
  const hasTz = /[Zz]|[+-]\d{2}:?\d{2}$/.test(text);
  const parsed = new Date(hasTz ? text : `${text.replace(" ", "T")}Z`);
  if (Number.isNaN(parsed.getTime())) {
    return formatDate(text);
  }
  const timeStr = parsed.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${formatDate(parsed)} • ${timeStr}`;
}

function getCategoryColor(categoryId) {
  if (categoryId === null || categoryId === undefined) return "";
  const categories = Array.isArray(state.categories) ? state.categories : [];
  const match = categories.find((cat) => Number(cat.id) === Number(categoryId));
  return match?.color || "#4f46e5";
}

function getBudgetTier(budget) {
  const pct = Number(budget?.pct_used ?? 0);
  const warningPct = Number(budget?.warning_pct ?? 80);
  const status = String(budget?.status || "").toLowerCase();

  if (pct >= 100 || status === "exceeded") {
    return {
      key: "exceeded",
      label: "Exceeded",
      badgeClass: "badge-danger",
      barClass: "progress-exceeded",
    };
  }
  if (pct >= warningPct || status === "warning") {
    return {
      key: "warning",
      label: "Warning",
      badgeClass: "badge-warning",
      barClass: "progress-warning",
    };
  }
  return {
    key: "ok",
    label: "On Track",
    badgeClass: "badge-success",
    barClass: "",
  };
}

function renderScopeOptionsHtml(selectedValue = "") {
  const categories = Array.isArray(state.categories) ? state.categories : [];
  const normalized = selectedValue === null || selectedValue === undefined ? "" : String(selectedValue);
  const options = [
    `<option value="" ${normalized === "" ? "selected" : ""}>Overall Monthly Budget</option>`,
  ];
  for (const cat of categories) {
    const idStr = String(cat.id);
    options.push(
      `<option value="${escapeHtml(idStr)}" ${
        normalized === idStr ? "selected" : ""
      }>${escapeHtml(cat.name)}</option>`
    );
  }
  return options.join("");
}

function findBudgetByScopeValue(scopeValue) {
  const isOverall = scopeValue === "" || scopeValue === null || scopeValue === undefined;
  return (
    currentBudgets.find((b) =>
      isOverall
        ? b.category_id === null || b.category_id === undefined
        : Number(b.category_id) === Number(scopeValue)
    ) || null
  );
}

function renderSummaryPillsHtml(budgets) {
  const list = Array.isArray(budgets) ? budgets : [];
  if (list.length === 0) {
    return `<span class="badge badge-neutral">No budgets configured</span>`;
  }
  const exceededCount = list.filter((b) => getBudgetTier(b).key === "exceeded").length;
  const warningCount = list.filter((b) => getBudgetTier(b).key === "warning").length;

  const pills = [`<span class="badge badge-primary">${list.length} Configured</span>`];
  if (exceededCount > 0) {
    pills.push(`<span class="badge badge-danger">${exceededCount} Exceeded</span>`);
  }
  if (warningCount > 0) {
    pills.push(`<span class="badge badge-warning">${warningCount} Near Limit</span>`);
  }
  if (exceededCount === 0 && warningCount === 0) {
    pills.push(`<span class="badge badge-success">All On Track</span>`);
  }
  return pills.join("");
}

function renderBudgetCardsHtml(budgets, currency) {
  const list = Array.isArray(budgets) ? budgets : [];
  if (list.length === 0) {
    return `
      <div class="card">
        <div class="card-body">
          ${emptyStateSvgHtml(
            "budgets",
            `No budgets for ${formatMonthLabel(selectedMonth)}`,
            "Set an Overall Monthly Budget or category spending caps above to monitor real-time pacing and alerts.",
            "Set Overall Monthly Budget",
            'id="btn-empty-focus-budget"'
          )}
        </div>
      </div>
    `;
  }

  const overallBudget = list.find((b) => b.category_id === null || b.category_id === undefined) || null;
  const categoryBudgets = list.filter((b) => b.category_id !== null && b.category_id !== undefined);

  let heroHtml = "";
  if (overallBudget) {
    const pct = Number(overallBudget.pct_used ?? 0);
    const tier = getBudgetTier(overallBudget);
    const spentNum = Number(overallBudget.spent_amount ?? 0);
    const limitNum = Number(overallBudget.amount_limit ?? 0);
    const diff = limitNum - spentNum;
    const gaugeColor =
      tier.barClass === "progress-exceeded"
        ? "var(--danger)"
        : tier.barClass === "progress-warning"
          ? "var(--warning)"
          : "var(--primary)";
    const statusLine =
      diff >= 0
        ? `${formatCurrency(diff, currency)} remaining comfortably across all categories`
        : `${formatCurrency(Math.abs(diff), currency)} over your monthly overall limit`;

    heroHtml = `
      <article class="lux-card budget-hero reveal-item" data-budget-card="${escapeHtml(overallBudget.id)}" style="margin-bottom:18px;">
        <div style="display:flex; flex-direction:column; gap:10px; flex:1; min-width:240px;">
          <div class="toolbar-group" style="gap:8px;">
            <span class="badge ${tier.badgeClass}">Overall Monthly Budget &bull; ${escapeHtml(tier.label)}</span>
            <span class="badge badge-neutral mono">${escapeHtml(overallBudget.month_key)}</span>
          </div>
          <div class="budget-hero-amount">
            ${escapeHtml(formatCurrency(spentNum, currency))}
            <span class="muted" style="font-size:1.05rem; font-weight:500;">/ ${escapeHtml(formatCurrency(limitNum, currency))}</span>
          </div>
          <p class="muted" style="margin:0; font-size:0.86rem;">
            ${escapeHtml(statusLine)} &bull; Alert threshold at ${escapeHtml(overallBudget.warning_pct)}%
          </p>
          <div class="toolbar-group" style="margin-top:4px;">
            <button type="button" class="btn btn-secondary btn-sm pressable" data-budget-edit="${escapeHtml(overallBudget.id)}">
              Edit Overall Cap
            </button>
            <button type="button" class="btn btn-ghost btn-sm pressable" style="color:var(--danger-text);" data-budget-delete="${escapeHtml(overallBudget.id)}">
              Delete
            </button>
          </div>
        </div>
        ${renderRadialGaugeSvg(pct, gaugeColor, `${Math.round(pct)}%`, tier.label, 124)}
      </article>
    `;
  }

  const cardsHtml = categoryBudgets
    .map((budget, idx) => {
      const pct = Number(budget.pct_used ?? 0);
      const clampedWidth = Math.min(Math.max(pct, 0), 100);
      const tier = getBudgetTier(budget);
      const catColor = getCategoryColor(budget.category_id);
      const spentNum = Number(budget.spent_amount ?? 0);
      const limitNum = Number(budget.amount_limit ?? 0);
      const diff = limitNum - spentNum;
      const statusText =
        diff >= 0
          ? `<span class="muted">${escapeHtml(formatCurrency(diff, currency))} remaining</span>`
          : `<span style="color: var(--danger-text); font-weight: 650;">${escapeHtml(
              formatCurrency(Math.abs(diff), currency)
            )} over limit</span>`;

      return `
        <article class="card lux-card reveal-item reveal-delay-${(idx % 3) + 1}" data-budget-card="${escapeHtml(budget.id)}">
          <div class="card-header" style="padding: 16px 18px 0;">
            <div style="display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1;">
              <span class="category-dot" style="width: 10px; height: 10px; background: ${escapeHtml(catColor)};" aria-hidden="true"></span>
              <div style="min-width: 0;">
                <h3 class="card-title" style="font-size: 0.94rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                  ${escapeHtml(budget.category_name)}
                </h3>
                <p class="card-subtitle" style="font-size: 0.74rem;">
                  Warn at ${escapeHtml(budget.warning_pct)}%
                </p>
              </div>
            </div>
            <span class="badge ${tier.badgeClass} tabular-nums">
              ${pct.toFixed(1)}%
            </span>
          </div>

          <div class="card-body" style="padding: 14px 18px; display: flex; flex-direction: column; gap: 10px;">
            <div class="tabular-nums" style="display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap;">
              <div>
                <strong style="font-size: 1.05rem;">${escapeHtml(formatCurrency(spentNum, currency))}</strong>
                <span class="muted" style="font-size: 0.84rem;">/ ${escapeHtml(formatCurrency(limitNum, currency))}</span>
              </div>
              <div style="font-size: 0.78rem;">${statusText}</div>
            </div>

            <div
              class="progress-track"
              role="progressbar"
              aria-valuenow="${Math.round(pct)}"
              aria-valuemin="0"
              aria-valuemax="100"
              aria-label="${escapeHtml(budget.category_name)} budget usage"
            >
              <div class="progress-bar ${tier.barClass}" style="width: ${clampedWidth}%;"></div>
            </div>
          </div>

          <div class="card-footer" style="padding: 10px 18px;">
            <span class="muted mono" style="font-size: 0.74rem;">${escapeHtml(budget.month_key)}</span>
            <div class="toolbar-group" style="gap:6px;">
              <button type="button" class="btn btn-secondary btn-xs pressable" data-budget-edit="${escapeHtml(budget.id)}">
                Edit
              </button>
              <button type="button" class="btn btn-ghost btn-xs pressable" style="color: var(--danger-text);" data-budget-delete="${escapeHtml(budget.id)}">
                Delete
              </button>
            </div>
          </div>
        </article>
      `;
    })
    .join("");

  const catGridHtml =
    categoryBudgets.length > 0 ? `<div class="cards-grid-3">${cardsHtml}</div>` : "";
  return `${heroHtml}${catGridHtml}`;
}

function renderAlertsListHtml(alerts, currency) {
  const list = Array.isArray(alerts) ? alerts : [];
  if (list.length === 0) {
    if (alertsFilter === "unread") {
      return emptyStateSvgHtml(
        "alerts",
        "All caught up",
        "Zero unread spending alerts right now.",
        "Show All Alerts",
        'id="btn-alerts-show-all"'
      );
    }
    return emptyStateSvgHtml(
      "alerts",
      "No spending alerts yet",
      "Alerts appear gently whenever monthly spend reaches your warning threshold or exceeds a budget limit."
    );
  }

  const rowsHtml = list
    .map((alert) => {
      const level = String(alert.level || "warning").toLowerCase();
      const isExceeded = level === "exceeded";
      const badgeClass = isExceeded ? "badge-danger" : "badge-warning";
      const badgeLabel = isExceeded ? "Exceeded" : "Warning";
      const isUnread = !alert.is_read;

      return `
        <article class="notification-item ${isUnread ? "is-unread" : ""}" data-alert-row="${escapeHtml(
          alert.id
        )}">
          <div class="notification-item-head" style="flex-wrap: wrap;">
            <div class="toolbar-group" style="gap: 8px;">
              <span class="badge ${badgeClass}">${badgeLabel}</span>
              <strong style="font-size: 0.9rem;">${escapeHtml(alert.title)}</strong>
              ${
                alert.month_key
                  ? `<span class="badge badge-neutral mono">${escapeHtml(alert.month_key)}</span>`
                  : ""
              }
              ${isUnread ? `<span class="badge badge-primary">Unread</span>` : ""}
            </div>
            <span class="notification-time">${escapeHtml(
              formatAlertTimestamp(alert.created_at)
            )}</span>
          </div>

          <p class="notification-message">${escapeHtml(alert.message)}</p>

          <div style="display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-top: 2px;">
            <div class="tabular-nums muted" style="font-size: 0.8rem;">
              Spent: <strong style="color: var(--text);">${escapeHtml(
                formatCurrency(alert.spent_amount, currency)
              )}</strong>
              &nbsp;vs&nbsp;
              Limit: <strong style="color: var(--text);">${escapeHtml(
                formatCurrency(alert.limit_amount, currency)
              )}</strong>
              ${
                alert.email_sent
                  ? `&nbsp;&bull;&nbsp;<span title="Email alert sent">Email notified</span>`
                  : ""
              }
            </div>

            <div class="notification-actions">
              ${
                isUnread
                  ? `<button type="button" class="btn btn-secondary btn-xs" data-alert-mark-read="${escapeHtml(
                      alert.id
                    )}">Mark Read</button>`
                  : `<span class="badge badge-neutral">Read</span>`
              }
            </div>
          </div>
        </article>
      `;
    })
    .join("");

  return `<div class="notifications-list">${rowsHtml}</div>`;
}

function updateFormScopeHint(container) {
  const scopeSelect = container.querySelector("#budget-scope-select");
  const hintEl = container.querySelector("#budget-scope-hint");
  const currency = getBudgetCurrency();
  if (!scopeSelect || !hintEl) return;

  const existing = findBudgetByScopeValue(scopeSelect.value);
  if (existing) {
    hintEl.textContent = `Existing budget for ${existing.category_name} (${selectedMonth}): ${formatCurrency(
      existing.amount_limit,
      currency
    )} (warn at ${existing.warning_pct}%). Submitting will update it.`;
  } else if (editingScopeLabel) {
    hintEl.textContent = `Editing ${editingScopeLabel} for ${formatMonthLabel(selectedMonth)}.`;
  } else {
    const label =
      scopeSelect.options[scopeSelect.selectedIndex]?.textContent || "Overall Monthly Budget";
    hintEl.textContent = `No budget set yet for ${label} in ${formatMonthLabel(selectedMonth)}.`;
  }
}

function updateBudgetsSection(container) {
  const currency = getBudgetCurrency();
  const gridRegion = container.querySelector("#budgets-grid-region");
  const summaryRegion = container.querySelector("#budgets-summary-pills");
  const monthLabelEl = container.querySelector("#budgets-month-label");
  const countLabelEl = container.querySelector("#budgets-count-label");

  if (monthLabelEl) {
    monthLabelEl.textContent = formatMonthLabel(selectedMonth);
  }
  if (countLabelEl) {
    countLabelEl.textContent = `${currentBudgets.length} ${
      currentBudgets.length === 1 ? "budget" : "budgets"
    } (${currency})`;
  }
  if (summaryRegion) {
    summaryRegion.innerHTML = renderSummaryPillsHtml(currentBudgets);
  }
  if (gridRegion) {
    gridRegion.innerHTML = renderBudgetCardsHtml(currentBudgets, currency);
  }

  updateFormScopeHint(container);
  bindBudgetCardEvents(container);
  attachSpotlightCards(container);
}

function updateAlertsSection(container) {
  const currency = getBudgetCurrency();
  const listRegion = container.querySelector("#alerts-history-region");
  const subtitleEl = container.querySelector("#alerts-history-subtitle");
  const markAllBtn = container.querySelector("#btn-alerts-mark-all");

  const unreadInList = currentAlerts.filter((a) => !a.is_read).length;
  const totalUnread = Math.max(unreadInList, Number(state.unreadAlertsCount || 0));

  container.querySelectorAll("[data-alerts-filter]").forEach((btn) => {
    const isMatch = btn.getAttribute("data-alerts-filter") === alertsFilter;
    btn.classList.toggle("active", isMatch);
    btn.setAttribute("aria-pressed", String(isMatch));
  });

  if (subtitleEl) {
    if (alertsFilter === "unread") {
      subtitleEl.textContent = `${currentAlerts.length} unread ${
        currentAlerts.length === 1 ? "alert" : "alerts"
      }`;
    } else {
      subtitleEl.textContent = `${currentAlerts.length} total ${
        currentAlerts.length === 1 ? "alert" : "alerts"
      } (${unreadInList} unread)`;
    }
  }

  if (markAllBtn) {
    markAllBtn.disabled = totalUnread <= 0 && unreadInList <= 0;
  }

  if (listRegion) {
    listRegion.innerHTML = renderAlertsListHtml(currentAlerts, currency);
  }

  container.querySelectorAll(".segmented-control").forEach((bar) => {
    if (bar.querySelector("[data-alerts-filter]")) {
      initSlidingPillTabs(bar, ".pill-btn");
    }
  });

  bindAlertItemEvents(container);
}

async function reloadAlertsOnly(container) {
  const reqSeq = ++activeAlertsSeq;
  try {
    const alerts = await apiGet("/api/alerts", {
      unread_only: alertsFilter === "unread",
      limit: 50,
    });
    if (reqSeq !== activeAlertsSeq || !container.isConnected || !state.user) return;
    currentAlerts = Array.isArray(alerts) ? alerts : [];
    updateAlertsSection(container);
  } catch (err) {
    if (reqSeq !== activeAlertsSeq) return;
    if (err?.status !== 401) {
      showToast(err?.message || "Failed to load spending alerts.", "error");
    }
  }
}

async function reloadBudgetsAndAlerts(container) {
  const reqSeq = ++activeRenderSeq;
  const alertsSeq = ++activeAlertsSeq;

  const [budgetsRes, alertsRes] = await Promise.allSettled([
    apiGet("/api/budgets", { month_key: selectedMonth }),
    apiGet("/api/alerts", { unread_only: alertsFilter === "unread", limit: 50 }),
  ]);

  if (
    reqSeq !== activeRenderSeq ||
    alertsSeq !== activeAlertsSeq ||
    !container.isConnected ||
    !state.user
  ) {
    return;
  }

  if (budgetsRes.status === "fulfilled") {
    currentBudgets = Array.isArray(budgetsRes.value) ? budgetsRes.value : [];
  } else if (budgetsRes.reason?.status !== 401) {
    showToast(budgetsRes.reason?.message || "Failed to load monthly budgets.", "error");
  }

  if (alertsRes.status === "fulfilled") {
    currentAlerts = Array.isArray(alertsRes.value) ? alertsRes.value : [];
  } else if (alertsRes.reason?.status !== 401) {
    showToast(alertsRes.reason?.message || "Failed to load spending alerts.", "error");
  }

  updateBudgetsSection(container);
  updateAlertsSection(container);
}

function prefillFormFromBudget(container, budget) {
  const scopeSelect = container.querySelector("#budget-scope-select");
  const limitInput = container.querySelector("#budget-limit-input");
  const warningInput = container.querySelector("#budget-warning-input");
  const resetBtn = container.querySelector("#btn-budget-form-reset");
  const formCard = container.querySelector("#budget-form-card");

  if (!scopeSelect || !limitInput || !warningInput) return;

  scopeSelect.value =
    budget.category_id === null || budget.category_id === undefined
      ? ""
      : String(budget.category_id);
  limitInput.value = String(budget.amount_limit ?? "");
  warningInput.value = String(budget.warning_pct ?? 80);
  editingScopeLabel = budget.category_name || "Budget";

  resetBtn?.classList.remove("hidden");
  updateFormScopeHint(container);

  formCard?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  limitInput.focus();
  limitInput.select?.();
}

function resetBudgetForm(container) {
  const scopeSelect = container.querySelector("#budget-scope-select");
  const limitInput = container.querySelector("#budget-limit-input");
  const warningInput = container.querySelector("#budget-warning-input");
  const resetBtn = container.querySelector("#btn-budget-form-reset");

  if (scopeSelect) scopeSelect.value = "";
  if (limitInput) limitInput.value = "";
  if (warningInput) warningInput.value = "80";
  editingScopeLabel = "";
  resetBtn?.classList.add("hidden");
  updateFormScopeHint(container);
}

function bindBudgetCardEvents(container) {
  container.querySelector("#btn-empty-focus-budget")?.addEventListener("click", () => {
    const scopeSelect = container.querySelector("#budget-scope-select");
    const limitInput = container.querySelector("#budget-limit-input");
    if (scopeSelect) scopeSelect.value = "";
    updateFormScopeHint(container);
    limitInput?.focus();
  });

  container.querySelectorAll("[data-budget-edit]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idNum = Number(btn.getAttribute("data-budget-edit"));
      const budget = currentBudgets.find((b) => Number(b.id) === idNum);
      if (budget) {
        prefillFormFromBudget(container, budget);
      }
    });
  });

  container.querySelectorAll("[data-budget-delete]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const idNum = Number(btn.getAttribute("data-budget-delete"));
      if (!Number.isFinite(idNum)) return;
      const targetBudget = currentBudgets.find((b) => Number(b.id) === idNum);

      btn.disabled = true;
      try {
        await apiDelete(`/api/budgets/${encodeURIComponent(idNum)}`);
        await refreshAlertsBadge();
        showToast(
          `Deleted ${targetBudget?.category_name || "budget"} for ${selectedMonth}.`,
          "success"
        );
        if (editingScopeLabel && targetBudget?.category_name === editingScopeLabel) {
          resetBudgetForm(container);
        }
        await reloadBudgetsAndAlerts(container);
      } catch (err) {
        btn.disabled = false;
        if (err?.status !== 401) {
          showToast(err?.message || "Failed to delete budget.", "error");
        }
      }
    });
  });
}

function bindAlertItemEvents(container) {
  container.querySelector("#btn-alerts-show-all")?.addEventListener("click", () => {
    if (alertsFilter === "all") return;
    alertsFilter = "all";
    reloadAlertsOnly(container);
  });

  container.querySelectorAll("[data-alert-mark-read]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const alertId = btn.getAttribute("data-alert-mark-read");
      if (!alertId) return;

      btn.disabled = true;
      try {
        await apiPost(`/api/alerts/${encodeURIComponent(alertId)}/read`);
        await refreshAlertsBadge();
        await reloadAlertsOnly(container);
        showToast("Alert marked as read.", "success");
      } catch (err) {
        btn.disabled = false;
        if (err?.status !== 401) {
          showToast(err?.message || "Failed to mark alert as read.", "error");
        }
      }
    });
  });
}

function bindStaticEvents(container) {
  const monthInput = container.querySelector("#budgets-month-input");
  const todayBtn = container.querySelector("#btn-budgets-current-month");
  const scopeSelect = container.querySelector("#budget-scope-select");
  const limitInput = container.querySelector("#budget-limit-input");
  const warningInput = container.querySelector("#budget-warning-input");
  const resetBtn = container.querySelector("#btn-budget-form-reset");
  const form = container.querySelector("#budget-upsert-form");
  const submitBtn = container.querySelector("#btn-save-budget");

  monthInput?.addEventListener("change", () => {
    const val = String(monthInput.value || "").trim();
    if (!isValidMonthKey(val)) {
      monthInput.value = selectedMonth;
      showToast("Please select a valid month (YYYY-MM).", "warning");
      return;
    }
    if (val === selectedMonth) return;
    selectedMonth = val;
    todayBtn?.classList.toggle("hidden", selectedMonth === currentMonthKey());
    const formSubtitle = container.querySelector("#budget-form-subtitle");
    if (formSubtitle) {
      formSubtitle.textContent = `Configure spending limits for ${formatMonthLabel(
        selectedMonth
      )} in ${getBudgetCurrency()}`;
    }
    reloadBudgetsAndAlerts(container);
  });

  todayBtn?.addEventListener("click", () => {
    const curr = currentMonthKey();
    if (selectedMonth === curr) return;
    selectedMonth = curr;
    if (monthInput) monthInput.value = curr;
    todayBtn.classList.add("hidden");
    const formSubtitle = container.querySelector("#budget-form-subtitle");
    if (formSubtitle) {
      formSubtitle.textContent = `Configure spending limits for ${formatMonthLabel(
        selectedMonth
      )} in ${getBudgetCurrency()}`;
    }
    reloadBudgetsAndAlerts(container);
  });

  scopeSelect?.addEventListener("change", () => {
    editingScopeLabel = "";
    const existing = findBudgetByScopeValue(scopeSelect.value);
    if (existing && limitInput && limitInput.value.trim() === "") {
      limitInput.value = String(existing.amount_limit ?? "");
      if (warningInput) {
        warningInput.value = String(existing.warning_pct ?? 80);
      }
      resetBtn?.classList.remove("hidden");
    }
    updateFormScopeHint(container);
  });

  resetBtn?.addEventListener("click", () => {
    resetBudgetForm(container);
  });

  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (isSubmittingBudget) return;

    const rawLimit = String(limitInput?.value ?? "").trim();
    const amountLimit = Number(rawLimit);
    if (!rawLimit || !Number.isFinite(amountLimit) || amountLimit < 0) {
      showToast("Please enter a valid non-negative monthly budget limit.", "warning");
      limitInput?.focus();
      return;
    }

    const rawWarn = String(warningInput?.value ?? "80").trim();
    const warnNum = rawWarn === "" ? 80 : Number(rawWarn);
    const warningPct = Math.round(warnNum);
    if (!Number.isFinite(warnNum) || warningPct < 0 || warningPct > 100) {
      showToast("Warning threshold must be between 0% and 100%.", "warning");
      warningInput?.focus();
      return;
    }

    const rawScope = scopeSelect ? scopeSelect.value : "";
    const categoryId = rawScope === "" ? null : Number(rawScope);
    const payload = {
      category_id: Number.isFinite(categoryId) ? categoryId : null,
      month_key: selectedMonth,
      amount_limit: Math.round(amountLimit * 100) / 100,
      warning_pct: warningPct,
    };

    isSubmittingBudget = true;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Saving...";
    }

    try {
      const saved = await apiPut("/api/budgets", payload);
      await refreshAlertsBadge();
      playChime("save");
      const label = saved?.category_name || "Budget";
      const currency = getBudgetCurrency();
      showToast(
        `Saved ${label} (${formatCurrency(payload.amount_limit, currency)} for ${selectedMonth}).`,
        "success"
      );
      editingScopeLabel = "";
      resetBtn?.classList.add("hidden");
      await reloadBudgetsAndAlerts(container);
    } catch (err) {
      if (err?.status !== 401) {
        showToast(err?.message || "Failed to save budget.", "error");
      }
    } finally {
      isSubmittingBudget = false;
      if (submitBtn && container.isConnected) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Set / Update Budget";
      }
    }
  });

  container.querySelectorAll("[data-alerts-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextFilter = btn.getAttribute("data-alerts-filter");
      if (!nextFilter || nextFilter === alertsFilter) return;
      alertsFilter = nextFilter;
      reloadAlertsOnly(container);
    });
  });

  container.querySelector("#btn-alerts-mark-all")?.addEventListener("click", async (event) => {
    const btn = event.currentTarget;
    btn.disabled = true;
    try {
      await apiPost("/api/alerts/read-all");
      await refreshAlertsBadge();
      await reloadAlertsOnly(container);
      showToast("All alerts marked as read.", "success");
    } catch (err) {
      btn.disabled = false;
      if (err?.status !== 401) {
        showToast(err?.message || "Failed to mark alerts as read.", "error");
      }
    }
  });
}

/**
 * Render the Budgets & Spending Alerts view inside the given container.
 * @param {HTMLElement | null} [containerEl]
 */
export async function renderBudgets(containerEl = null) {
  const container = containerEl || document.getElementById("view-budgets");
  if (!container) return;

  resetUserStateIfChanged();
  if (!state.user) {
    container.innerHTML = "";
    return;
  }

  const renderSeq = ++activeRenderSeq;
  const alertsSeq = ++activeAlertsSeq;

  if (!isValidMonthKey(selectedMonth)) {
    selectedMonth = currentMonthKey();
  }

  const budgetCurrency = getBudgetCurrency();

  if (!container.querySelector("#budgets-toolbar")) {
    container.innerHTML = `
      <div class="card">
        <div class="card-body empty-state">
          <span class="spinner" aria-hidden="true"></span>
          <p class="muted" style="margin: 0;">Loading monthly budgets and alerts...</p>
        </div>
      </div>
    `;
  }

  const [budgetsRes, alertsRes] = await Promise.allSettled([
    apiGet("/api/budgets", { month_key: selectedMonth }),
    apiGet("/api/alerts", { unread_only: alertsFilter === "unread", limit: 50 }),
  ]);

  if (
    renderSeq !== activeRenderSeq ||
    alertsSeq !== activeAlertsSeq ||
    !container.isConnected ||
    !state.user
  ) {
    return;
  }

  if (budgetsRes.status === "fulfilled") {
    currentBudgets = Array.isArray(budgetsRes.value) ? budgetsRes.value : [];
  } else {
    currentBudgets = [];
    if (budgetsRes.reason?.status !== 401) {
      showToast(budgetsRes.reason?.message || "Failed to load monthly budgets.", "error");
    }
  }

  if (alertsRes.status === "fulfilled") {
    currentAlerts = Array.isArray(alertsRes.value) ? alertsRes.value : [];
  } else {
    currentAlerts = [];
    if (alertsRes.reason?.status !== 401) {
      showToast(alertsRes.reason?.message || "Failed to load spending alerts.", "error");
    }
  }

  const isCurrentMonth = selectedMonth === currentMonthKey();

  container.innerHTML = `
    <div id="budgets-toolbar" class="view-toolbar">
      <div class="toolbar-group">
        <label for="budgets-month-input" class="form-label" style="margin: 0;">Month</label>
        <input
          type="month"
          id="budgets-month-input"
          class="form-control"
          value="${escapeHtml(selectedMonth)}"
          style="width: auto; min-width: 170px;"
          aria-label="Select budget month"
        />
        <button
          type="button"
          id="btn-budgets-current-month"
          class="btn btn-secondary btn-sm ${isCurrentMonth ? "hidden" : ""}"
        >
          Current Month
        </button>
      </div>

      <div class="toolbar-group" id="budgets-summary-pills">
        ${renderSummaryPillsHtml(currentBudgets)}
      </div>
    </div>

    <section id="budget-form-card" class="card" aria-label="Set or Update Budget">
      <div class="card-header">
        <div>
          <h2 class="card-title">Set / Update Budget</h2>
          <p id="budget-form-subtitle" class="card-subtitle">
            Configure spending limits for ${escapeHtml(formatMonthLabel(selectedMonth))} in ${escapeHtml(
              budgetCurrency
            )}
          </p>
        </div>
        <button type="button" id="btn-budget-form-reset" class="btn btn-ghost btn-xs hidden">
          Reset Form
        </button>
      </div>

      <form id="budget-upsert-form" novalidate>
        <div class="card-body">
          <div class="form-grid-3">
            <div class="form-group">
              <label for="budget-scope-select" class="form-label">Scope</label>
              <select id="budget-scope-select" name="category_id" class="form-control">
                ${renderScopeOptionsHtml("")}
              </select>
            </div>

            <div class="form-group">
              <label for="budget-limit-input" class="form-label">
                Monthly Limit (${escapeHtml(budgetCurrency)})
              </label>
              <input
                type="number"
                id="budget-limit-input"
                name="amount_limit"
                class="form-control tabular-nums"
                min="0"
                step="0.01"
                placeholder="e.g. 25000"
                required
              />
            </div>

            <div class="form-group">
              <label for="budget-warning-input" class="form-label">Warning Threshold (%)</label>
              <input
                type="number"
                id="budget-warning-input"
                name="warning_pct"
                class="form-control tabular-nums"
                min="0"
                max="100"
                step="1"
                value="80"
                required
              />
            </div>
          </div>
        </div>

        <div class="card-footer">
          <span id="budget-scope-hint" class="muted" style="font-size: 0.82rem;"></span>
          <button type="submit" id="btn-save-budget" class="btn btn-primary">
            Set / Update Budget
          </button>
        </div>
      </form>
    </section>

    <section aria-label="Monthly Budgets">
      <div class="section-header" style="margin-bottom: 12px;">
        <div>
          <h2 class="card-title">
            Monthly Budgets &mdash; <span id="budgets-month-label">${escapeHtml(
              formatMonthLabel(selectedMonth)
            )}</span>
          </h2>
        </div>
        <span id="budgets-count-label" class="muted" style="font-size: 0.84rem;"></span>
      </div>
      <div id="budgets-grid-region"></div>
    </section>

    <section id="alerts-history-card" class="card" aria-label="Spending Alerts History">
      <div class="card-header">
        <div>
          <h2 class="card-title">Spending Alerts History</h2>
          <p id="alerts-history-subtitle" class="card-subtitle"></p>
        </div>
        <div class="toolbar-group">
          <div class="segmented-control" role="group" aria-label="Filter spending alerts">
            <button
              type="button"
              id="btn-alerts-filter-all"
              class="pill-btn ${alertsFilter === "all" ? "active" : ""}"
              data-alerts-filter="all"
              aria-pressed="${alertsFilter === "all"}"
            >
              All
            </button>
            <button
              type="button"
              id="btn-alerts-filter-unread"
              class="pill-btn ${alertsFilter === "unread" ? "active" : ""}"
              data-alerts-filter="unread"
              aria-pressed="${alertsFilter === "unread"}"
            >
              Unread Only
            </button>
          </div>
          <button type="button" id="btn-alerts-mark-all" class="btn btn-secondary btn-sm">
            Mark All Read
          </button>
        </div>
      </div>

      <div id="alerts-history-region" class="card-body" style="padding: 0;"></div>
    </section>
  `;

  bindStaticEvents(container);
  updateBudgetsSection(container);
  updateAlertsSection(container);
}
