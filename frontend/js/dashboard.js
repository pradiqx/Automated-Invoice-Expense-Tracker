/**
 * Dashboard View: period/currency filters, spending alerts banner, KPI cards,
 * Chart.js trend & category charts (theme-aware), budget progress, and recent invoices.
 */

import { apiGet } from "./api.js";
import { navigateTo, showToast } from "./app.js";
import {
  currentMonthKey,
  escapeHtml,
  formatCurrency,
  formatDate,
  setState,
  state,
} from "./state.js";
import {
  animateCountUp,
  attachSpotlightCards,
  emptyStateSvgHtml,
  initSlidingPillTabs,
  renderRadialGaugeSvg,
  renderSparklineSvg,
  skeletonDashboardHtml,
} from "./ui_fx.js";

const COLOR_HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
const FALLBACK_PALETTE = [
  "#10b981",
  "#818cf8",
  "#e2d9c5",
  "#f59e0b",
  "#22d3ee",
  "#fb7185",
  "#34d399",
  "#a78bfa",
  "#64748b",
];

let activePeriod = "month";
let activeGranularity = "daily";
let granularityPinnedByUser = false;
let dismissedAlertSignature = "";
let lastUserId = null;
let activeRenderSeq = 0;
let activeTrendSeq = 0;

let trendChartInstance = null;
let categoryChartInstance = null;

function destroyTrendChart() {
  if (trendChartInstance) {
    trendChartInstance.destroy();
    trendChartInstance = null;
  }
  const canvas = document.getElementById("dash-trend-chart");
  if (canvas && typeof window.Chart?.getChart === "function") {
    window.Chart.getChart(canvas)?.destroy();
  }
}

function destroyCategoryChart() {
  if (categoryChartInstance) {
    categoryChartInstance.destroy();
    categoryChartInstance = null;
  }
  const canvas = document.getElementById("dash-category-chart");
  if (canvas && typeof window.Chart?.getChart === "function") {
    window.Chart.getChart(canvas)?.destroy();
  }
}

function destroyCharts() {
  destroyTrendChart();
  destroyCategoryChart();
}

function resetUserSessionStateIfChanged() {
  const currentUserId = state.user?.id ?? null;
  if (currentUserId !== lastUserId) {
    lastUserId = currentUserId;
    activePeriod = "month";
    activeGranularity = "daily";
    granularityPinnedByUser = false;
    dismissedAlertSignature = "";
    destroyCharts();
  }
}

function toLocalIsoDate(dateObj) {
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, "0");
  const day = String(dateObj.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getPeriodRange(period) {
  const now = new Date();
  if (period === "month") {
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    return {
      start_date: toLocalIsoDate(start),
      end_date: toLocalIsoDate(end),
      caption: start.toLocaleDateString("en-IN", { month: "long", year: "numeric" }),
    };
  }
  if (period === "30d") {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
    return {
      start_date: toLocalIsoDate(start),
      end_date: toLocalIsoDate(now),
      caption: `${formatDate(toLocalIsoDate(start))} – ${formatDate(toLocalIsoDate(now))}`,
    };
  }
  return {
    start_date: undefined,
    end_date: undefined,
    caption: "All recorded invoices",
  };
}

function sanitizeColor(color, index = 0) {
  if (typeof color === "string" && COLOR_HEX_RE.test(color.trim())) {
    return color.trim();
  }
  return FALLBACK_PALETTE[index % FALLBACK_PALETTE.length];
}

function formatMonthLabel(monthKey) {
  const match = String(monthKey || "").match(/^(\d{4})-(\d{2})$/);
  if (!match) return String(monthKey || "");
  const dt = new Date(Number(match[1]), Number(match[2]) - 1, 1);
  return dt.toLocaleDateString("en-IN", { month: "long", year: "numeric" });
}

function formatAxisCurrency(value, currency) {
  const num = Number(value) || 0;
  const code = String(currency || "INR").trim().toUpperCase() || "INR";
  const locale = code === "INR" ? "en-IN" : "en-US";
  try {
    if (Math.abs(num) >= 1000) {
      return new Intl.NumberFormat(locale, {
        style: "currency",
        currency: code,
        notation: "compact",
        maximumFractionDigits: 1,
      }).format(num);
    }
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: code,
      maximumFractionDigits: 0,
    }).format(num);
  } catch {
    return `${code} ${Math.round(num)}`;
  }
}

function getChartThemeTokens() {
  const isDark =
    document.documentElement.dataset.theme === "dark" || state.theme === "dark";
  const styles = getComputedStyle(document.documentElement);
  const readVar = (name, fallback) => styles.getPropertyValue(name).trim() || fallback;

  return {
    isDark,
    text: readVar("--text", isDark ? "#f1f5f9" : "#0f172a"),
    textMuted: readVar("--text-muted", isDark ? "#94a3b8" : "#475569"),
    border: readVar("--border", isDark ? "#263244" : "#e2e8f0"),
    surface: readVar("--surface", isDark ? "#111827" : "#ffffff"),
    primary: readVar("--primary", isDark ? "#6366f1" : "#4f46e5"),
    accent: readVar("--accent", "#10b981"),
    gridLine: isDark ? "rgba(148, 163, 184, 0.16)" : "rgba(15, 23, 42, 0.08)",
    primaryAreaTop: isDark ? "rgba(99, 102, 241, 0.34)" : "rgba(79, 70, 229, 0.24)",
    primaryAreaBottom: isDark ? "rgba(99, 102, 241, 0.0)" : "rgba(79, 70, 229, 0.0)",
    tooltipBg: isDark ? "#1e293b" : "#0f172a",
    tooltipBorder: isDark ? "#334155" : "#1e293b",
    tooltipText: "#f8fafc",
    fontFamily: readVar(
      "--font-sans",
      '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
    ),
  };
}

function getBudgetStatusBadge(status) {
  const norm = String(status || "ok").toLowerCase();
  if (norm === "exceeded") {
    return { badgeClass: "badge-danger", barClass: "progress-exceeded", label: "Exceeded" };
  }
  if (norm === "warning") {
    return { badgeClass: "badge-warning", barClass: "progress-warning", label: "Near Limit" };
  }
  return { badgeClass: "badge-success", barClass: "", label: "On Track" };
}

function renderAlertsBannerHtml(alerts) {
  const activeAlerts = (Array.isArray(alerts) ? alerts : [])
    .filter((a) => {
      const level = String(a?.level || "").toLowerCase();
      return level === "exceeded" || level === "warning";
    })
    .sort((a, b) => {
      const aEx = String(a.level).toLowerCase() === "exceeded" ? 0 : 1;
      const bEx = String(b.level).toLowerCase() === "exceeded" ? 0 : 1;
      if (aEx !== bEx) return aEx - bEx;
      return Number(b.id || 0) - Number(a.id || 0);
    });

  if (activeAlerts.length === 0) {
    return "";
  }

  const signature = activeAlerts.map((a) => a.id).join(",");
  if (signature && signature === dismissedAlertSignature) {
    return "";
  }

  const exceededCount = activeAlerts.filter(
    (a) => String(a.level).toLowerCase() === "exceeded"
  ).length;
  const warningCount = activeAlerts.length - exceededCount;
  const isDanger = exceededCount > 0;
  const topAlert = activeAlerts[0];

  const summaryParts = [];
  if (exceededCount > 0) summaryParts.push(`${exceededCount} exceeded`);
  if (warningCount > 0) summaryParts.push(`${warningCount} approaching limit`);

  const headline =
    activeAlerts.length === 1
      ? topAlert.title || "Budget Alert"
      : `${activeAlerts.length} Active Budget Alerts (${summaryParts.join(", ")})`;
  const detailText =
    activeAlerts.length === 1
      ? topAlert.message || ""
      : `${topAlert.title}: ${topAlert.message}`;

  return `
    <div
      id="dash-alerts-banner"
      class="alert-banner ${isDanger ? "alert-banner-danger" : "alert-banner-warning"}"
      data-alert-signature="${escapeHtml(signature)}"
      role="region"
      aria-label="Active spending alerts"
      style="cursor: pointer;"
    >
      <div data-dash-goto-budgets style="display: flex; align-items: flex-start; gap: 12px; flex: 1; min-width: 220px;">
        <span aria-hidden="true" style="margin-top: 2px; flex-shrink: 0;">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
        </span>
        <div>
          <div style="font-weight: 700; font-size: 0.92rem; line-height: 1.3;">${escapeHtml(headline)}</div>
          <div style="font-size: 0.82rem; color: var(--text-muted); margin-top: 2px;">${escapeHtml(detailText)}</div>
        </div>
      </div>
      <div class="toolbar-group">
        <button type="button" class="btn btn-xs ${isDanger ? "btn-danger" : "btn-warning"}" data-dash-goto-budgets>
          Review Budgets &rarr;
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-xs"
          id="dash-dismiss-alerts"
          aria-label="Dismiss spending alerts banner"
          title="Dismiss banner"
        >&times;</button>
      </div>
    </div>
  `;
}

function getGreetingPrefix() {
  const hr = new Date().getHours();
  if (hr < 12) return "Good morning";
  if (hr < 17) return "Good afternoon";
  return "Good evening";
}

function renderConciergeHeroHtml({ user, summary, taxSummary, budgets, activeCurrency, budgetCurrency, caption }) {
  const rawName = String(user?.full_name || user?.email || "there").trim();
  const firstName = rawName.split(/[\s@]+/)[0] || "there";
  const overallBudget = Array.isArray(budgets)
    ? budgets.find((b) => b.category_id === null || b.category_id === undefined)
    : null;

  let subtitleHtml = `Your latest spending overview for ${escapeHtml(caption)}.`;
  if (overallBudget) {
    const remaining = Number(overallBudget.amount_limit ?? 0) - Number(overallBudget.spent_amount ?? 0);
    if (remaining >= 0) {
      subtitleHtml = `You have <strong class="tabular-nums" style="color: var(--primary-text);">${escapeHtml(
        formatCurrency(remaining, budgetCurrency)
      )}</strong> left to spend comfortably inside your monthly budget.`;
    } else {
      subtitleHtml = `Monthly spending is <strong class="tabular-nums" style="color: var(--danger-text);">${escapeHtml(
        formatCurrency(Math.abs(remaining), budgetCurrency)
      )}</strong> above your overall limit.`;
    }
  }

  const chips = [];
  const expCount = Number(summary?.expense_count ?? 0);
  const effRate = Number(taxSummary?.effective_tax_rate_pct ?? 0);
  if (expCount > 0 && effRate > 0) {
    chips.push(
      `<span class="insight-chip">GST &amp; taxes represent <strong class="tabular-nums">${effRate.toFixed(1)}%</strong> of bills</span>`
    );
  }
  if (summary?.top_category) {
    chips.push(
      `<span class="insight-chip is-good">Top category: <strong>${escapeHtml(summary.top_category)}</strong></span>`
    );
  }
  const overBudget = (budgets || []).find((b) => b.status === "exceeded" && b.category_id != null);
  if (overBudget) {
    const overAmt = Number(overBudget.spent_amount ?? 0) - Number(overBudget.amount_limit ?? 0);
    chips.push(
      `<span class="insight-chip is-danger">${escapeHtml(overBudget.category_name)} is ${escapeHtml(
        formatCurrency(Math.max(0, overAmt), budgetCurrency)
      )} over limit</span>`
    );
  }

  return `
    <div class="concierge-hero reveal-item">
      <div>
        <div class="concierge-eyebrow">
          <span class="status-dot" aria-hidden="true"></span>
          <span>${escapeHtml(caption)} &bull; ${escapeHtml(activeCurrency)}</span>
        </div>
        <h2 class="concierge-greeting">${escapeHtml(getGreetingPrefix())}, ${escapeHtml(firstName)}.</h2>
        <p class="concierge-sub">${subtitleHtml}</p>
      </div>
    </div>
    ${chips.length > 0 ? `<div class="insight-chips reveal-item reveal-delay-1">${chips.join("")}</div>` : ""}
  `;
}

function renderKpiCardsHtml({ summary, taxSummary, budgets, timeseries, activeCurrency, budgetCurrency }) {
  const expenseCount = Number(summary?.expense_count ?? 0);
  const totalSpend = Number(summary?.total_spend ?? 0);
  const avgSpend = Number(summary?.average_expense ?? 0);
  const highSpend = Number(summary?.highest_expense ?? 0);
  const totalTax = Number(taxSummary?.total_tax ?? summary?.total_tax ?? 0);
  const effectiveRate = Number(taxSummary?.effective_tax_rate_pct ?? 0);
  const gstCount = Number(taxSummary?.gst_invoice_count ?? 0);

  const spendSeries = Array.isArray(timeseries) ? timeseries.map((p) => Number(p.total_amount ?? 0)) : [];
  const countSeries = Array.isArray(timeseries) ? timeseries.map((p) => Number(p.expense_count ?? 0)) : [];
  const taxSeries = Array.isArray(timeseries) ? timeseries.map((p) => Number(p.total_tax ?? 0)) : [];

  const overallBudget = Array.isArray(budgets)
    ? budgets.find((b) => b.category_id === null || b.category_id === undefined)
    : null;

  let budgetCardInner = `
    <div class="kpi-top">
      <span class="kpi-label">Monthly Budget Health</span>
      <span class="badge badge-neutral">Unset</span>
    </div>
    <div class="kpi-value">Not Set</div>
    <div class="kpi-meta" style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
      <span>Add a monthly cap</span>
      <button type="button" class="btn btn-ghost btn-xs" data-dash-goto-budgets style="color:var(--primary-text);">Set &rarr;</button>
    </div>
  `;

  if (overallBudget) {
    const pct = Number(overallBudget.pct_used ?? 0);
    const badgeInfo = getBudgetStatusBadge(overallBudget.status);
    const gaugeColor =
      overallBudget.status === "exceeded"
        ? "var(--danger)"
        : overallBudget.status === "warning"
          ? "var(--warning)"
          : "var(--primary)";
    const remaining = Number(overallBudget.amount_limit ?? 0) - Number(overallBudget.spent_amount ?? 0);
    budgetCardInner = `
      <div class="kpi-gauge-row">
        <div style="display:flex; flex-direction:column; gap:5px; min-width:0;">
          <span class="kpi-label">Budget Health</span>
          <div class="kpi-value tabular-nums">${pct.toFixed(0)}%</div>
          <div class="kpi-meta" style="color:${remaining >= 0 ? "var(--primary-text)" : "var(--danger-text)"};">
            ${remaining >= 0 ? `${escapeHtml(formatCurrency(remaining, budgetCurrency))} left` : `${escapeHtml(formatCurrency(Math.abs(remaining), budgetCurrency))} over`}
          </div>
          <div class="kpi-meta">Cap ${escapeHtml(formatCurrency(overallBudget.amount_limit, budgetCurrency))}</div>
        </div>
        ${renderRadialGaugeSvg(pct, gaugeColor, badgeInfo.label, "", 78)}
      </div>
    `;
  } else if (Array.isArray(budgets) && budgets.length > 0) {
    const exceeded = budgets.filter((b) => b.status === "exceeded").length;
    const warning = budgets.filter((b) => b.status === "warning").length;
    const badgeClass =
      exceeded > 0 ? "badge-danger" : warning > 0 ? "badge-warning" : "badge-success";
    const statusText =
      exceeded > 0 ? `${exceeded} Exceeded` : warning > 0 ? `${warning} Near Limit` : "All On Track";

    budgetCardInner = `
      <div class="kpi-top">
        <span class="kpi-label">Monthly Budgets</span>
        <span class="badge ${badgeClass}">${statusText}</span>
      </div>
      <div class="kpi-value">${budgets.length} ${budgets.length === 1 ? "Cap" : "Caps"}</div>
      <div class="kpi-meta" style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
        <span>Category caps active</span>
        <button type="button" class="btn btn-ghost btn-xs" data-dash-goto-budgets style="color:var(--primary-text);">Manage &rarr;</button>
      </div>
    `;
  }

  return `
    <div class="kpi-grid">
      <article class="kpi-card lux-card reveal-item reveal-delay-1">
        <div class="kpi-top">
          <span class="kpi-label">Total Expenses</span>
          <span class="kpi-icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="2" y="5" width="20" height="14" rx="2" />
              <line x1="2" y1="10" x2="22" y2="10" />
            </svg>
          </span>
        </div>
        <div id="dash-kpi-spend" class="kpi-value tabular-nums">${escapeHtml(formatCurrency(totalSpend, activeCurrency))}</div>
        ${renderSparklineSvg(spendSeries, "var(--primary)")}
        <div class="kpi-meta">
          ${
            expenseCount > 0
              ? `Top: ${escapeHtml(summary.top_category || "Other")} &bull; Max ${escapeHtml(
                  formatCurrency(highSpend, activeCurrency)
                )}`
              : "No expenses in this period"
          }
        </div>
      </article>

      <article class="kpi-card lux-card reveal-item reveal-delay-2">
        <div class="kpi-top">
          <span class="kpi-label">Invoices Tracked</span>
          <span class="kpi-icon" aria-hidden="true" style="background: var(--indigo-soft); color: var(--indigo);">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="8" y1="13" x2="16" y2="13" />
              <line x1="8" y1="17" x2="13" y2="17" />
            </svg>
          </span>
        </div>
        <div id="dash-kpi-count" class="kpi-value tabular-nums">${expenseCount}</div>
        ${renderSparklineSvg(countSeries, "var(--indigo)", { bar: true })}
        <div class="kpi-meta">
          ${
            expenseCount > 0
              ? `Avg ${escapeHtml(formatCurrency(avgSpend, activeCurrency))}${
                  summary?.top_merchant ? ` &bull; ${escapeHtml(summary.top_merchant)}` : ""
                }`
              : "Scan or upload your first invoice"
          }
        </div>
      </article>

      <article class="kpi-card lux-card reveal-item reveal-delay-3">
        <div class="kpi-top">
          <span class="kpi-label">GST &amp; Taxes Paid</span>
          <span class="kpi-icon" aria-hidden="true" style="background: var(--warning-soft); color: var(--warning-text);">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="19" y1="5" x2="5" y2="19" />
              <circle cx="6.5" cy="6.5" r="2.5" />
              <circle cx="17.5" cy="17.5" r="2.5" />
            </svg>
          </span>
        </div>
        <div id="dash-kpi-tax" class="kpi-value tabular-nums">${escapeHtml(formatCurrency(totalTax, activeCurrency))}</div>
        ${renderSparklineSvg(taxSeries, "var(--warning)")}
        <div class="kpi-meta">
          ${effectiveRate.toFixed(1)}% effective rate &bull; ${gstCount} GST ${
            gstCount === 1 ? "invoice" : "invoices"
          }
        </div>
      </article>

      <article class="kpi-card lux-card reveal-item reveal-delay-4" data-dash-goto-budgets style="cursor: pointer;" title="View monthly budgets">
        ${budgetCardInner}
      </article>
    </div>
  `;
}

function renderCategoryLegendHtml(categories, activeCurrency) {
  if (!Array.isArray(categories) || categories.length === 0) {
    return "";
  }
  const topItems = categories.slice(0, 6);
  const rows = topItems
    .map((cat, idx) => {
      const color = sanitizeColor(cat.category_color, idx);
      const share = Number(cat.share_pct ?? 0).toFixed(1);
      return `
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 0.82rem; padding: 4px 0;">
          <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
            <span class="category-dot" style="background: ${color};"></span>
            <span style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 550;">${escapeHtml(
              cat.category_name
            )}</span>
          </div>
          <div class="tabular-nums" style="display: flex; align-items: center; gap: 10px; flex-shrink: 0;">
            <span class="muted">${share}%</span>
            <span style="font-weight: 650;">${escapeHtml(
              formatCurrency(cat.total_amount, activeCurrency)
            )}</span>
          </div>
        </div>
      `;
    })
    .join("");

  const extraCount = categories.length - topItems.length;
  const extraHtml =
    extraCount > 0
      ? `<div class="muted" style="font-size: 0.76rem; text-align: right; margin-top: 2px;">+${extraCount} more categor${
          extraCount === 1 ? "y" : "ies"
        }</div>`
      : "";

  return `<div style="margin-top: 12px; border-top: 1px solid var(--border); padding-top: 10px;">${rows}${extraHtml}</div>`;
}

function renderBudgetsListHtml(budgets, monthKey, budgetCurrency) {
  const list = Array.isArray(budgets) ? budgets : [];
  if (list.length === 0) {
    return `
      <div class="empty-state">
        <p class="muted" style="margin: 0;">No monthly budget limits set for ${escapeHtml(
          formatMonthLabel(monthKey)
        )}.</p>
        <button type="button" class="btn btn-secondary btn-sm" data-dash-goto-budgets>Configure Budgets</button>
      </div>
    `;
  }

  const ordered = [...list].sort((a, b) => {
    const aOverall = a.category_id === null || a.category_id === undefined ? 0 : 1;
    const bOverall = b.category_id === null || b.category_id === undefined ? 0 : 1;
    if (aOverall !== bOverall) return aOverall - bOverall;
    return Number(b.pct_used || 0) - Number(a.pct_used || 0);
  });

  const topBudgets = ordered.slice(0, 5);
  const itemsHtml = topBudgets
    .map((b, idx) => {
      const pct = Number(b.pct_used ?? 0);
      const clamped = Math.min(Math.max(pct, 0), 100);
      const statusInfo = getBudgetStatusBadge(b.status);
      const borderStyle =
        idx < topBudgets.length - 1 ? "border-bottom: 1px solid var(--border);" : "";
      return `
        <div style="display: flex; flex-direction: column; gap: 6px; padding: 10px 0; ${borderStyle}">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
            <span style="font-weight: 600; font-size: 0.9rem;">${escapeHtml(b.category_name)}</span>
            <span class="badge ${statusInfo.badgeClass}">${statusInfo.label} (${pct.toFixed(1)}%)</span>
          </div>
          <div class="progress-track">
            <div class="progress-bar ${statusInfo.barClass}" style="width: ${clamped}%;"></div>
          </div>
          <div class="tabular-nums muted" style="display: flex; justify-content: space-between; font-size: 0.78rem;">
            <span>Spent: ${escapeHtml(formatCurrency(b.spent_amount, budgetCurrency))}</span>
            <span>Limit: ${escapeHtml(formatCurrency(b.amount_limit, budgetCurrency))}</span>
          </div>
        </div>
      `;
    })
    .join("");

  const remaining = ordered.length - topBudgets.length;
  const footerNote =
    remaining > 0
      ? `<div style="padding-top: 10px; text-align: right;"><button type="button" class="btn btn-ghost btn-xs" data-dash-goto-budgets>+${remaining} more budgets &rarr;</button></div>`
      : "";

  return `<div style="display: flex; flex-direction: column;">${itemsHtml}</div>${footerNote}`;
}

function renderRecentInvoicesHtml(expensesPage) {
  const items = Array.isArray(expensesPage?.items) ? expensesPage.items : [];
  if (items.length === 0) {
    return emptyStateSvgHtml(
      "invoices",
      "No invoices yet",
      "Drop a PDF or receipt image anywhere on this window to extract it automatically.",
      "+ Scan / Upload Invoice",
      "data-dash-goto-scan"
    );
  }

  const rowsHtml = items
    .map((exp, idx) => {
      const catColor = sanitizeColor(exp.category_color, idx);
      const catName = exp.category_name || "Uncategorized";
      const invMeta = exp.invoice_number ? `Inv #${exp.invoice_number}` : exp.payment_method || "";
      return `
        <tr data-dash-goto-expenses tabindex="0" role="button" title="View in Expenses Ledger" style="cursor: pointer;">
          <td>
            <div style="font-weight: 600;">${escapeHtml(exp.merchant_name || "Unknown Merchant")}</div>
            ${
              invMeta
                ? `<div class="muted mono" style="font-size: 0.74rem;">${escapeHtml(invMeta)}</div>`
                : ""
            }
          </td>
          <td>
            <span class="category-chip">
              <span class="category-dot" style="background: ${catColor};"></span>
              <span>${escapeHtml(catName)}</span>
            </span>
          </td>
          <td style="white-space: nowrap;">${escapeHtml(formatDate(exp.invoice_date))}</td>
          <td class="num-col muted">${escapeHtml(formatCurrency(exp.total_tax ?? 0, exp.currency))}</td>
          <td class="num-col" style="font-weight: 700;">${escapeHtml(
            formatCurrency(exp.total_amount ?? 0, exp.currency)
          )}</td>
        </tr>
      `;
    })
    .join("");

  return `
    <div class="table-wrapper">
      <table class="data-table">
        <thead>
          <tr>
            <th>Merchant</th>
            <th>Category</th>
            <th>Date</th>
            <th class="num-col">Tax</th>
            <th class="num-col">Total</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
}

function mountTrendChart(points, activeCurrency) {
  destroyTrendChart();
  const wrap = document.getElementById("dash-trend-chart-wrap");
  if (!wrap) return;

  const list = Array.isArray(points) ? points : [];
  if (list.length === 0) {
    wrap.innerHTML = `
      <div class="empty-state" style="height: 100%; justify-content: center;">
        <p class="muted" style="margin: 0;">No spending data for this period.</p>
      </div>
    `;
    return;
  }

  if (typeof window.Chart !== "function") {
    wrap.innerHTML = `
      <div class="empty-state" style="height: 100%; justify-content: center;">
        <p class="muted" style="margin: 0;">Chart library unavailable offline.</p>
      </div>
    `;
    return;
  }

  if (!document.getElementById("dash-trend-chart")) {
    wrap.innerHTML = `<canvas id="dash-trend-chart" aria-label="Spending trend chart"></canvas>`;
  }

  const canvas = document.getElementById("dash-trend-chart");
  const ctx = canvas?.getContext?.("2d");
  if (!ctx) return;

  const theme = getChartThemeTokens();
  let areaFill = theme.primaryAreaTop;
  if (typeof ctx.createLinearGradient === "function") {
    const gradient = ctx.createLinearGradient(0, 0, 0, 270);
    gradient.addColorStop(0, theme.primaryAreaTop);
    gradient.addColorStop(1, theme.primaryAreaBottom);
    areaFill = gradient;
  }

  const labels = list.map((p) => p.label || p.period);
  const spendData = list.map((p) => Number(p.total_amount ?? 0));
  const taxData = list.map((p) => Number(p.total_tax ?? 0));

  trendChartInstance = new window.Chart(ctx, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "Total Spend",
          data: spendData,
          borderColor: theme.primary,
          backgroundColor: areaFill,
          fill: true,
          tension: 0.32,
          borderWidth: 2.5,
          pointRadius: list.length <= 2 ? 5 : 3.5,
          pointHoverRadius: 6,
          pointBackgroundColor: theme.surface,
          pointBorderColor: theme.primary,
          pointBorderWidth: 2,
        },
        {
          label: "GST & Tax",
          data: taxData,
          borderColor: theme.accent,
          backgroundColor: "transparent",
          borderDash: [5, 4],
          fill: false,
          tension: 0.32,
          borderWidth: 2,
          pointRadius: list.length <= 2 ? 4 : 2.5,
          pointHoverRadius: 5,
          pointBackgroundColor: theme.surface,
          pointBorderColor: theme.accent,
          pointBorderWidth: 1.5,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: {
        mode: "index",
        intersect: false,
      },
      plugins: {
        legend: {
          position: "top",
          align: "end",
          labels: {
            color: theme.textMuted,
            usePointStyle: true,
            boxWidth: 8,
            boxHeight: 8,
            font: { family: theme.fontFamily, size: 12, weight: "600" },
          },
        },
        tooltip: {
          backgroundColor: theme.tooltipBg,
          borderColor: theme.tooltipBorder,
          borderWidth: 1,
          titleColor: theme.tooltipText,
          bodyColor: theme.tooltipText,
          padding: 10,
          cornerRadius: 8,
          callbacks: {
            afterTitle(items) {
              const idx = items?.[0]?.dataIndex;
              if (idx === undefined || !list[idx]) return "";
              const cnt = Number(list[idx].expense_count ?? 0);
              return `${cnt} ${cnt === 1 ? "invoice" : "invoices"}`;
            },
            label(context) {
              return ` ${context.dataset.label}: ${formatCurrency(
                context.parsed.y,
                activeCurrency
              )}`;
            },
          },
        },
      },
      scales: {
        x: {
          grid: { display: false },
          border: { color: theme.border },
          ticks: {
            color: theme.textMuted,
            maxRotation: 0,
            autoSkip: true,
            maxTicksLimit: 8,
            font: { family: theme.fontFamily, size: 11 },
          },
        },
        y: {
          beginAtZero: true,
          grid: { color: theme.gridLine },
          border: { display: false },
          ticks: {
            color: theme.textMuted,
            font: { family: theme.fontFamily, size: 11 },
            callback(value) {
              return formatAxisCurrency(value, activeCurrency);
            },
          },
        },
      },
    },
  });
}

function mountCategoryChart(categories, activeCurrency) {
  destroyCategoryChart();
  const wrap = document.getElementById("dash-category-chart-wrap");
  if (!wrap) return;

  const list = Array.isArray(categories) ? categories : [];
  if (list.length === 0) {
    wrap.innerHTML = `
      <div class="empty-state" style="height: 100%; justify-content: center;">
        <p class="muted" style="margin: 0;">No categorized expenses in this period.</p>
      </div>
    `;
    return;
  }

  if (typeof window.Chart !== "function") {
    wrap.innerHTML = `
      <div class="empty-state" style="height: 100%; justify-content: center;">
        <p class="muted" style="margin: 0;">Chart library unavailable offline.</p>
      </div>
    `;
    return;
  }

  if (!document.getElementById("dash-category-chart")) {
    wrap.innerHTML = `<canvas id="dash-category-chart" aria-label="Category breakdown doughnut chart"></canvas>`;
  }

  const canvas = document.getElementById("dash-category-chart");
  const ctx = canvas?.getContext?.("2d");
  if (!ctx) return;

  const theme = getChartThemeTokens();
  const labels = list.map((c) => c.category_name);
  const values = list.map((c) => Number(c.total_amount ?? 0));
  const colors = list.map((c, idx) => sanitizeColor(c.category_color, idx));

  categoryChartInstance = new window.Chart(ctx, {
    type: "doughnut",
    data: {
      labels,
      datasets: [
        {
          data: values,
          backgroundColor: colors,
          borderColor: theme.surface,
          borderWidth: 2.5,
          hoverOffset: 6,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: "66%",
      plugins: {
        legend: {
          display: false,
        },
        tooltip: {
          backgroundColor: theme.tooltipBg,
          borderColor: theme.tooltipBorder,
          borderWidth: 1,
          titleColor: theme.tooltipText,
          bodyColor: theme.tooltipText,
          padding: 10,
          cornerRadius: 8,
          callbacks: {
            label(context) {
              const item = list[context.dataIndex];
              const pct = Number(item?.share_pct ?? 0).toFixed(1);
              return ` ${formatCurrency(context.parsed, activeCurrency)} (${pct}%)`;
            },
          },
        },
      },
    },
  });
}

async function handleGranularityChange(container, nextGranularity, activeCurrency) {
  if (!["daily", "weekly", "monthly"].includes(nextGranularity)) return;
  activeGranularity = nextGranularity;
  granularityPinnedByUser = true;

  container.querySelectorAll("[data-dash-granularity]").forEach((btn) => {
    const isMatch = btn.getAttribute("data-dash-granularity") === nextGranularity;
    btn.classList.toggle("active", isMatch);
    btn.setAttribute("aria-pressed", String(isMatch));
  });

  const trendSeq = ++activeTrendSeq;
  const { start_date, end_date } = getPeriodRange(activePeriod);
  try {
    const points = await apiGet("/api/analytics/timeseries", {
      granularity: activeGranularity,
      start_date,
      end_date,
      currency: activeCurrency,
    });
    if (trendSeq !== activeTrendSeq || !container.isConnected) return;
    mountTrendChart(points, activeCurrency);
  } catch (err) {
    if (trendSeq !== activeTrendSeq) return;
    showToast(err.message || "Failed to update spending trend.", "error");
  }
}

function bindDashboardEvents(container, activeCurrency) {
  container.querySelectorAll("[data-dash-period]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextPeriod = btn.getAttribute("data-dash-period");
      if (!nextPeriod || nextPeriod === activePeriod) return;
      activePeriod = nextPeriod;
      if (!granularityPinnedByUser) {
        activeGranularity = nextPeriod === "all" ? "monthly" : "daily";
      }
      renderDashboard(container);
    });
  });

  container.querySelector("#dash-currency-select")?.addEventListener("change", (event) => {
    const nextCurrency = String(event.target.value || "").trim().toUpperCase();
    if (!nextCurrency || nextCurrency === activeCurrency) return;
    setState({ activeCurrency: nextCurrency });
    renderDashboard(container);
  });

  container.querySelectorAll("[data-dash-goto-scan], #dash-btn-scan-upload").forEach((el) => {
    el.addEventListener("click", () => navigateTo("scan"));
  });

  container.querySelector("#dash-dismiss-alerts")?.addEventListener("click", (event) => {
    event.stopPropagation();
    const banner = container.querySelector("#dash-alerts-banner");
    const sig = banner?.getAttribute("data-alert-signature") || "";
    if (sig) {
      dismissedAlertSignature = sig;
    }
    banner?.remove();
  });

  container.querySelectorAll("[data-dash-goto-budgets]").forEach((el) => {
    el.addEventListener("click", () => navigateTo("budgets"));
  });

  container.querySelectorAll("[data-dash-goto-analytics]").forEach((el) => {
    el.addEventListener("click", () => navigateTo("analytics"));
  });

  container.querySelectorAll("[data-dash-goto-expenses]").forEach((el) => {
    el.addEventListener("click", () => navigateTo("expenses"));
    if (el.tagName === "TR") {
      el.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          navigateTo("expenses");
        }
      });
    }
  });

  container.querySelectorAll("[data-dash-granularity]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextGranularity = btn.getAttribute("data-dash-granularity");
      if (nextGranularity && nextGranularity !== activeGranularity) {
        handleGranularityChange(container, nextGranularity, activeCurrency);
      }
    });
  });
}

/**
 * Fetch dashboard metrics, alerts, charts, budgets, and recent invoices and render #view-dashboard.
 * @param {HTMLElement | null} [containerEl]
 */
export async function renderDashboard(containerEl = null) {
  const container = containerEl || document.getElementById("view-dashboard");
  if (!container) return;

  resetUserSessionStateIfChanged();
  if (!state.user) {
    destroyCharts();
    container.innerHTML = "";
    return;
  }

  const renderSeq = ++activeRenderSeq;
  activeTrendSeq += 1;

  if (!container.querySelector("#dash-toolbar")) {
    container.innerHTML = skeletonDashboardHtml();
  }

  const monthKey = currentMonthKey();
  const { start_date, end_date, caption } = getPeriodRange(activePeriod);
  let activeCurrency =
    String(state.activeCurrency || state.user?.default_currency || "INR")
      .trim()
      .toUpperCase() || "INR";
  const budgetCurrency =
    String(state.user?.default_currency || activeCurrency).trim().toUpperCase() || "INR";

  const analyticsParams = { start_date, end_date, currency: activeCurrency };

  const [
    currenciesRes,
    summaryRes,
    taxRes,
    timeseriesRes,
    categoriesRes,
    budgetsRes,
    alertsRes,
    expensesRes,
  ] = await Promise.allSettled([
    apiGet("/api/analytics/currencies"),
    apiGet("/api/analytics/summary", analyticsParams),
    apiGet("/api/analytics/tax", analyticsParams),
    apiGet("/api/analytics/timeseries", {
      ...analyticsParams,
      granularity: activeGranularity,
    }),
    apiGet("/api/analytics/categories", analyticsParams),
    apiGet("/api/budgets", { month_key: monthKey }),
    apiGet("/api/alerts", { unread_only: true }),
    apiGet("/api/expenses", { page: 1, page_size: 5 }),
  ]);

  if (renderSeq !== activeRenderSeq || !container.isConnected || !state.user) {
    return;
  }

  const rawCurrencies =
    currenciesRes.status === "fulfilled" && Array.isArray(currenciesRes.value)
      ? currenciesRes.value.map((c) => String(c).trim().toUpperCase()).filter(Boolean)
      : [];
  const currencies = rawCurrencies.length > 0 ? rawCurrencies : [activeCurrency];

  if (!currencies.includes(activeCurrency)) {
    activeCurrency = currencies[0];
    setState({ activeCurrency });
    return renderDashboard(container);
  }

  const failedCalls = [
    summaryRes,
    taxRes,
    timeseriesRes,
    categoriesRes,
    budgetsRes,
    alertsRes,
    expensesRes,
  ].filter((r) => r.status === "rejected");
  if (failedCalls.length > 0) {
    const firstErr = failedCalls[0].reason;
    if (firstErr?.status !== 401) {
      showToast(firstErr?.message || "Some dashboard metrics could not be loaded.", "error");
    }
  }

  const summary =
    summaryRes.status === "fulfilled" && summaryRes.value
      ? summaryRes.value
      : {
          total_spend: 0,
          total_tax: 0,
          expense_count: 0,
          average_expense: 0,
          highest_expense: 0,
          top_category: null,
          top_merchant: null,
        };
  const taxSummary =
    taxRes.status === "fulfilled" && taxRes.value
      ? taxRes.value
      : {
          total_tax: summary.total_tax ?? 0,
          effective_tax_rate_pct: 0,
          gst_invoice_count: 0,
        };
  const timeseries =
    timeseriesRes.status === "fulfilled" && Array.isArray(timeseriesRes.value)
      ? timeseriesRes.value
      : [];
  const categories =
    categoriesRes.status === "fulfilled" && Array.isArray(categoriesRes.value)
      ? categoriesRes.value
      : [];
  const budgets =
    budgetsRes.status === "fulfilled" && Array.isArray(budgetsRes.value) ? budgetsRes.value : [];
  const alerts =
    alertsRes.status === "fulfilled" && Array.isArray(alertsRes.value) ? alertsRes.value : [];
  const expensesPage =
    expensesRes.status === "fulfilled" && expensesRes.value
      ? expensesRes.value
      : { items: [], total: 0 };

  const currencyOptionsHtml = currencies
    .map(
      (code) =>
        `<option value="${escapeHtml(code)}" ${
          code === activeCurrency ? "selected" : ""
        }>${escapeHtml(code)}</option>`
    )
    .join("");

  const recentItems = Array.isArray(expensesPage.items) ? expensesPage.items : [];
  const recentTotal = Number(expensesPage.total ?? recentItems.length);

  destroyCharts();

  container.innerHTML = `
    ${renderConciergeHeroHtml({
      user: state.user,
      summary,
      taxSummary,
      budgets,
      activeCurrency,
      budgetCurrency,
      caption,
    })}

    <div id="dash-toolbar" class="view-toolbar">
      <div class="toolbar-group">
        <div id="dash-period-pills" class="segmented-control" role="group" aria-label="Reporting period">
          <button type="button" class="pill-btn ${
            activePeriod === "month" ? "active" : ""
          }" data-dash-period="month" aria-pressed="${activePeriod === "month"}">Current Month</button>
          <button type="button" class="pill-btn ${
            activePeriod === "30d" ? "active" : ""
          }" data-dash-period="30d" aria-pressed="${activePeriod === "30d"}">Last 30 Days</button>
          <button type="button" class="pill-btn ${
            activePeriod === "all" ? "active" : ""
          }" data-dash-period="all" aria-pressed="${activePeriod === "all"}">All Time</button>
        </div>
      </div>

      <div class="toolbar-group">
        <label class="segmented-control" for="dash-currency-select" title="Filter analytics by currency" style="padding: 3px 8px 3px 10px; gap: 6px;">
          <span class="muted" style="font-size: 0.76rem; font-weight: 600;">Currency</span>
          <select
            id="dash-currency-select"
            aria-label="Active currency"
            style="border: 0; background: var(--surface-solid); color: var(--text); font-size: 0.8rem; font-weight: 700; padding: 4px 8px; border-radius: 8px; cursor: pointer;"
          >
            ${currencyOptionsHtml}
          </select>
        </label>

        <button type="button" id="dash-btn-scan-upload" class="btn btn-primary btn-sm pressable">
          + Scan / Upload Invoice
        </button>
      </div>
    </div>

    ${renderAlertsBannerHtml(alerts)}

    ${renderKpiCardsHtml({
      summary,
      taxSummary,
      budgets,
      timeseries,
      activeCurrency,
      budgetCurrency,
    })}

    <div class="dashboard-charts-grid">
      <section class="card lux-card" aria-label="Spending trend">
        <div class="card-header">
          <div>
            <h2 class="card-title">Spending Trend</h2>
            <p class="card-subtitle">Spend and tax progression (${escapeHtml(activeCurrency)})</p>
          </div>
          <div id="dash-granularity-pills" class="segmented-control" role="group" aria-label="Chart granularity">
            <button type="button" class="pill-btn ${
              activeGranularity === "daily" ? "active" : ""
            }" data-dash-granularity="daily" aria-pressed="${
              activeGranularity === "daily"
            }">Daily</button>
            <button type="button" class="pill-btn ${
              activeGranularity === "weekly" ? "active" : ""
            }" data-dash-granularity="weekly" aria-pressed="${
              activeGranularity === "weekly"
            }">Weekly</button>
            <button type="button" class="pill-btn ${
              activeGranularity === "monthly" ? "active" : ""
            }" data-dash-granularity="monthly" aria-pressed="${
              activeGranularity === "monthly"
            }">Monthly</button>
          </div>
        </div>
        <div class="card-body">
          <div id="dash-trend-chart-wrap" class="chart-wrap">
            <canvas id="dash-trend-chart" aria-label="Spending trend chart"></canvas>
          </div>
        </div>
      </section>

      <section class="card" aria-label="Category breakdown">
        <div class="card-header">
          <div>
            <h2 class="card-title">Category Breakdown</h2>
            <p class="card-subtitle">${categories.length} ${
              categories.length === 1 ? "category" : "categories"
            } (${escapeHtml(activeCurrency)})</p>
          </div>
          <button type="button" class="btn btn-ghost btn-xs" data-dash-goto-analytics>
            Analytics &rarr;
          </button>
        </div>
        <div class="card-body">
          <div id="dash-category-chart-wrap" class="chart-wrap" style="height: 210px;">
            <canvas id="dash-category-chart" aria-label="Category breakdown doughnut chart"></canvas>
          </div>
          ${renderCategoryLegendHtml(categories, activeCurrency)}
        </div>
      </section>
    </div>

    <div class="dashboard-bottom-grid">
      <section class="card" aria-label="Monthly budget progress">
        <div class="card-header">
          <div>
            <h2 class="card-title">Budget Progress</h2>
            <p class="card-subtitle">${escapeHtml(formatMonthLabel(monthKey))} (${escapeHtml(
              budgetCurrency
            )})</p>
          </div>
          <button type="button" class="btn btn-ghost btn-xs" data-dash-goto-budgets>
            Manage &rarr;
          </button>
        </div>
        <div class="card-body">
          ${renderBudgetsListHtml(budgets, monthKey, budgetCurrency)}
        </div>
      </section>

      <section class="card" aria-label="Recent invoices">
        <div class="card-header">
          <div>
            <h2 class="card-title">Recent Invoices</h2>
            <p class="card-subtitle">${
              recentTotal > 0
                ? `Latest ${recentItems.length} of ${recentTotal} tracked invoices`
                : "Latest verified expenses"
            }</p>
          </div>
          <button type="button" class="btn btn-ghost btn-xs" data-dash-goto-expenses>
            View All &rarr;
          </button>
        </div>
        <div class="card-body" style="${recentItems.length > 0 ? "padding: 0;" : ""}">
          ${renderRecentInvoicesHtml(expensesPage)}
        </div>
      </section>
    </div>
  `;

  bindDashboardEvents(container, activeCurrency);
  initSlidingPillTabs(container.querySelector("#dash-period-pills"), ".pill-btn");
  initSlidingPillTabs(container.querySelector("#dash-granularity-pills"), ".pill-btn");
  attachSpotlightCards(container);
  animateCountUp(
    container.querySelector("#dash-kpi-spend"),
    Number(summary?.total_spend ?? 0),
    (val) => formatCurrency(val, activeCurrency)
  );
  animateCountUp(
    container.querySelector("#dash-kpi-count"),
    Number(summary?.expense_count ?? 0),
    (val) => String(Math.round(val))
  );
  animateCountUp(
    container.querySelector("#dash-kpi-tax"),
    Number(taxSummary?.total_tax ?? summary?.total_tax ?? 0),
    (val) => formatCurrency(val, activeCurrency)
  );
  mountTrendChart(timeseries, activeCurrency);
  mountCategoryChart(categories, activeCurrency);
}
