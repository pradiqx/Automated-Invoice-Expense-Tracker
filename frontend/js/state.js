/**
 * Reactive global application store and shared formatting/lookup helpers.
 */

const THEME_STORAGE_KEY = "iet_theme";
const SIDEBAR_STORAGE_KEY = "iet_sidebar_collapsed";

function getInitialTheme() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "dark" || saved === "light") {
      return saved;
    }
  } catch {
    // Ignore storage read errors
  }
  return "dark";
}

function getInitialSidebarCollapsed() {
  try {
    return localStorage.getItem(SIDEBAR_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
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
  sidebarCollapsed: getInitialSidebarCollapsed(),
  activeCurrency: "INR",
};

const listeners = new Set();

/**
 * Subscribe to global state updates.
 * @param {(state: typeof state, prevState: typeof state, patch: Record<string, any>) => void} fn
 * @returns {() => void} Unsubscribe callback
 */
export function subscribe(fn) {
  if (typeof fn !== "function") {
    return () => {};
  }
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/**
 * Shallow-merge a patch object (or updater function) into global state and notify subscribers.
 * @param {Record<string, any> | ((current: typeof state) => Record<string, any>)} patchOrFn
 * @returns {typeof state}
 */
export function setState(patchOrFn) {
  const patch = typeof patchOrFn === "function" ? patchOrFn(state) : patchOrFn;
  if (!patch || typeof patch !== "object") {
    return state;
  }

  const prevState = { ...state };
  Object.assign(state, patch);

  for (const listener of [...listeners]) {
    try {
      listener(state, prevState, patch);
    } catch (err) {
      console.error("State subscriber error:", err);
    }
  }
  return state;
}

const HTML_ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * Escape untrusted text before interpolating into HTML strings.
 * @param {unknown} str
 * @returns {string}
 */
export function escapeHtml(str) {
  if (str === null || str === undefined) {
    return "";
  }
  return String(str).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

const CURRENCY_LOCALE_MAP = {
  INR: "en-IN",
  USD: "en-US",
  EUR: "en-IE",
  GBP: "en-GB",
};

/**
 * Format a numeric monetary value using locale-appropriate currency formatting.
 * @param {number|string|null|undefined} amount
 * @param {string} [currency="INR"]
 * @returns {string}
 */
export function formatCurrency(amount, currency = "INR") {
  const numeric = Number(amount);
  const safeValue = Number.isFinite(numeric) ? numeric : 0;
  const code = String(currency || "INR").trim().toUpperCase() || "INR";
  const locale = CURRENCY_LOCALE_MAP[code] || "en-US";

  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(safeValue);
  } catch {
    return `${code} ${safeValue.toFixed(2)}`;
  }
}

const DATE_FORMATTER = new Intl.DateTimeFormat("en-IN", {
  day: "2-digit",
  month: "short",
  year: "numeric",
});

/**
 * Format an ISO date (YYYY-MM-DD) or ISO timestamp cleanly without timezone day-shift.
 * @param {string|Date|null|undefined} iso
 * @returns {string}
 */
export function formatDate(iso) {
  if (iso === null || iso === undefined || iso === "") {
    return "";
  }

  if (iso instanceof Date) {
    return Number.isNaN(iso.getTime()) ? "" : DATE_FORMATTER.format(iso);
  }

  const text = String(iso).trim();
  if (!text) {
    return "";
  }

  const dateOnlyMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const localDate = new Date(year, month - 1, day);
    if (!Number.isNaN(localDate.getTime())) {
      return DATE_FORMATTER.format(localDate);
    }
  }

  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) {
    return text;
  }
  return DATE_FORMATTER.format(parsed);
}

/**
 * Return the local current month key in YYYY-MM format.
 * @returns {string}
 */
export function currentMonthKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

/**
 * Look up a category object from state.categories by numeric ID.
 * @param {number|string|null|undefined} id
 * @returns {Record<string, any> | null}
 */
export function getCategoryById(id) {
  if (id === null || id === undefined || id === "") {
    return null;
  }
  const targetId = Number(id);
  if (!Number.isFinite(targetId)) {
    return null;
  }
  return state.categories.find((cat) => Number(cat.id) === targetId) || null;
}
