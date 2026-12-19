/**
 * Minimal Overview view: 3 plain totals, 2 flat solid-color charts, recent 5 expenses.
 */

import { apiGet } from "./api.js";
import { navigateTo } from "./app.js";
import { escapeHtml, formatCurrency, formatDate, setState, state, subscribe } from "./state.js";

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
  const barColor = styles.getPropertyValue("--chart-bar").trim() || (isDark ? "#e4e4e7" : "#18181b");
  const gridColor = styles.getPropertyValue("--chart-grid").trim() || (isDark ? "#242427" : "#ecece8");
  const tickColor = styles.getPropertyValue("--chart-tick").trim() || (isDark ? "#a1a1aa" : "#666661");
  const currency = data.currency || "INR";

  const trendCanvas = $("dash-trend-chart");
  const points = Array.isArray(data.timeseries) ? data.timeseries : [];
  if (trendCanvas && points.length > 0) {
    trendChart = new window.Chart(trendCanvas.getContext("2d"), {
      type: "bar",
      data: {
        labels: points.map((p) => p.label || p.period),
        datasets: [
          {
            label: "Spent",
            data: points.map((p) => Number(p.total_amount || 0)),
            backgroundColor: barColor,
            borderRadius: 3,
            maxBarThickness: 28,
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
            ticks: {
              color: tickColor,
              font: { family: "Inter, sans-serif", size: 11 },
              maxTicksLimit: 5,
            },
          },
        },
      },
    });
  }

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
        cutout: "66%",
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

  const unreadAlerts = (Array.isArray(state.alerts) ? state.alerts : []).filter(
    (a) => a.level === "exceeded" || a.level === "warning"
  );
  const topAlert = unreadAlerts[0] || null;

  container.innerHTML = `
    <div class="row-between">
      <div class="tabs" role="tablist" aria-label="Time range">
        <button type="button" class="tab-btn ${period === "month" ? "active" : ""}" data-period="month">This Month</button>
        <button type="button" class="tab-btn ${period === "30d" ? "active" : ""}" data-period="30d">Last 30 Days</button>
        <button type="button" class="tab-btn ${period === "all" ? "active" : ""}" data-period="all">All Time</button>
      </div>
      ${
        currencies.length > 1
          ? `<select id="dash-currency" class="select" style="width:96px;" aria-label="Currency">
              ${currencies.map((c) => `<option value="${escapeHtml(c)}" ${c === currency ? "selected" : ""}>${escapeHtml(c)}</option>`).join("")}
            </select>`
          : ""
      }
    </div>

    ${
      topAlert
        ? `<div class="banner ${topAlert.level === "exceeded" ? "banner-danger" : "banner-warn"}">
            <span>${escapeHtml(topAlert.title)}${unreadAlerts.length > 1 ? ` (+${unreadAlerts.length - 1} more)` : ""}</span>
            <button type="button" class="btn btn-secondary btn-xs" id="dash-view-budgets">View budgets</button>
          </div>`
        : ""
    }

    <div class="kpi-grid-3">
      <div class="kpi-card">
        <span class="kpi-label">Total Spent</span>
        <span class="kpi-value tabular">${escapeHtml(formatCurrency(summary.total_spend || 0, currency))}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Invoices</span>
        <span class="kpi-value tabular">${escapeHtml(String(summary.expense_count || 0))}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Tax / GST</span>
        <span class="kpi-value tabular">${escapeHtml(formatCurrency(summary.total_tax || 0, currency))}</span>
      </div>
    </div>

    <div class="charts-grid-2">
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Spending</h2>
          <div class="tabs" role="tablist" aria-label="Chart interval">
            <button type="button" class="tab-btn ${granularity === "daily" ? "active" : ""}" data-gran="daily">Daily</button>
            <button type="button" class="tab-btn ${granularity === "weekly" ? "active" : ""}" data-gran="weekly">Weekly</button>
            <button type="button" class="tab-btn ${granularity === "monthly" ? "active" : ""}" data-gran="monthly">Monthly</button>
          </div>
        </div>
        ${
          points.length > 0
            ? `<div class="chart-box"><canvas id="dash-trend-chart"></canvas></div>`
            : `<div class="empty-box">No spending data yet.</div>`
        }
      </div>

      <div class="card">
        <div class="card-header">
          <h2 class="card-title">By Category</h2>
        </div>
        ${
          cats.length > 0
            ? `<div class="donut-layout">
                <div class="donut-box"><canvas id="dash-category-chart"></canvas></div>
                <div class="legend-list">
                  ${cats
                    .slice(0, 6)
                    .map(
                      (c, i) => `
                      <div class="legend-row">
                        <span class="legend-left">
                          <span class="swatch" style="background:${palette[i % palette.length]};"></span>
                          <span>${escapeHtml(c.category_name)}</span>
                        </span>
                        <span class="tabular muted">${escapeHtml(formatCurrency(c.total_amount, currency))}</span>
                      </div>`
                    )
                    .join("")}
                </div>
              </div>`
            : `<div class="empty-box">No categories yet.</div>`
        }
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h2 class="card-title">Recent Expenses</h2>
        <button type="button" class="btn btn-ghost btn-xs" id="dash-view-all">View all</button>
      </div>
      ${
        recent.length === 0
          ? `<div class="empty-box">
              <span>No expenses recorded yet.</span>
              <button type="button" class="btn btn-primary btn-sm" id="dash-empty-scan">Upload Invoice</button>
            </div>`
          : `<div class="table-wrap desktop-table">
              <table class="table">
                <thead>
                  <tr>
                    <th>Merchant</th>
                    <th>Category</th>
                    <th>Date</th>
                    <th class="num">Total</th>
                  </tr>
                </thead>
                <tbody>
                  ${recent
                    .map(
                      (exp) => `
                      <tr>
                        <td>${escapeHtml(exp.merchant_name)}</td>
                        <td class="muted">${escapeHtml(exp.category_name || "Uncategorized")}</td>
                        <td class="muted">${escapeHtml(formatDate(exp.invoice_date))}</td>
                        <td class="num">${escapeHtml(formatCurrency(exp.total_amount, exp.currency))}</td>
                      </tr>`
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
            <div class="mobile-list">
              ${recent
                .map(
                  (exp) => `
                  <div class="mobile-item">
                    <div class="row-between">
                      <strong>${escapeHtml(exp.merchant_name)}</strong>
                      <span class="tabular">${escapeHtml(formatCurrency(exp.total_amount, exp.currency))}</span>
                    </div>
                    <div class="row-between muted" style="font-size:0.78rem;">
                      <span>${escapeHtml(exp.category_name || "Uncategorized")}</span>
                      <span>${escapeHtml(formatDate(exp.invoice_date))}</span>
                    </div>
                  </div>`
                )
                .join("")}
            </div>`
      }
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

  container.querySelectorAll("[data-gran]").forEach((btn) => {
    btn.addEventListener("click", () => {
      granularity = btn.dataset.gran;
      renderDashboard();
    });
  });

  container.querySelector("#dash-currency")?.addEventListener("change", (e) => {
    setState({ activeCurrency: e.target.value });
    renderDashboard();
  });

  container.querySelector("#dash-view-budgets")?.addEventListener("click", () => navigateTo("budgets"));
  container.querySelector("#dash-view-all")?.addEventListener("click", () => navigateTo("expenses"));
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

    const [summary, timeseries, categories, recentResp] = await Promise.all([
      apiGet("/api/analytics/summary", baseParams),
      apiGet("/api/analytics/timeseries", { ...baseParams, granularity }),
      apiGet("/api/analytics/categories", baseParams),
      apiGet("/api/expenses", { page: 1, page_size: 5 }),
    ]);

    lastData = {
      currency,
      currencies,
      summary,
      timeseries: Array.isArray(timeseries) ? timeseries : [],
      categories: Array.isArray(categories) ? categories : [],
      recent: Array.isArray(recentResp?.items) ? recentResp.items : [],
    };
    paintView(lastData);
  } catch (err) {
    container.innerHTML = `<div class="banner banner-danger"><span>${escapeHtml(err.message || "Could not load overview.")}</span></div>`;
  }
}
