/**
 * Spending Analytics View: period/currency/category/granularity filters,
 * summary & GST metrics, and 4 theme-aware offline Chart.js panels.
 */

import { apiGet } from "./api.js";
import {
  state,
  setState,
  escapeHtml,
  formatCurrency,
  formatDate,
} from "./state.js";
import { showToast } from "./app.js";
import { attachSpotlightCards, initSlidingPillTabs } from "./ui_fx.js";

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

const DEFAULT_PERIOD = "3m";
const DEFAULT_GRANULARITY = "monthly";

let activePeriod = DEFAULT_PERIOD;
let customStartDate = "";
let customEndDate = "";
let activeCategoryId = "";
let activeGranularity = DEFAULT_GRANULARITY;
let granularityPinnedByUser = false;

let lastUserId = null;
let lastContainer = null;
let activeRenderSeq = 0;
let activeTrendSeq = 0;
let lastAnalyticsPayload = null;
let themeListenerBound = false;

const chartInstances = {
  trend: null,
  category: null,
  merchants: null,
  tax: null,
};

const CHART_CANVAS_IDS = {
  trend: "analytics-trend-chart",
  category: "analytics-category-chart",
  merchants: "analytics-merchants-chart",
  tax: "analytics-tax-chart",
};

/**
 * Destroy a tracked Chart.js instance and any orphaned chart bound to its canvas.
 * @param {"trend"|"category"|"merchants"|"tax"} key
 */
function destroyChart(key) {
  if (chartInstances[key]) {
    chartInstances[key].destroy();
    chartInstances[key] = null;
  }
  const canvas = document.getElementById(CHART_CANVAS_IDS[key]);
  if (canvas && typeof window.Chart?.getChart === "function") {
    window.Chart.getChart(canvas)?.destroy();
  }
}

function destroyAllCharts() {
  for (const key of Object.keys(chartInstances)) {
    destroyChart(key);
  }
}

function resetUserSessionStateIfChanged() {
  const currentUserId = state.user?.id ?? null;
  if (currentUserId !== lastUserId) {
    lastUserId = currentUserId;
    activePeriod = DEFAULT_PERIOD;
    customStartDate = "";
    customEndDate = "";
    activeCategoryId = "";
    activeGranularity = DEFAULT_GRANULARITY;
    granularityPinnedByUser = false;
    lastAnalyticsPayload = null;
    destroyAllCharts();
  }
}

function toLocalIsoDate(dateObj) {
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, "0");
  const day = String(dateObj.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getPresetRange(period) {
  const now = new Date();
  if (period === "month") {
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const startIso = toLocalIsoDate(start);
    const endIso = toLocalIsoDate(end);
    return {
      start_date: startIso,
      end_date: endIso,
      inputStart: startIso,
      inputEnd: endIso,
      caption: start.toLocaleDateString("en-IN", { month: "long", year: "numeric" }),
    };
  }
  if (period === "30d") {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
    const startIso = toLocalIsoDate(start);
    const endIso = toLocalIsoDate(now);
    return {
      start_date: startIso,
      end_date: endIso,
      inputStart: startIso,
      inputEnd: endIso,
      caption: `${formatDate(startIso)} – ${formatDate(endIso)}`,
    };
  }
  if (period === "3m") {
    const start = new Date(now.getFullYear(), now.getMonth() - 2, 1);
    const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const startIso = toLocalIsoDate(start);
    const endIso = toLocalIsoDate(end);
    return {
      start_date: startIso,
      end_date: endIso,
      inputStart: startIso,
      inputEnd: endIso,
      caption: `${formatDate(startIso)} – ${formatDate(endIso)}`,
    };
  }
  return {
    start_date: undefined,
    end_date: undefined,
    inputStart: "",
    inputEnd: "",
    caption: "All recorded invoices",
  };
}

function resolveEffectiveRange() {
  if (activePeriod !== "custom") {
    return getPresetRange(activePeriod);
  }
  const startIso = customStartDate || undefined;
  const endIso = customEndDate || undefined;
  let caption = "All recorded invoices";
  if (startIso && endIso) {
    caption = `${formatDate(startIso)} – ${formatDate(endIso)}`;
  } else if (startIso) {
    caption = `From ${formatDate(startIso)}`;
  } else if (endIso) {
    caption = `Up to ${formatDate(endIso)}`;
  }
  return {
    start_date: startIso,
    end_date: endIso,
    inputStart: customStartDate,
    inputEnd: customEndDate,
    caption,
  };
}

function resolveAutoGranularity(period, startIso, endIso) {
  if (period === "month" || period === "30d") return "daily";
  if (period === "3m" || period === "all") return "monthly";
  if (startIso && endIso) {
    const startMs = new Date(startIso).getTime();
    const endMs = new Date(endIso).getTime();
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      const days = (endMs - startMs) / 86400000;
      if (days <= 45) return "daily";
      if (days <= 180) return "weekly";
    }
  }
  return "monthly";
}

function sanitizeColor(color, index = 0) {
  if (typeof color === "string" && COLOR_HEX_RE.test(color.trim())) {
    return color.trim();
  }
  return FALLBACK_PALETTE[index % FALLBACK_PALETTE.length];
}

function hexToRgba(color, alpha) {
  const raw = String(color || "").trim();
  if (!raw.startsWith("#")) {
    return raw || `rgba(79, 70, 229, ${alpha})`;
  }
  let hex = raw.slice(1);
  if (hex.length === 3) {
    hex = hex
      .split("")
      .map((ch) => ch + ch)
      .join("");
  }
  if (hex.length !== 6 && hex.length !== 8) {
    return raw;
  }
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  if (![r, g, b].every(Number.isFinite)) {
    return raw;
  }
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function truncateLabel(text, maxLen = 22) {
  const str = String(text || "").trim();
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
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

/**
 * Resolve live CSS custom properties from :root / [data-theme="dark"] for Chart.js styling.
 */
function getChartThemeTokens() {
  const attrTheme = document.documentElement.dataset.theme;
  const isDark = attrTheme ? attrTheme === "dark" : state.theme === "dark";
  const styles = getComputedStyle(document.documentElement);
  const readVar = (name, fallback) => styles.getPropertyValue(name).trim() || fallback;

  return {
    isDark,
    text: readVar("--text", isDark ? "#f1f5f9" : "#0f172a"),
    textMuted: readVar("--text-muted", isDark ? "#94a3b8" : "#475569"),
    textSubtle: readVar("--text-subtle", "#64748b"),
    border: readVar("--border", isDark ? "#263244" : "#e2e8f0"),
    surface: readVar("--surface", isDark ? "#111827" : "#ffffff"),
    surface2: readVar("--surface-2", isDark ? "#1e293b" : "#f8fafc"),
    primary: readVar("--primary", isDark ? "#6366f1" : "#4f46e5"),
    accent: readVar("--accent", "#10b981"),
    warning: readVar("--warning", "#f59e0b"),
    danger: readVar("--danger", "#ef4444"),
    gridLine: isDark ? "rgba(148, 163, 184, 0.16)" : "rgba(15, 23, 42, 0.08)",
    tooltipBg: isDark ? "#1e293b" : "#0f172a",
    tooltipBorder: isDark ? "#334155" : "#1e293b",
    tooltipText: "#f8fafc",
    fontFamily: readVar(
      "--font-sans",
      '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
    ),
  };
}

function buildTooltipConfig(theme, callbacks) {
  return {
    backgroundColor: theme.tooltipBg,
    borderColor: theme.tooltipBorder,
    borderWidth: 1,
    titleColor: theme.tooltipText,
    bodyColor: theme.tooltipText,
    padding: 10,
    cornerRadius: 8,
    callbacks,
  };
}

function prepareChartContext(key, wrapId, ariaLabel, emptyMessage, hasData) {
  destroyChart(key);
  const wrap = document.getElementById(wrapId);
  if (!wrap) return null;

  if (!hasData) {
    wrap.innerHTML = `
      <div class="empty-state" style="height: 100%; justify-content: center;">
        <p class="muted" style="margin: 0;">${escapeHtml(emptyMessage)}</p>
      </div>
    `;
    return null;
  }

  if (typeof window.Chart !== "function") {
    wrap.innerHTML = `
      <div class="empty-state" style="height: 100%; justify-content: center;">
        <p class="muted" style="margin: 0;">Chart library unavailable offline.</p>
      </div>
    `;
    return null;
  }

  const canvasId = CHART_CANVAS_IDS[key];
  if (!document.getElementById(canvasId)) {
    wrap.innerHTML = `<canvas id="${escapeHtml(canvasId)}" aria-label="${escapeHtml(
      ariaLabel
    )}"></canvas>`;
  }

  const canvas = document.getElementById(canvasId);
  return canvas?.getContext?.("2d") || null;
}

function mountTrendChart(points, activeCurrency, theme) {
  const list = Array.isArray(points) ? points : [];
  const ctx = prepareChartContext(
    "trend",
    "analytics-trend-chart-wrap",
    "Spending and tax trend chart",
    "No spending or tax trend data for the selected filters.",
    list.length > 0
  );
  if (!ctx) return;

  const labels = list.map((p) => p.label || p.period);
  const spendData = list.map((p) => Number(p.total_amount ?? 0));
  const taxData = list.map((p) => Number(p.total_tax ?? 0));
  const maxSpend = Math.max(0, ...spendData);
  const maxTax = Math.max(0, ...taxData);

  chartInstances.trend = new window.Chart(ctx, {
    type: "bar",
    data: {
      labels,
      datasets: [
        {
          type: "bar",
          label: "Total Spend",
          data: spendData,
          yAxisID: "y",
          backgroundColor: hexToRgba(theme.primary, theme.isDark ? 0.68 : 0.78),
          hoverBackgroundColor: theme.primary,
          borderColor: theme.primary,
          borderWidth: 1,
          borderRadius: 6,
          maxBarThickness: 44,
          order: 2,
        },
        {
          type: "line",
          label: "GST & Tax",
          data: taxData,
          yAxisID: "y1",
          borderColor: theme.accent,
          backgroundColor: hexToRgba(theme.accent, 0.16),
          pointBackgroundColor: theme.surface,
          pointBorderColor: theme.accent,
          pointBorderWidth: 2,
          pointRadius: list.length <= 2 ? 5 : 3.5,
          pointHoverRadius: 6,
          borderWidth: 2.5,
          tension: 0.3,
          fill: false,
          order: 1,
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
            boxWidth: 9,
            boxHeight: 9,
            font: { family: theme.fontFamily, size: 12, weight: "600" },
          },
        },
        tooltip: buildTooltipConfig(theme, {
          afterTitle(items) {
            const idx = items?.[0]?.dataIndex;
            if (idx === undefined || !list[idx]) return "";
            const count = Number(list[idx].expense_count ?? 0);
            return `${count} ${count === 1 ? "invoice" : "invoices"}`;
          },
          label(context) {
            return ` ${context.dataset.label}: ${formatCurrency(
              context.parsed.y,
              activeCurrency
            )}`;
          },
          afterBody(items) {
            const idx = items?.[0]?.dataIndex;
            if (idx === undefined || !list[idx]) return [];
            const spend = Number(list[idx].total_amount ?? 0);
            const tax = Number(list[idx].total_tax ?? 0);
            if (spend <= 0) return [];
            return [`Tax share of spend: ${((tax / spend) * 100).toFixed(1)}%`];
          },
        }),
      },
      scales: {
        x: {
          grid: { display: false },
          border: { color: theme.border },
          ticks: {
            color: theme.textMuted,
            maxRotation: 0,
            autoSkip: true,
            maxTicksLimit: 10,
            font: { family: theme.fontFamily, size: 11 },
          },
        },
        y: {
          type: "linear",
          position: "left",
          beginAtZero: true,
          grid: { color: theme.gridLine },
          border: { display: false },
          title: {
            display: true,
            text: "Spend",
            color: theme.textMuted,
            font: { family: theme.fontFamily, size: 11, weight: "600" },
          },
          ticks: {
            color: theme.textMuted,
            font: { family: theme.fontFamily, size: 11 },
            callback(value) {
              return formatAxisCurrency(value, activeCurrency);
            },
          },
        },
        y1: {
          type: "linear",
          position: "right",
          beginAtZero: true,
          suggestedMax: maxTax > 0 ? undefined : Math.max(100, Math.round(maxSpend * 0.2)),
          grid: { drawOnChartArea: false },
          border: { display: false },
          title: {
            display: true,
            text: "Tax",
            color: theme.accent,
            font: { family: theme.fontFamily, size: 11, weight: "600" },
          },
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

function mountCategoryChart(categories, activeCurrency, theme, container) {
  const list = Array.isArray(categories) ? categories : [];
  const ctx = prepareChartContext(
    "category",
    "analytics-category-chart-wrap",
    "Category share doughnut chart",
    "No categorized spending in this period.",
    list.length > 0
  );
  if (!ctx) return;

  const hasFilter = activeCategoryId !== "";
  const labels = list.map((c) => c.category_name);
  const values = list.map((c) => Number(c.total_amount ?? 0));
  const bgColors = list.map((c, idx) => {
    const base = sanitizeColor(c.category_color, idx);
    if (!hasFilter) return base;
    return String(c.category_id ?? "") === activeCategoryId ? base : hexToRgba(base, 0.32);
  });
  const offsets = list.map((c) =>
    hasFilter && String(c.category_id ?? "") === activeCategoryId ? 10 : 0
  );

  chartInstances.category = new window.Chart(ctx, {
    type: "doughnut",
    data: {
      labels,
      datasets: [
        {
          data: values,
          backgroundColor: bgColors,
          borderColor: theme.surface,
          borderWidth: 2.5,
          hoverOffset: 8,
          offset: offsets,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: "64%",
      onClick(_event, elements) {
        if (!elements || elements.length === 0) return;
        const idx = elements[0].index;
        const item = list[idx];
        if (!item || item.category_id === null || item.category_id === undefined) {
          return;
        }
        const clickedId = String(item.category_id);
        activeCategoryId = activeCategoryId === clickedId ? "" : clickedId;
        renderAnalytics(container);
      },
      onHover(event, elements) {
        const target = event?.native?.target;
        if (!target) return;
        const idx = elements?.[0]?.index;
        const clickable =
          idx !== undefined &&
          list[idx]?.category_id !== null &&
          list[idx]?.category_id !== undefined;
        target.style.cursor = clickable ? "pointer" : "default";
      },
      plugins: {
        legend: { display: false },
        tooltip: buildTooltipConfig(theme, {
          label(context) {
            const item = list[context.dataIndex];
            const pct = Number(item?.share_pct ?? 0).toFixed(1);
            return ` ${formatCurrency(context.parsed, activeCurrency)} (${pct}%)`;
          },
          afterLabel(context) {
            const item = list[context.dataIndex];
            if (!item) return "";
            const cnt = Number(item.expense_count ?? 0);
            return ` ${cnt} ${cnt === 1 ? "invoice" : "invoices"} • Tax ${formatCurrency(
              item.total_tax ?? 0,
              activeCurrency
            )}`;
          },
        }),
      },
    },
  });
}

function mountMerchantsChart(merchants, activeCurrency, theme) {
  const list = Array.isArray(merchants) ? merchants : [];
  const ctx = prepareChartContext(
    "merchants",
    "analytics-merchants-chart-wrap",
    "Top merchants horizontal bar chart",
    "No merchant spend data for the selected filters.",
    list.length > 0
  );
  if (!ctx) return;

  const labels = list.map((m) => truncateLabel(m.merchant_name, 22));
  const values = list.map((m) => Number(m.total_amount ?? 0));
  const barColors = list.map((_, idx) =>
    hexToRgba(FALLBACK_PALETTE[idx % FALLBACK_PALETTE.length], theme.isDark ? 0.8 : 0.86)
  );
  const borderColors = list.map((_, idx) => FALLBACK_PALETTE[idx % FALLBACK_PALETTE.length]);

  chartInstances.merchants = new window.Chart(ctx, {
    type: "bar",
    data: {
      labels,
      datasets: [
        {
          label: "Total Spend",
          data: values,
          backgroundColor: barColors,
          borderColor: borderColors,
          borderWidth: 1,
          borderRadius: 6,
          maxBarThickness: 28,
        },
      ],
    },
    options: {
      indexAxis: "y",
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: buildTooltipConfig(theme, {
          title(items) {
            const idx = items?.[0]?.dataIndex;
            return idx !== undefined && list[idx]
              ? list[idx].merchant_name
              : items?.[0]?.label || "";
          },
          label(context) {
            return ` Spend: ${formatCurrency(context.parsed.x, activeCurrency)}`;
          },
          afterBody(items) {
            const idx = items?.[0]?.dataIndex;
            const m = idx !== undefined ? list[idx] : null;
            if (!m) return [];
            const cnt = Number(m.expense_count ?? 0);
            const lines = [
              `Invoices: ${cnt} (Avg ${formatCurrency(m.average_amount ?? 0, activeCurrency)})`,
              `GST / Tax: ${formatCurrency(m.total_tax ?? 0, activeCurrency)}`,
            ];
            if (m.last_invoice_date) {
              lines.push(`Last invoice: ${formatDate(m.last_invoice_date)}`);
            }
            return lines;
          },
        }),
      },
      scales: {
        x: {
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
        y: {
          grid: { display: false },
          border: { color: theme.border },
          ticks: {
            color: theme.text,
            font: { family: theme.fontFamily, size: 11.5, weight: "550" },
          },
        },
      },
    },
  });
}

function mountTaxChart(taxSummary, activeCurrency, theme) {
  const subtotal = Number(taxSummary?.subtotal ?? 0);
  const cgst = Number(taxSummary?.cgst_amount ?? 0);
  const sgst = Number(taxSummary?.sgst_amount ?? 0);
  const igst = Number(taxSummary?.igst_amount ?? 0);
  const otherTax = Number(taxSummary?.other_tax_amount ?? 0);
  const totalTax = Number(taxSummary?.total_tax ?? 0);
  const hasData =
    subtotal > 0 || cgst > 0 || sgst > 0 || igst > 0 || otherTax > 0 || totalTax > 0;

  const ctx = prepareChartContext(
    "tax",
    "analytics-tax-chart-wrap",
    "GST and tax composition stacked bar chart",
    "No subtotal or GST tax data for the selected filters.",
    hasData
  );
  if (!ctx) return;

  chartInstances.tax = new window.Chart(ctx, {
    type: "bar",
    data: {
      labels: ["Pre-Tax Subtotal", "GST & Tax Stack"],
      datasets: [
        {
          label: "Subtotal",
          data: [subtotal, 0],
          backgroundColor: hexToRgba(theme.primary, theme.isDark ? 0.72 : 0.8),
          borderColor: theme.primary,
          borderWidth: 1,
          borderRadius: 6,
          maxBarThickness: 64,
        },
        {
          label: "CGST",
          data: [0, cgst],
          backgroundColor: hexToRgba(theme.accent, 0.85),
          borderColor: theme.accent,
          borderWidth: 1,
          borderRadius: 4,
          maxBarThickness: 64,
        },
        {
          label: "SGST",
          data: [0, sgst],
          backgroundColor: "rgba(6, 182, 212, 0.85)",
          borderColor: "#06b6d4",
          borderWidth: 1,
          borderRadius: 4,
          maxBarThickness: 64,
        },
        {
          label: "IGST",
          data: [0, igst],
          backgroundColor: hexToRgba(theme.warning, 0.88),
          borderColor: theme.warning,
          borderWidth: 1,
          borderRadius: 4,
          maxBarThickness: 64,
        },
        {
          label: "Other Tax",
          data: [0, otherTax],
          backgroundColor: "rgba(139, 92, 246, 0.85)",
          borderColor: "#8b5cf6",
          borderWidth: 1,
          borderRadius: 4,
          maxBarThickness: 64,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          position: "bottom",
          labels: {
            color: theme.textMuted,
            usePointStyle: true,
            boxWidth: 9,
            boxHeight: 9,
            padding: 12,
            font: { family: theme.fontFamily, size: 11.5, weight: "600" },
          },
        },
        tooltip: buildTooltipConfig(theme, {
          filter(tooltipItem) {
            return Number(tooltipItem.parsed?.y ?? 0) > 0 || tooltipItem.datasetIndex === 0;
          },
          label(context) {
            const val = Number(context.parsed.y ?? 0);
            const totalAmt = Number(taxSummary?.total_amount ?? 0);
            const share = totalAmt > 0 ? ` (${((val / totalAmt) * 100).toFixed(1)}%)` : "";
            return ` ${context.dataset.label}: ${formatCurrency(val, activeCurrency)}${share}`;
          },
        }),
      },
      scales: {
        x: {
          stacked: true,
          grid: { display: false },
          border: { color: theme.border },
          ticks: {
            color: theme.text,
            font: { family: theme.fontFamily, size: 11.5, weight: "600" },
          },
        },
        y: {
          stacked: true,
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

function mountAllCharts(payload, container) {
  if (!payload) return;
  const theme = getChartThemeTokens();
  mountTrendChart(payload.timeseries, payload.activeCurrency, theme);
  mountCategoryChart(payload.categories, payload.activeCurrency, theme, container);
  mountMerchantsChart(payload.merchants, payload.activeCurrency, theme);
  mountTaxChart(payload.taxSummary, payload.activeCurrency, theme);
}

function handleThemeChanged() {
  if (state.activeView !== "analytics" || !state.user) return;
  const container = lastContainer?.isConnected
    ? lastContainer
    : document.getElementById("view-analytics");
  if (!container) return;

  if (lastAnalyticsPayload) {
    mountAllCharts(lastAnalyticsPayload, container);
  } else {
    renderAnalytics(container);
  }
}

function ensureThemeListener() {
  if (themeListenerBound) return;
  themeListenerBound = true;
  window.addEventListener("theme:changed", handleThemeChanged);
}

function getCategoryOptionsList(categoriesBreakdown) {
  const fromState = Array.isArray(state.categories) ? state.categories : [];
  if (fromState.length > 0) {
    return fromState.map((cat) => ({
      id: cat.id,
      name: cat.name,
    }));
  }
  return (Array.isArray(categoriesBreakdown) ? categoriesBreakdown : [])
    .filter((cat) => cat.category_id !== null && cat.category_id !== undefined)
    .map((cat) => ({
      id: cat.category_id,
      name: cat.category_name,
    }));
}

function renderFilterToolbarHtml({
  activeCurrency,
  currencies,
  categoryOptions,
  range,
  hasActiveCustomFilters,
}) {
  const presets = [
    { id: "month", label: "This Month" },
    { id: "30d", label: "Last 30 Days" },
    { id: "3m", label: "Last 3 Months" },
    { id: "all", label: "All Time" },
  ];

  const presetButtonsHtml = presets
    .map(
      (p) => `
      <button
        type="button"
        class="pill-btn ${activePeriod === p.id ? "active" : ""}"
        data-analytics-period="${p.id}"
        aria-pressed="${activePeriod === p.id}"
      >${escapeHtml(p.label)}</button>`
    )
    .join("");

  const granularities = [
    { id: "daily", label: "Daily" },
    { id: "weekly", label: "Weekly" },
    { id: "monthly", label: "Monthly" },
  ];

  const granularityButtonsHtml = granularities
    .map(
      (g) => `
      <button
        type="button"
        class="pill-btn ${activeGranularity === g.id ? "active" : ""}"
        data-analytics-granularity="${g.id}"
        aria-pressed="${activeGranularity === g.id}"
      >${escapeHtml(g.label)}</button>`
    )
    .join("");

  const currencyOptionsHtml = currencies
    .map(
      (code) =>
        `<option value="${escapeHtml(code)}" ${
          code === activeCurrency ? "selected" : ""
        }>${escapeHtml(code)}</option>`
    )
    .join("");

  const categoryOptionsHtml = [
    `<option value="">All Categories</option>`,
    ...categoryOptions.map(
      (cat) =>
        `<option value="${escapeHtml(cat.id)}" ${
          String(cat.id) === activeCategoryId ? "selected" : ""
        }>${escapeHtml(cat.name)}</option>`
    ),
  ].join("");

  return `
    <section id="analytics-toolbar" class="card" aria-label="Analytics filters">
      <div class="card-body" style="display: flex; flex-direction: column; gap: 12px; padding: 14px 18px;">
        <div class="view-toolbar">
          <div class="toolbar-group">
            <div class="segmented-control" role="group" aria-label="Period presets">
              ${presetButtonsHtml}
            </div>

            <div class="segmented-control" role="group" aria-label="Trend granularity">
              ${granularityButtonsHtml}
            </div>
          </div>

          <div class="toolbar-group">
            <span id="analytics-period-caption" class="badge badge-neutral">${escapeHtml(
              range.caption
            )}</span>
            ${
              activePeriod === "custom"
                ? `<span class="badge badge-primary">Custom Range</span>`
                : ""
            }
          </div>
        </div>

        <div class="view-toolbar" style="border-top: 1px solid var(--border); padding-top: 12px;">
          <div class="toolbar-group" style="flex: 1;">
            <label class="form-group" style="min-width: 148px;">
              <span class="form-label" style="font-size: 0.74rem; color: var(--text-muted);">Start Date</span>
              <input
                type="date"
                id="analytics-start-date"
                class="form-control"
                value="${escapeHtml(range.inputStart || "")}"
                aria-label="Filter start date"
                style="min-height: 34px; padding: 5px 10px; font-size: 0.84rem;"
              />
            </label>

            <label class="form-group" style="min-width: 148px;">
              <span class="form-label" style="font-size: 0.74rem; color: var(--text-muted);">End Date</span>
              <input
                type="date"
                id="analytics-end-date"
                class="form-control"
                value="${escapeHtml(range.inputEnd || "")}"
                aria-label="Filter end date"
                style="min-height: 34px; padding: 5px 10px; font-size: 0.84rem;"
              />
            </label>

            <label class="form-group" style="min-width: 175px;">
              <span class="form-label" style="font-size: 0.74rem; color: var(--text-muted);">Category</span>
              <select
                id="analytics-category-select"
                class="form-control"
                aria-label="Filter by category"
                style="min-height: 34px; padding: 5px 10px; font-size: 0.84rem;"
              >
                ${categoryOptionsHtml}
              </select>
            </label>

            <label class="form-group" style="min-width: 112px;">
              <span class="form-label" style="font-size: 0.74rem; color: var(--text-muted);">Currency</span>
              <select
                id="analytics-currency-select"
                class="form-control"
                aria-label="Active currency"
                style="min-height: 34px; padding: 5px 10px; font-size: 0.84rem; font-weight: 700;"
              >
                ${currencyOptionsHtml}
              </select>
            </label>
          </div>

          ${
            hasActiveCustomFilters
              ? `<button type="button" id="analytics-reset-filters" class="btn btn-secondary btn-sm">Reset Filters</button>`
              : ""
          }
        </div>
      </div>
    </section>
  `;
}

function renderSummaryMetricsHtml({ summary, taxSummary, activeCurrency }) {
  const totalSpend = Number(summary?.total_spend ?? 0);
  const averageExpense = Number(summary?.average_expense ?? 0);
  const highestExpense = Number(summary?.highest_expense ?? 0);
  const expenseCount = Number(summary?.expense_count ?? 0);

  const subtotal = Number(taxSummary?.subtotal ?? 0);
  const cgst = Number(taxSummary?.cgst_amount ?? 0);
  const sgst = Number(taxSummary?.sgst_amount ?? 0);
  const igst = Number(taxSummary?.igst_amount ?? 0);
  const otherTax = Number(taxSummary?.other_tax_amount ?? 0);
  const totalTax = Number(taxSummary?.total_tax ?? summary?.total_tax ?? 0);
  const effectiveRate = Number(taxSummary?.effective_tax_rate_pct ?? 0);
  const gstCount = Number(taxSummary?.gst_invoice_count ?? 0);
  const totalInvoiceCount = Number(taxSummary?.total_invoice_count ?? expenseCount);

  return `
    <div class="kpi-grid" aria-label="Analytics summary metrics">
      <article class="kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">Total Spend</span>
          <span class="kpi-icon" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="2" y="5" width="20" height="14" rx="2" />
              <line x1="2" y1="10" x2="22" y2="10" />
            </svg>
          </span>
        </div>
        <div class="kpi-value tabular-nums">${escapeHtml(
          formatCurrency(totalSpend, activeCurrency)
        )}</div>
        <div class="kpi-meta">
          ${expenseCount} ${expenseCount === 1 ? "invoice" : "invoices"} &bull; Tax ${escapeHtml(
            formatCurrency(totalTax, activeCurrency)
          )}
        </div>
      </article>

      <article class="kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">Average Invoice</span>
          <span class="kpi-icon" aria-hidden="true" style="background: var(--accent-soft); color: var(--accent);">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 3v18h18" />
              <path d="M7 14l4-4 4 4 5-6" />
            </svg>
          </span>
        </div>
        <div class="kpi-value tabular-nums">${escapeHtml(
          formatCurrency(averageExpense, activeCurrency)
        )}</div>
        <div class="kpi-meta">
          ${
            summary?.top_category
              ? `Top category: ${escapeHtml(summary.top_category)}`
              : "No category data"
          }
        </div>
      </article>

      <article class="kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">Highest Invoice</span>
          <span class="kpi-icon" aria-hidden="true" style="background: var(--warning-soft); color: var(--warning-hover);">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="23 6 13.5 15.5 8.5 10.5 1 18" />
              <polyline points="17 6 23 6 23 12" />
            </svg>
          </span>
        </div>
        <div class="kpi-value tabular-nums">${escapeHtml(
          formatCurrency(highestExpense, activeCurrency)
        )}</div>
        <div class="kpi-meta">
          ${
            summary?.top_merchant
              ? `Top merchant: ${escapeHtml(summary.top_merchant)}`
              : "No merchant data"
          }
        </div>
      </article>

      <article class="kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">GST Invoices &amp; Rate</span>
          <span class="badge ${effectiveRate > 0 ? "badge-primary" : "badge-neutral"} tabular-nums">
            ${effectiveRate.toFixed(1)}% Eff. Tax
          </span>
        </div>
        <div class="kpi-value tabular-nums">
          ${gstCount}
          <span class="muted" style="font-size: 0.95rem; font-weight: 600;">/ ${totalInvoiceCount}</span>
        </div>
        <div class="kpi-meta">
          Subtotal ${escapeHtml(formatCurrency(subtotal, activeCurrency))}
        </div>
      </article>
    </div>

    <div class="card" aria-label="GST breakdown summary">
      <div class="card-body" style="padding: 12px 18px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;">
        <div class="toolbar-group">
          <span class="muted" style="font-size: 0.78rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em;">
            GST Breakdown
          </span>
          <span class="category-chip tabular-nums">
            <span class="category-dot" style="background: var(--accent);"></span>
            <span>CGST:</span>
            <strong>${escapeHtml(formatCurrency(cgst, activeCurrency))}</strong>
          </span>
          <span class="category-chip tabular-nums">
            <span class="category-dot" style="background: #06b6d4;"></span>
            <span>SGST:</span>
            <strong>${escapeHtml(formatCurrency(sgst, activeCurrency))}</strong>
          </span>
          <span class="category-chip tabular-nums">
            <span class="category-dot" style="background: var(--warning);"></span>
            <span>IGST:</span>
            <strong>${escapeHtml(formatCurrency(igst, activeCurrency))}</strong>
          </span>
          <span class="category-chip tabular-nums">
            <span class="category-dot" style="background: #8b5cf6;"></span>
            <span>Other Tax:</span>
            <strong>${escapeHtml(formatCurrency(otherTax, activeCurrency))}</strong>
          </span>
        </div>

        <div class="toolbar-group">
          <span class="badge badge-neutral tabular-nums">
            Effective Tax Rate: ${effectiveRate.toFixed(2)}%
          </span>
          <span class="badge badge-success tabular-nums">
            Total Tax: ${escapeHtml(formatCurrency(totalTax, activeCurrency))}
          </span>
        </div>
      </div>
    </div>
  `;
}

function renderCategoryShareTableHtml(categories, activeCurrency) {
  const list = Array.isArray(categories) ? categories : [];
  if (list.length === 0) {
    return "";
  }

  let totalInvoices = 0;
  let totalTax = 0;
  let totalSpend = 0;

  const rowsHtml = list
    .map((cat, idx) => {
      const color = sanitizeColor(cat.category_color, idx);
      const count = Number(cat.expense_count ?? 0);
      const tax = Number(cat.total_tax ?? 0);
      const spend = Number(cat.total_amount ?? 0);
      const share = Number(cat.share_pct ?? 0);

      totalInvoices += count;
      totalTax += tax;
      totalSpend += spend;

      const hasValidId = cat.category_id !== null && cat.category_id !== undefined;
      const isSelected = hasValidId && String(cat.category_id) === activeCategoryId;
      const rowAttrs = hasValidId
        ? `data-analytics-cat-row="${escapeHtml(cat.category_id)}" tabindex="0" role="button" title="Toggle ${escapeHtml(
            cat.category_name
          )} filter" style="cursor: pointer;${
            isSelected ? " background: var(--primary-soft);" : ""
          }"`
        : "";

      return `
        <tr ${rowAttrs}>
          <td>
            <span class="category-chip" style="${
              isSelected ? "border-color: var(--primary); font-weight: 700;" : ""
            }">
              <span class="category-dot" style="background: ${color};"></span>
              <span>${escapeHtml(cat.category_name)}</span>
            </span>
          </td>
          <td class="num-col">${count}</td>
          <td class="num-col muted">${escapeHtml(formatCurrency(tax, activeCurrency))}</td>
          <td class="num-col" style="font-weight: 650;">${escapeHtml(
            formatCurrency(spend, activeCurrency)
          )}</td>
          <td class="num-col">
            <span class="badge ${isSelected ? "badge-primary" : "badge-neutral"}">${share.toFixed(
        1
      )}%</span>
          </td>
        </tr>
      `;
    })
    .join("");

  return `
    <div class="table-wrapper" style="margin-top: 14px; border-top: 1px solid var(--border); padding-top: 10px;">
      <table class="data-table">
        <thead>
          <tr>
            <th>Category</th>
            <th class="num-col">Invoices</th>
            <th class="num-col">Tax</th>
            <th class="num-col">Spend</th>
            <th class="num-col">Share</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
        <tfoot>
          <tr style="background: var(--surface-2); font-weight: 700;">
            <td>Total (${list.length})</td>
            <td class="num-col">${totalInvoices}</td>
            <td class="num-col">${escapeHtml(formatCurrency(totalTax, activeCurrency))}</td>
            <td class="num-col">${escapeHtml(formatCurrency(totalSpend, activeCurrency))}</td>
            <td class="num-col">100.0%</td>
          </tr>
        </tfoot>
      </table>
    </div>
  `;
}

function renderTaxCompositionDetailsHtml(taxSummary, activeCurrency) {
  const subtotal = Number(taxSummary?.subtotal ?? 0);
  const cgst = Number(taxSummary?.cgst_amount ?? 0);
  const sgst = Number(taxSummary?.sgst_amount ?? 0);
  const igst = Number(taxSummary?.igst_amount ?? 0);
  const otherTax = Number(taxSummary?.other_tax_amount ?? 0);
  const totalAmount = Number(taxSummary?.total_amount ?? 0);

  const items = [
    { label: "Subtotal", value: subtotal, color: "var(--primary)" },
    { label: "CGST", value: cgst, color: "var(--accent)" },
    { label: "SGST", value: sgst, color: "#06b6d4" },
    { label: "IGST", value: igst, color: "var(--warning)" },
    { label: "Other Tax", value: otherTax, color: "#8b5cf6" },
  ];

  const rowsHtml = items
    .map((item) => {
      const pct = totalAmount > 0 ? (item.value / totalAmount) * 100 : 0;
      return `
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 0.82rem; padding: 4px 0;">
          <div style="display: flex; align-items: center; gap: 8px;">
            <span class="category-dot" style="background: ${item.color};"></span>
            <span style="font-weight: 550;">${escapeHtml(item.label)}</span>
          </div>
          <div class="tabular-nums" style="display: flex; align-items: center; gap: 10px;">
            <span class="muted">${pct.toFixed(1)}%</span>
            <span style="font-weight: 650;">${escapeHtml(
              formatCurrency(item.value, activeCurrency)
            )}</span>
          </div>
        </div>
      `;
    })
    .join("");

  return `<div style="margin-top: 12px; border-top: 1px solid var(--border); padding-top: 10px;">${rowsHtml}</div>`;
}

async function handleGranularityChange(container, nextGranularity, activeCurrency) {
  if (!["daily", "weekly", "monthly"].includes(nextGranularity)) return;
  activeGranularity = nextGranularity;
  granularityPinnedByUser = true;

  container.querySelectorAll("[data-analytics-granularity]").forEach((btn) => {
    const isMatch = btn.getAttribute("data-analytics-granularity") === nextGranularity;
    btn.classList.toggle("active", isMatch);
    btn.setAttribute("aria-pressed", String(isMatch));
  });

  const trendSubtitle = container.querySelector("#analytics-trend-subtitle");
  if (trendSubtitle) {
    trendSubtitle.textContent = `${
      nextGranularity.charAt(0).toUpperCase() + nextGranularity.slice(1)
    } spend vs GST progression (${activeCurrency})`;
  }

  const trendSeq = ++activeTrendSeq;
  const { start_date, end_date } = resolveEffectiveRange();
  try {
    const points = await apiGet("/api/analytics/timeseries", {
      granularity: activeGranularity,
      start_date,
      end_date,
      currency: activeCurrency,
      category_id: activeCategoryId || undefined,
    });
    if (trendSeq !== activeTrendSeq || !container.isConnected) return;
    if (lastAnalyticsPayload) {
      lastAnalyticsPayload = {
        ...lastAnalyticsPayload,
        timeseries: Array.isArray(points) ? points : [],
      };
    }
    mountTrendChart(points, activeCurrency, getChartThemeTokens());
  } catch (err) {
    if (trendSeq !== activeTrendSeq) return;
    showToast(err.message || "Failed to update spending & tax trend.", "error");
  }
}

function bindAnalyticsEvents(container, activeCurrency) {
  container.querySelectorAll("[data-analytics-period]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextPeriod = btn.getAttribute("data-analytics-period");
      if (!nextPeriod || (nextPeriod === activePeriod && activePeriod !== "custom")) return;
      activePeriod = nextPeriod;
      customStartDate = "";
      customEndDate = "";
      if (!granularityPinnedByUser) {
        activeGranularity = resolveAutoGranularity(nextPeriod);
      }
      renderAnalytics(container);
    });
  });

  const applyCustomDates = () => {
    const startInput = container.querySelector("#analytics-start-date");
    const endInput = container.querySelector("#analytics-end-date");
    const nextStart = String(startInput?.value || "").trim();
    const nextEnd = String(endInput?.value || "").trim();
    if (nextStart && nextEnd && nextStart > nextEnd) {
      showToast("Start date cannot be after end date.", "warning");
      return;
    }
    activePeriod = "custom";
    customStartDate = nextStart;
    customEndDate = nextEnd;
    if (!granularityPinnedByUser) {
      activeGranularity = resolveAutoGranularity("custom", nextStart, nextEnd);
    }
    renderAnalytics(container);
  };

  container.querySelector("#analytics-start-date")?.addEventListener("change", applyCustomDates);
  container.querySelector("#analytics-end-date")?.addEventListener("change", applyCustomDates);

  container.querySelector("#analytics-currency-select")?.addEventListener("change", (event) => {
    const nextCurrency = String(event.target.value || "").trim().toUpperCase();
    if (!nextCurrency || nextCurrency === activeCurrency) return;
    setState({ activeCurrency: nextCurrency });
    renderAnalytics(container);
  });

  container.querySelector("#analytics-category-select")?.addEventListener("change", (event) => {
    const nextCat = String(event.target.value || "").trim();
    if (nextCat === activeCategoryId) return;
    activeCategoryId = nextCat;
    renderAnalytics(container);
  });

  container.querySelectorAll("[data-analytics-granularity]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextGranularity = btn.getAttribute("data-analytics-granularity");
      if (nextGranularity && nextGranularity !== activeGranularity) {
        handleGranularityChange(container, nextGranularity, activeCurrency);
      }
    });
  });

  container.querySelector("#analytics-reset-filters")?.addEventListener("click", () => {
    activePeriod = DEFAULT_PERIOD;
    customStartDate = "";
    customEndDate = "";
    activeCategoryId = "";
    activeGranularity = DEFAULT_GRANULARITY;
    granularityPinnedByUser = false;
    renderAnalytics(container);
  });

  container.querySelectorAll("[data-analytics-cat-row]").forEach((row) => {
    const toggleRow = () => {
      const catId = row.getAttribute("data-analytics-cat-row");
      if (!catId) return;
      activeCategoryId = activeCategoryId === catId ? "" : catId;
      renderAnalytics(container);
    };
    row.addEventListener("click", toggleRow);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggleRow();
      }
    });
  });
}

/**
 * Fetch spending analytics endpoints and render the full interactive Analytics view.
 * @param {HTMLElement | null} [containerEl]
 * @param {boolean} [retriedCurrency=false]
 */
export async function renderAnalytics(containerEl = null, retriedCurrency = false) {
  const container = containerEl || lastContainer || document.getElementById("view-analytics");
  if (!container) return;
  lastContainer = container;
  ensureThemeListener();

  resetUserSessionStateIfChanged();
  if (!state.user) {
    destroyAllCharts();
    lastAnalyticsPayload = null;
    container.innerHTML = "";
    return;
  }

  const renderSeq = ++activeRenderSeq;
  activeTrendSeq += 1;

  if (!container.querySelector("#analytics-toolbar")) {
    container.innerHTML = `
      <div class="card">
        <div class="card-body empty-state">
          <span class="spinner" aria-hidden="true"></span>
          <p class="muted" style="margin: 0;">Loading spending analytics...</p>
        </div>
      </div>
    `;
  }

  const range = resolveEffectiveRange();
  let activeCurrency =
    String(state.activeCurrency || state.user?.default_currency || "INR")
      .trim()
      .toUpperCase() || "INR";

  const scopedParams = {
    start_date: range.start_date,
    end_date: range.end_date,
    currency: activeCurrency,
    category_id: activeCategoryId || undefined,
  };

  const [
    currenciesRes,
    summaryRes,
    taxRes,
    timeseriesRes,
    categoriesRes,
    merchantsRes,
  ] = await Promise.allSettled([
    apiGet("/api/analytics/currencies"),
    apiGet("/api/analytics/summary", scopedParams),
    apiGet("/api/analytics/tax", scopedParams),
    apiGet("/api/analytics/timeseries", {
      ...scopedParams,
      granularity: activeGranularity,
    }),
    apiGet("/api/analytics/categories", {
      start_date: range.start_date,
      end_date: range.end_date,
      currency: activeCurrency,
    }),
    apiGet("/api/analytics/merchants", {
      ...scopedParams,
      limit: 8,
    }),
  ]);

  if (renderSeq !== activeRenderSeq || !container.isConnected || !state.user) {
    return;
  }

  const rawCurrencies =
    currenciesRes.status === "fulfilled" && Array.isArray(currenciesRes.value)
      ? currenciesRes.value.map((c) => String(c).trim().toUpperCase()).filter(Boolean)
      : [];
  const currencies = rawCurrencies.length > 0 ? rawCurrencies : [activeCurrency];

  if (!retriedCurrency && !currencies.includes(activeCurrency)) {
    activeCurrency = currencies[0];
    setState({ activeCurrency });
    return renderAnalytics(container, true);
  }

  const failedCalls = [
    summaryRes,
    taxRes,
    timeseriesRes,
    categoriesRes,
    merchantsRes,
  ].filter((r) => r.status === "rejected");
  if (failedCalls.length > 0) {
    const firstErr = failedCalls[0].reason;
    if (firstErr?.status !== 401) {
      showToast(firstErr?.message || "Some analytics metrics could not be loaded.", "error");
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
          subtotal: 0,
          cgst_amount: 0,
          sgst_amount: 0,
          igst_amount: 0,
          other_tax_amount: 0,
          total_tax: summary.total_tax ?? 0,
          total_amount: summary.total_spend ?? 0,
          effective_tax_rate_pct: 0,
          gst_invoice_count: 0,
          total_invoice_count: summary.expense_count ?? 0,
        };

  const timeseries =
    timeseriesRes.status === "fulfilled" && Array.isArray(timeseriesRes.value)
      ? timeseriesRes.value
      : [];
  const categories =
    categoriesRes.status === "fulfilled" && Array.isArray(categoriesRes.value)
      ? categoriesRes.value
      : [];
  const merchants =
    merchantsRes.status === "fulfilled" && Array.isArray(merchantsRes.value)
      ? merchantsRes.value
      : [];

  const categoryOptions = getCategoryOptionsList(categories);
  const selectedCategoryObj = activeCategoryId
    ? categoryOptions.find((c) => String(c.id) === activeCategoryId)
    : null;
  const activeCategoryName = selectedCategoryObj?.name || "";

  const hasActiveCustomFilters =
    activePeriod !== DEFAULT_PERIOD ||
    activeCategoryId !== "" ||
    activeGranularity !== DEFAULT_GRANULARITY;

  const granularityLabel =
    activeGranularity.charAt(0).toUpperCase() + activeGranularity.slice(1);

  destroyAllCharts();

  container.innerHTML = `
    ${renderFilterToolbarHtml({
      activeCurrency,
      currencies,
      categoryOptions,
      range,
      hasActiveCustomFilters,
    })}

    ${renderSummaryMetricsHtml({
      summary,
      taxSummary,
      activeCurrency,
    })}

    <div class="charts-grid">
      <section class="card" style="min-width: 0;" aria-label="Spending and tax trend">
        <div class="card-header">
          <div>
            <h2 class="card-title">Spending &amp; Tax Trend</h2>
            <p id="analytics-trend-subtitle" class="card-subtitle">${escapeHtml(
              granularityLabel
            )} spend vs GST progression (${escapeHtml(activeCurrency)})${
    activeCategoryName ? ` &bull; ${escapeHtml(activeCategoryName)}` : ""
  }</p>
          </div>
        </div>
        <div class="card-body">
          <div id="analytics-trend-chart-wrap" class="chart-wrap">
            <canvas id="analytics-trend-chart" aria-label="Spending and tax trend chart"></canvas>
          </div>
        </div>
      </section>

      <section class="card" style="min-width: 0;" aria-label="GST and tax composition">
        <div class="card-header">
          <div>
            <h2 class="card-title">GST &amp; Tax Composition</h2>
            <p class="card-subtitle">Subtotal vs CGST / SGST / IGST / Other Tax (${escapeHtml(
              activeCurrency
            )})</p>
          </div>
          <span class="badge badge-neutral tabular-nums">${Number(
            taxSummary.effective_tax_rate_pct ?? 0
          ).toFixed(1)}% eff.</span>
        </div>
        <div class="card-body">
          <div id="analytics-tax-chart-wrap" class="chart-wrap" style="height: 220px;">
            <canvas id="analytics-tax-chart" aria-label="GST and tax composition stacked bar chart"></canvas>
          </div>
          ${renderTaxCompositionDetailsHtml(taxSummary, activeCurrency)}
        </div>
      </section>
    </div>

    <div class="cards-grid-2">
      <section class="card" style="min-width: 0;" aria-label="Category share">
        <div class="card-header">
          <div>
            <h2 class="card-title">Category Share</h2>
            <p class="card-subtitle">${categories.length} ${
    categories.length === 1 ? "category" : "categories"
  } (${escapeHtml(activeCurrency)})${
    activeCategoryName
      ? ` &bull; Highlighting ${escapeHtml(activeCategoryName)}`
      : " &bull; Click slice or row to filter"
  }</p>
          </div>
        </div>
        <div class="card-body">
          <div id="analytics-category-chart-wrap" class="chart-wrap" style="height: 220px;">
            <canvas id="analytics-category-chart" aria-label="Category share doughnut chart"></canvas>
          </div>
          ${renderCategoryShareTableHtml(categories, activeCurrency)}
        </div>
      </section>

      <section class="card" style="min-width: 0;" aria-label="Top merchants">
        <div class="card-header">
          <div>
            <h2 class="card-title">Top Merchants</h2>
            <p class="card-subtitle">Top ${merchants.length || 0} vendors by spend (${escapeHtml(
    activeCurrency
  )})${activeCategoryName ? ` &bull; ${escapeHtml(activeCategoryName)}` : ""}</p>
          </div>
        </div>
        <div class="card-body">
          <div id="analytics-merchants-chart-wrap" class="chart-wrap" style="height: 320px;">
            <canvas id="analytics-merchants-chart" aria-label="Top merchants horizontal bar chart"></canvas>
          </div>
        </div>
      </section>
    </div>
  `;

  lastAnalyticsPayload = {
    timeseries,
    categories,
    merchants,
    taxSummary,
    activeCurrency,
  };

  bindAnalyticsEvents(container, activeCurrency);
  mountAllCharts(lastAnalyticsPayload, container);
  attachSpotlightCards(container);
  container.querySelectorAll(".segmented-control").forEach((bar) => {
    if (bar.querySelector(".pill-btn")) {
      initSlidingPillTabs(bar, ".pill-btn");
    }
  });
}
