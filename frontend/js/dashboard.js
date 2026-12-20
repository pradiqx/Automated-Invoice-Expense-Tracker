/**
 * Overview view matching the uploaded reference 3-row Desktop & Mobile skeleton.
 * Pure Monochrome flat palette, zero gradients, strictly existing InvoiceIQ data.
 */

import { apiGet } from "./api.js";
import { navigateTo } from "./app.js";
import { currentMonthKey, escapeHtml, formatCurrency, formatDate, setState, state, subscribe } from "./state.js";

let period = "month";
let granularity = "daily";
let trendChart = null;
let categoryChart = null;
let unsubTheme = null;
let lastData = null;

function $(id) {
  return document.getElementById(id);
}

function isoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function getDateRange(key) {
  const now = new Date();
  if (key === "month") {
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    return { start_date: isoDate(start), end_date: isoDate(end) };
  }
  if (key === "30d") {
    const start = new Date(now);
    start.setDate(start.getDate() - 29);
    return { start_date: isoDate(start), end_date: isoDate(now) };
  }
  return { start_date: "", end_date: "" };
}

function shortDate(iso) {
  const text = formatDate(iso);
  return text.replace(/\s+\d{4}$/, "");
}

function destroyCharts() {
  if (trendChart) {
    trendChart.destroy();
    trendChart = null;
  }
  if (categoryChart) {
    categoryChart.destroy();
    categoryChart = null;
  }
}

function getFlatPalette(isDark) {
  return isDark
    ? ["#e4e4e7", "#a1a1aa", "#71717a", "#52525b", "#0d9488", "#d97706", "#dc2626", "#65a30d"]
    : ["#18181b", "#52525b", "#71717a", "#a1a1aa", "#0f766e", "#b45309", "#b91c1c", "#4d7c0f"];
}

function renderCharts(data) {
  destroyCharts();
  if (typeof window.Chart === "undefined" || !data) return;

  const isDark = document.documentElement.dataset.theme === "dark";
  const styles = getComputedStyle(document.documentElement);
  const lineColor = styles.getPropertyValue("--chart-bar").trim() || (isDark ? "#e4e4e7" : "#18181b");
  const areaColor = styles.getPropertyValue("--chart-area").trim() || (isDark ? "rgba(244,244,245,0.08)" : "rgba(24,24,27,0.06)");
  const gridColor = styles.getPropertyValue("--chart-grid").trim() || (isDark ? "#242427" : "#ecece8");
  const tickColor = styles.getPropertyValue("--chart-tick").trim() || (isDark ? "#a1a1aa" : "#666661");
  const currency = data.currency || "INR";

  // Spending Overview — Flat Line Chart (zero gradient)
  const trendCanvas = $("dash-trend-chart");
  const points = Array.isArray(data.timeseries) ? data.timeseries : [];
  if (trendCanvas && points.length > 0) {
    trendChart = new window.Chart(trendCanvas.getContext("2d"), {
      type: "line",
      data: {
        labels: points.map((p) => p.label || p.period),
        datasets: [
          {
            label: "Spent",
            data: points.map((p) => Number(p.total_amount || 0)),
            borderColor: lineColor,
            backgroundColor: areaColor,
            borderWidth: 2,
            fill: true,
            tension: 0.32,
            pointRadius: 3,
            pointHoverRadius: 5,
            pointBackgroundColor: lineColor,
            pointBorderWidth: 0,
          },
        ],
      },
      options: {
        animation: false,
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (ctx) => formatCurrency(ctx.raw, currency),
            },
          },
        },
        scales: {
          x: {
            grid: { display: false },
            border: { color: gridColor },
            ticks: { color: tickColor, font: { family: "Inter, sans-serif", size: 11 }, maxRotation: 0, autoSkip: true },
          },
          y: {
            beginAtZero: true,
            grid: { color: gridColor },
            border: { display: false },
            ticks: { color: tickColor, font: { family: "Inter, sans-serif", size: 11 }, maxTicksLimit: 5 },
          },
        },
      },
    });
  }

  // Category Breakdown — Ring Chart
  const catCanvas = $("dash-category-chart");
  const cats = Array.isArray(data.categories) ? data.categories.filter((c) => Number(c.total_amount) > 0) : [];
  const palette = getFlatPalette(isDark);
  if (catCanvas && cats.length > 0) {
    categoryChart = new window.Chart(catCanvas.getContext("2d"), {
      type: "doughnut",
      data: {
        labels: cats.map((c) => c.category_name),
        datasets: [
          {
            data: cats.map((c) => Number(c.total_amount || 0)),
            backgroundColor: cats.map((_, i) => palette[i % palette.length]),
            borderColor: isDark ? "#171718" : "#ffffff",
            borderWidth: 2,
          },
        ],
      },
      options: {
        animation: false,
        responsive: true,
        maintainAspectRatio: false,
        cutout: "70%",
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (ctx) => `${ctx.label}: ${formatCurrency(ctx.raw, currency)}`,
            },
          },
        },
      },
    });
  }
}

function paintView(data) {
  const container = $("view-dashboard");
  if (!container) return;

  const isDark = document.documentElement.dataset.theme === "dark";
  const palette = getFlatPalette(isDark);
  const currency = data.currency || "INR";
  const currencies = Array.isArray(data.currencies) ? data.currencies : [currency];
  const summary = data.summary || {};
  const points = Array.isArray(data.timeseries) ? data.timeseries : [];
  const cats = Array.isArray(data.categories) ? data.categories.filter((c) => Number(c.total_amount) > 0) : [];
  const recent = Array.isArray(data.recent) ? data.recent : [];
  const budgets = Array.isArray(data.budgets) ? data.budgets : [];
  const overallBudget = budgets.find((b) => b.category_id === null || b.category_id === undefined) || null;
  const totalCatSpend = cats.reduce((acc, c) => acc + Number(c.total_amount || 0), 0);

  const unreadAlerts = (Array.isArray(state.alerts) ? state.alerts : []).filter(
    (a) => a.level === "exceeded" || a.level === "warning"
  );
  const topAlert = unreadAlerts[0] || null;

  const budgetKpiVal = overallBudget ? `${Number(overallBudget.pct_used || 0).toFixed(0)}%` : "—";
  const budgetKpiSub = overallBudget
    ? overallBudget.status === "exceeded"
      ? "Over limit"
      : overallBudget.status === "warning"
        ? "Near limit"
        : "On track"
    : "No cap set";

  container.innerHTML = `
    <div class="row-between">
      <div class="tabs" role="tablist" aria-label="Time range">
        <button type="button" class="tab-btn ${period === "month" ? "active" : ""}" data-period="month">This Month</button>
        <button type="button" class="tab-btn ${period === "30d" ? "active" : ""}" data-period="30d">Last 30 Days</button>
        <button type="button" class="tab-btn ${period === "all" ? "active" : ""}" data-period="all">All Time</button>
      </div>
      ${
        currencies.length > 1
          ? `<select id="dash-currency" class="select chart-select" aria-label="Currency">
              ${currencies.map((c) => `<option value="${escapeHtml(c)}" ${c === currency ? "selected" : ""}>${escapeHtml(c)}</option>`).join("")}
            </select>`
          : ""
      }
    </div>

    ${
      topAlert
        ? `<div class="banner ${topAlert.level === "exceeded" ? "banner-danger" : "banner-warn"}">
            <span>${escapeHtml(topAlert.title)}${unreadAlerts.length > 1 ? ` (+${unreadAlerts.length - 1} more)` : ""}</span>
            <button type="button" class="btn btn-secondary btn-xs" id="dash-alert-budgets">View budgets</button>
          </div>`
        : ""
    }

    <!-- Row 1: 4-Card KPI Strip -->
    <div class="overview-kpi-grid">
      <div class="kpi-card">
        <div class="kpi-card-row">
          <div style="min-width:0;">
            <div class="kpi-label">Total Spent</div>
            <div class="kpi-value tabular">${escapeHtml(formatCurrency(summary.total_spend || 0, currency))}</div>
            <div class="kpi-sub">${period === "month" ? "This month" : period === "30d" ? "Last 30 days" : "All time"}</div>
          </div>
          <span class="kpi-badge-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2" /><line x1="2" y1="10" x2="22" y2="10" /></svg>
          </span>
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-card-row">
          <div style="min-width:0;">
            <div class="kpi-label">Invoices</div>
            <div class="kpi-value tabular">${escapeHtml(String(summary.expense_count || 0))}</div>
            <div class="kpi-sub">Recorded</div>
          </div>
          <span class="kpi-badge-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /></svg>
          </span>
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-card-row">
          <div style="min-width:0;">
            <div class="kpi-label">Tax / GST</div>
            <div class="kpi-value tabular">${escapeHtml(formatCurrency(summary.total_tax || 0, currency))}</div>
            <div class="kpi-sub">Included</div>
          </div>
          <span class="kpi-badge-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="5" x2="5" y2="19" /><circle cx="6.5" cy="6.5" r="2.5" /><circle cx="17.5" cy="17.5" r="2.5" /></svg>
          </span>
        </div>
      </div>

      <div class="kpi-card kpi-card-clickable" id="dash-budget-kpi" role="button" tabindex="0">
        <div class="kpi-card-row">
          <div style="min-width:0;">
            <div class="kpi-label">Budget Used</div>
            <div class="kpi-value tabular">${escapeHtml(budgetKpiVal)}</div>
            <div class="kpi-sub">${escapeHtml(budgetKpiSub)}</div>
          </div>
          <span class="kpi-badge-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 3" /></svg>
          </span>
        </div>
      </div>
    </div>

    <!-- Row 2: Recent Expenses | Category Breakdown -->
    <div class="overview-row-mid">
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Recent Expenses</h2>
          <button type="button" class="link-action" id="dash-view-expenses">View All</button>
        </div>
        ${
          recent.length === 0
            ? `<div class="empty-box">
                <span>No expenses recorded yet.</span>
                <button type="button" class="btn btn-primary btn-sm" id="dash-empty-scan">Upload Invoice</button>
              </div>`
            : `<div class="timeline-list">
                ${recent
                  .map(
                    (exp) => `
                    <div class="timeline-row">
                      <span class="timeline-date">${escapeHtml(shortDate(exp.invoice_date))}</span>
                      <div class="timeline-info">
                        <span class="timeline-merchant">${escapeHtml(exp.merchant_name)}</span>
                        <span class="timeline-cat">${escapeHtml(exp.category_name || "Uncategorized")}</span>
                      </div>
                      <span class="timeline-amount">${escapeHtml(formatCurrency(exp.total_amount, exp.currency))}</span>
                    </div>`
                  )
                  .join("")}
              </div>`
        }
      </div>

      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Category Breakdown</h2>
          <span class="muted" style="font-size:0.78rem;">${escapeHtml(String(cats.length))} categories</span>
        </div>
        ${
          cats.length === 0
            ? `<div class="empty-box">No category data yet.</div>`
            : `<div class="donut-side">
                <div class="donut-side-box">
                  <canvas id="dash-category-chart"></canvas>
                  <div class="donut-center">
                    <span class="donut-center-val">${escapeHtml(budgetKpiVal)}</span>
                    <span class="donut-center-label">Budget</span>
                  </div>
                </div>
                <div class="legend-list">
                  ${cats
                    .slice(0, 6)
                    .map((c, i) => {
                      const pct = totalCatSpend > 0 ? Math.round((Number(c.total_amount || 0) / totalCatSpend) * 100) : 0;
                      return `
                        <div class="legend-row">
                          <span class="legend-left">
                            <span class="swatch" style="background:${palette[i % palette.length]};"></span>
                            <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(c.category_name)}</span>
                          </span>
                          <span class="tabular muted">${pct}%</span>
                        </div>`;
                    })
                    .join("")}
                </div>
              </div>`
        }
      </div>
    </div>

    <!-- Row 3: Budget Progress | Spending Overview -->
    <div class="overview-row-bot">
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Budget Progress</h2>
          <button type="button" class="link-action" id="dash-view-budgets">View All</button>
        </div>
        ${
          budgets.length === 0
            ? `<div class="empty-box">
                <span>No budgets configured.</span>
                <button type="button" class="btn btn-secondary btn-sm" id="dash-empty-budget">Set Budget</button>
              </div>`
            : `<div class="budget-mini-list">
                ${budgets
                  .slice(0, 4)
                  .map((b) => {
                    const pct = Math.min(100, Math.max(0, Number(b.pct_used || 0)));
                    const cls = b.status === "exceeded" ? "is-over" : b.status === "warning" ? "is-warn" : "";
                    return `
                      <div class="budget-mini-item">
                        <div class="budget-mini-head">
                          <span style="font-weight:550;">${escapeHtml(b.category_name)}</span>
                          <span class="tabular muted">${Number(b.pct_used || 0).toFixed(0)}%</span>
                        </div>
                        <div class="progress-track">
                          <div class="progress-fill ${cls}" style="width:${pct}%;"></div>
                        </div>
                        <div class="budget-mini-foot">
                          <span class="tabular">${escapeHtml(formatCurrency(b.spent_amount, currency))}</span>
                          <span class="tabular">of ${escapeHtml(formatCurrency(b.amount_limit, currency))}</span>
                        </div>
                      </div>`;
                  })
                  .join("")}
              </div>`
        }
      </div>

      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Spending Overview</h2>
          <select id="dash-gran-select" class="select chart-select" aria-label="Chart interval">
            <option value="daily" ${granularity === "daily" ? "selected" : ""}>Daily</option>
            <option value="weekly" ${granularity === "weekly" ? "selected" : ""}>Weekly</option>
            <option value="monthly" ${granularity === "monthly" ? "selected" : ""}>Monthly</option>
          </select>
        </div>
        ${
          points.length > 0
            ? `<div class="chart-box" style="height:220px;"><canvas id="dash-trend-chart"></canvas></div>`
            : `<div class="empty-box">No spending data yet.</div>`
        }
      </div>
    </div>
  `;

  container.querySelectorAll("[data-period]").forEach((btn) => {
    btn.addEventListener("click", () => {
      period = btn.dataset.period;
      if (period === "all") granularity = "monthly";
      else if (granularity === "monthly") granularity = "daily";
      renderDashboard();
    });
  });

  container.querySelector("#dash-gran-select")?.addEventListener("change", (e) => {
    granularity = e.target.value;
    renderDashboard();
  });

  container.querySelector("#dash-currency")?.addEventListener("change", (e) => {
    setState({ activeCurrency: e.target.value });
    renderDashboard();
  });

  container.querySelector("#dash-alert-budgets")?.addEventListener("click", () => navigateTo("budgets"));
  container.querySelector("#dash-view-budgets")?.addEventListener("click", () => navigateTo("budgets"));
  container.querySelector("#dash-empty-budget")?.addEventListener("click", () => navigateTo("budgets"));
  container.querySelector("#dash-budget-kpi")?.addEventListener("click", () => navigateTo("budgets"));
  container.querySelector("#dash-budget-kpi")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      navigateTo("budgets");
    }
  });
  container.querySelector("#dash-view-expenses")?.addEventListener("click", () => navigateTo("expenses"));
  container.querySelector("#dash-empty-scan")?.addEventListener("click", () => navigateTo("scan"));

  renderCharts(data);
}

export async function renderDashboard() {
  const container = $("view-dashboard");
  if (!container) return;

  if (!unsubTheme) {
    unsubTheme = subscribe((_s, prev, patch) => {
      if (patch.theme && patch.theme !== prev.theme && state.activeView === "dashboard" && lastData) {
        paintView(lastData);
      }
    });
  }

  container.innerHTML = `<div class="empty-box"><div class="spinner"></div></div>`;

  try {
    const currenciesResp = await apiGet("/api/analytics/currencies").catch(() => null);
    const currencies = Array.isArray(currenciesResp?.currencies) && currenciesResp.currencies.length > 0
      ? currenciesResp.currencies
      : Array.isArray(currenciesResp) && currenciesResp.length > 0
        ? currenciesResp
        : [state.activeCurrency || "INR"];

    let currency = state.activeCurrency || currencies[0];
    if (!currencies.includes(currency)) currency = currencies[0];

    const range = getDateRange(period);
    const baseParams = { currency };
    if (range.start_date) baseParams.start_date = range.start_date;
    if (range.end_date) baseParams.end_date = range.end_date;

    const [summary, timeseries, categories, recentResp, budgetsResp] = await Promise.all([
      apiGet("/api/analytics/summary", baseParams),
      apiGet("/api/analytics/timeseries", { ...baseParams, granularity }),
      apiGet("/api/analytics/categories", baseParams),
      apiGet("/api/expenses", { page: 1, page_size: 5 }),
      apiGet("/api/budgets", { month_key: currentMonthKey() }).catch(() => []),
    ]);

    lastData = {
      currency,
      currencies,
      summary,
      timeseries: Array.isArray(timeseries) ? timeseries : [],
      categories: Array.isArray(categories) ? categories : [],
      recent: Array.isArray(recentResp?.items) ? recentResp.items : [],
      budgets: Array.isArray(budgetsResp) ? budgetsResp : [],
    };
    paintView(lastData);
  } catch (err) {
    container.innerHTML = `<div class="banner banner-danger"><span>${escapeHtml(err.message || "Could not load overview.")}</span></div>`;
  }
}
