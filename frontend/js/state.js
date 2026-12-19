/**
 * Minimal global state store and formatting helpers.
 */

const THEME_STORAGE_KEY = "iet_theme";

function getInitialTheme() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Ignore storage errors
  }
  return "light";
}

export const state = {
  user: null,
  categories: [],
  alerts: [],
  unreadAlertsCount: 0,
  reviewQueue: [],
  reviewIndex: 0,
  activeView: "dashboard",
  theme: getInitialTheme(),
  activeCurrency: "INR",
};

const listeners = new Set();

export function subscribe(fn) {
  if (typeof fn !== "function") return () => {};
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setState(patchOrFn) {
  const patch = typeof patchOrFn === "function" ? patchOrFn(state) : patchOrFn;
  if (!patch || typeof patch !== "object") return state;
  const prev = { ...state };
  Object.assign(state, patch);
  for (const fn of [...listeners]) {
    try {
      fn(state, prev, patch);
    } catch (err) {
      console.error("State listener error:", err);
    }
  }
  return state;
}

const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str).replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);
}

const LOCALES = { INR: "en-IN", USD: "en-US", EUR: "en-IE", GBP: "en-GB" };

export function formatCurrency(amount, currency = "INR") {
  const n = Number(amount);
  const val = Number.isFinite(n) ? n : 0;
  const code = String(currency || "INR").trim().toUpperCase() || "INR";
  try {
    return new Intl.NumberFormat(LOCALES[code] || "en-US", {
      style: "currency",
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(val);
  } catch {
    return `${code} ${val.toFixed(2)}`;
  }
}

const DATE_FMT = new Intl.DateTimeFormat("en-IN", {
  day: "2-digit",
  month: "short",
  year: "numeric",
});

export function formatDate(iso) {
  if (!iso) return "";
  if (iso instanceof Date) return Number.isNaN(iso.getTime()) ? "" : DATE_FMT.format(iso);
  const text = String(iso).trim();
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (!Number.isNaN(d.getTime())) return DATE_FMT.format(d);
  }
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? text : DATE_FMT.format(d);
}

export function currentMonthKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

export function getCategoryById(id) {
  if (id === null || id === undefined || id === "") return null;
  const target = Number(id);
  if (!Number.isFinite(target)) return null;
  return state.categories.find((c) => Number(c.id) === target) || null;
}
