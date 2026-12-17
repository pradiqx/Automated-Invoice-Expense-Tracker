/**
 * Application shell controller: routing, bootstrap, theme, notifications, modals, and toasts.
 */

import { apiGet, apiPost, clearToken, getToken } from "./api.js";
import { initAuth, showAppShell, showAuthScreen } from "./auth.js";
import { renderDashboard } from "./dashboard.js";
import { renderReviewQueue } from "./review.js";
import { initScanner, renderScanner } from "./scanner.js";
import { escapeHtml, formatDate, setState, state, subscribe } from "./state.js";

const THEME_STORAGE_KEY = "iet_theme";

const VIEW_META = {
  dashboard: { title: "Dashboard" },
  scan: { title: "Scan & Review Invoices" },
  expenses: { title: "Expenses Ledger" },
  analytics: { title: "Spending Analytics" },
  budgets: { title: "Budgets & Alerts" },
};

const PHASE5_VIEWS = {
  expenses: { path: "./expenses.js", exportName: "renderExpenses", label: "Expenses Ledger" },
  analytics: { path: "./analytics.js", exportName: "renderAnalytics", label: "Spending Analytics" },
  budgets: { path: "./budgets.js", exportName: "renderBudgets", label: "Budgets & Alerts" },
};

let scannerInitialized = false;
let modalKeyHandler = null;

function $(id) {
  return document.getElementById(id);
}

/**
 * Display a non-blocking toast notification inside #toast-container.
 * @param {string} message
 * @param {"info"|"success"|"warning"|"error"} [type="info"]
 */
export function showToast(message, type = "info") {
  const container = $("toast-container");
  if (!container || !message) return;

  const normalizedType = ["info", "success", "warning", "error", "danger"].includes(type)
    ? type
    : "info";
  const toast = document.createElement("div");
  toast.className = `toast toast-${normalizedType}`;
  toast.setAttribute("role", normalizedType === "error" || normalizedType === "danger" ? "alert" : "status");

  toast.innerHTML = `
    <span class="toast-message">${escapeHtml(message)}</span>
    <button type="button" class="btn btn-ghost btn-xs" aria-label="Dismiss notification">&times;</button>
  `;

  const removeToast = () => {
    if (!toast.isConnected) return;
    toast.classList.add("toast-exit");
    setTimeout(() => toast.remove(), 190);
  };

  toast.querySelector("button")?.addEventListener("click", removeToast);
  container.appendChild(toast);

  const durationMs = normalizedType === "error" || normalizedType === "danger" ? 5500 : 3800;
  setTimeout(removeToast, durationMs);
}

/**
 * Open the shared accessible modal inside #modal-root.
 * @param {string} title
 * @param {string} html
 * @param {(modalEl: HTMLElement, closeFn: () => void) => void} [onMount]
 */
export function openModal(title, html, onMount) {
  const root = $("modal-root");
  if (!root) return;

  closeModal();

  root.innerHTML = `
    <div class="modal-backdrop" data-modal-backdrop>
      <div class="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="modal-dialog-title">
        <div class="modal-header">
          <h3 id="modal-dialog-title" class="modal-title">${escapeHtml(title)}</h3>
          <button type="button" class="icon-btn" data-modal-close aria-label="Close modal">&times;</button>
        </div>
        <div class="modal-body">${html || ""}</div>
      </div>
    </div>
  `;
  root.classList.remove("hidden");
  root.setAttribute("aria-hidden", "false");

  const backdrop = root.querySelector("[data-modal-backdrop]");
  const dialog = root.querySelector(".modal-dialog");

  root.querySelectorAll("[data-modal-close]").forEach((btn) => {
    btn.addEventListener("click", closeModal);
  });

  backdrop?.addEventListener("click", (event) => {
    if (event.target === backdrop) {
      closeModal();
    }
  });

  modalKeyHandler = (event) => {
    if (event.key === "Escape") {
      closeModal();
    }
  };
  document.addEventListener("keydown", modalKeyHandler);

  if (typeof onMount === "function" && dialog) {
    onMount(dialog, closeModal);
  }
}

/**
 * Close and clean up the active modal in #modal-root.
 */
export function closeModal() {
  const root = $("modal-root");
  if (modalKeyHandler) {
    document.removeEventListener("keydown", modalKeyHandler);
    modalKeyHandler = null;
  }
  if (!root) return;
  root.innerHTML = "";
  root.classList.add("hidden");
  root.setAttribute("aria-hidden", "true");
}

function applyTheme(theme) {
  const resolved = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = resolved;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, resolved);
  } catch {
    // Ignore storage errors
  }

  const toggleBtn = $("btn-theme-toggle");
  if (toggleBtn) {
    toggleBtn.setAttribute("aria-pressed", String(resolved === "dark"));
    toggleBtn.setAttribute(
      "title",
      resolved === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme"
    );
  }
}

function syncBadges() {
  const queueCount = Array.isArray(state.reviewQueue) ? state.reviewQueue.length : 0;
  const queueBadge = $("nav-queue-badge");
  if (queueBadge) {
    queueBadge.textContent = String(queueCount);
    queueBadge.classList.toggle("hidden", queueCount === 0);
  }

  const alertCount = Number(state.unreadAlertsCount || 0);
  const badgeText = alertCount > 99 ? "99+" : String(alertCount);
  for (const id of ["unread-alerts-badge", "nav-alerts-badge"]) {
    const badge = $(id);
    if (!badge) continue;
    badge.textContent = badgeText;
    badge.classList.toggle("hidden", alertCount <= 0);
  }
}

function renderNotificationsPopover() {
  const popover = $("notifications-popover");
  if (!popover) return;

  const alerts = Array.isArray(state.alerts) ? state.alerts : [];
  const hasAlerts = alerts.length > 0;

  const itemsHtml = hasAlerts
    ? alerts
        .map((alert) => {
          const isExceeded = String(alert.level || "").toLowerCase() === "exceeded";
          const levelClass = isExceeded ? "badge-danger" : "badge-warning";
          const levelLabel = isExceeded ? "Exceeded" : "Warning";
          return `
            <div class="notif-item ${alert.is_read ? "" : "unread"}" data-alert-id="${escapeHtml(alert.id)}">
              <div class="notif-item-title">
                <span>${escapeHtml(alert.title)}</span>
                <span class="badge ${levelClass}">${levelLabel}</span>
              </div>
              <p class="notif-item-msg">${escapeHtml(alert.message)}</p>
              <div class="toolbar-group" style="justify-content: space-between; margin-top: 4px;">
                <span class="muted" style="font-size: 0.75rem;">${escapeHtml(formatDate(alert.created_at))}</span>
                <div class="toolbar-group">
                  <button type="button" class="btn btn-ghost btn-xs" data-alert-goto-budgets>View Budgets</button>
                  <button type="button" class="btn btn-secondary btn-xs" data-mark-read="${escapeHtml(alert.id)}">Mark Read</button>
                </div>
              </div>
            </div>
          `;
        })
        .join("")
    : `<div class="notif-empty">All caught up — no unread budget alerts.</div>`;

  popover.innerHTML = `
    <div class="notif-header">
      <h3>Budget Alerts</h3>
      <button type="button" class="btn btn-ghost btn-xs" id="btn-mark-all-alerts-read" ${
        hasAlerts ? "" : "disabled"
      }>Mark All Read</button>
    </div>
    <div class="notif-list">${itemsHtml}</div>
  `;

  popover.querySelector("#btn-mark-all-alerts-read")?.addEventListener("click", async () => {
    try {
      await apiPost("/api/alerts/read-all");
      await refreshAlertsBadge();
      showToast("All alerts marked as read.", "success");
    } catch (err) {
      showToast(err.message || "Failed to update alerts.", "error");
    }
  });

  popover.querySelectorAll("[data-mark-read]").forEach((btn) => {
    btn.addEventListener("click", async (event) => {
      event.stopPropagation();
      const alertId = btn.getAttribute("data-mark-read");
      if (!alertId) return;
      try {
        await apiPost(`/api/alerts/${encodeURIComponent(alertId)}/read`);
        await refreshAlertsBadge();
      } catch (err) {
        showToast(err.message || "Failed to mark alert as read.", "error");
      }
    });
  });

  popover.querySelectorAll("[data-alert-goto-budgets]").forEach((btn) => {
    btn.addEventListener("click", () => {
      popover.classList.add("hidden");
      $("btn-notifications")?.setAttribute("aria-expanded", "false");
      navigateTo("budgets");
    });
  });
}

/**
 * Refresh unread alerts count and unread alert list from the backend.
 * @returns {Promise<number>}
 */
export async function refreshAlertsBadge() {
  if (!getToken()) {
    setState({ unreadAlertsCount: 0, alerts: [] });
    return 0;
  }

  const [countRes, alertsRes] = await Promise.all([
    apiGet("/api/alerts/unread-count").catch(() => ({ unread_count: 0 })),
    apiGet("/api/alerts", { unread_only: true, limit: 20 }).catch(() => []),
  ]);

  const unreadCount = Number(
    countRes?.unread_count ?? (Array.isArray(alertsRes) ? alertsRes.length : 0)
  );
  const alerts = Array.isArray(alertsRes) ? alertsRes : [];

  setState({ unreadAlertsCount: unreadCount, alerts });

  const popover = $("notifications-popover");
  if (popover && !popover.classList.contains("hidden")) {
    renderNotificationsPopover();
  }
  return unreadCount;
}

/**
 * Load user profile label, categories, alerts, and initialize scanner after login.
 */
export async function refreshUserBootstrap() {
  const userNameLabel = $("user-name-label");
  if (userNameLabel && state.user) {
    userNameLabel.textContent = state.user.full_name || state.user.email || "Account";
  }

  const [categories] = await Promise.all([
    apiGet("/api/categories/").catch(() => []),
    refreshAlertsBadge(),
  ]);

  if (Array.isArray(categories)) {
    setState({ categories });
  }

  if (!scannerInitialized) {
    scannerInitialized = true;
    initScanner();
  }

  syncBadges();
}

function renderPhase5Fallback(container, label) {
  if (!container) return;
  container.innerHTML = `
    <div class="card">
      <div class="card-body empty-state">
        <h3 style="margin-bottom: 4px;">${escapeHtml(label)}</h3>
        <p class="muted" style="max-width: 460px; margin-bottom: 8px;">
          This module activates automatically as soon as its Phase 5 script is added.
          You can scan invoices or review spending metrics on the Dashboard right now.
        </p>
        <div class="toolbar-group">
          <button type="button" class="btn btn-primary" data-fallback-nav="scan">Scan Invoice</button>
          <button type="button" class="btn btn-secondary" data-fallback-nav="dashboard">Back to Dashboard</button>
        </div>
      </div>
    </div>
  `;
  container.querySelectorAll("[data-fallback-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateTo(btn.getAttribute("data-fallback-nav") || "dashboard");
    });
  });
}

async function loadPhase5View(viewName, container) {
  const cfg = PHASE5_VIEWS[viewName];
  if (!cfg || !container) return;

  let mod = null;
  try {
    mod = await import(cfg.path);
  } catch {
    renderPhase5Fallback(container, cfg.label);
    return;
  }

  const renderFn = mod?.[cfg.exportName] || mod?.default;
  if (typeof renderFn !== "function") {
    renderPhase5Fallback(container, cfg.label);
    return;
  }

  await renderFn(container);
}

/**
 * Navigate to a top-level view section and render its content.
 * @param {"dashboard"|"scan"|"expenses"|"analytics"|"budgets"} viewName
 */
export async function navigateTo(viewName) {
  const targetView = Object.prototype.hasOwnProperty.call(VIEW_META, viewName)
    ? viewName
    : "dashboard";

  setState({ activeView: targetView });

  const pageTitle = $("page-title");
  if (pageTitle) {
    pageTitle.textContent = VIEW_META[targetView].title;
  }

  const popover = $("notifications-popover");
  if (popover && !popover.classList.contains("hidden")) {
    popover.classList.add("hidden");
    $("btn-notifications")?.setAttribute("aria-expanded", "false");
  }

  document.querySelectorAll(".view-section").forEach((section) => {
    section.classList.toggle("hidden", section.id !== `view-${targetView}`);
  });

  document.querySelectorAll("[data-view]").forEach((navBtn) => {
    const isMatch = navBtn.getAttribute("data-view") === targetView;
    navBtn.classList.toggle("active", isMatch);
    if (isMatch) {
      navBtn.setAttribute("aria-current", "page");
    } else {
      navBtn.removeAttribute("aria-current");
    }
  });

  try {
    if (targetView === "dashboard") {
      await renderDashboard();
    } else if (targetView === "scan") {
      await renderScanner();
      const reviewPanel = $("review-panel");
      if (reviewPanel && !reviewPanel.classList.contains("hidden") && state.reviewQueue.length > 0) {
        await renderReviewQueue();
      }
    } else {
      const sectionEl = $(`view-${targetView}`);
      await loadPhase5View(targetView, sectionEl);
    }
  } catch (err) {
    console.error(`Error rendering view '${targetView}':`, err);
    showToast(err.message || `Failed to load ${VIEW_META[targetView].title}.`, "error");
  }
}

function bindShellEvents() {
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const view = btn.getAttribute("data-view");
      if (view) {
        navigateTo(view);
      }
    });
  });

  $("btn-quick-scan")?.addEventListener("click", () => {
    navigateTo("scan");
  });

  $("btn-theme-toggle")?.addEventListener("click", async () => {
    const nextTheme = state.theme === "dark" ? "light" : "dark";
    applyTheme(nextTheme);
    setState({ theme: nextTheme });
    window.dispatchEvent(new CustomEvent("theme:changed", { detail: { theme: nextTheme } }));

    if (state.user && state.activeView === "dashboard") {
      try {
        await renderDashboard();
      } catch (err) {
        console.error("Failed to refresh dashboard theme:", err);
      }
    }
  });

  const bellBtn = $("btn-notifications");
  const popover = $("notifications-popover");
  bellBtn?.addEventListener("click", async (event) => {
    event.stopPropagation();
    if (!popover) return;
    const willOpen = popover.classList.contains("hidden");
    popover.classList.toggle("hidden", !willOpen);
    bellBtn.setAttribute("aria-expanded", String(willOpen));
    if (willOpen) {
      renderNotificationsPopover();
      await refreshAlertsBadge();
      renderNotificationsPopover();
    }
  });

  document.addEventListener("click", (event) => {
    if (!popover || popover.classList.contains("hidden")) return;
    const target = event.target;
    if (target instanceof Node && !popover.contains(target) && !bellBtn?.contains(target)) {
      popover.classList.add("hidden");
      bellBtn?.setAttribute("aria-expanded", "false");
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && popover && !popover.classList.contains("hidden")) {
      popover.classList.add("hidden");
      bellBtn?.setAttribute("aria-expanded", "false");
    }
  });
}

async function handleAuthenticated() {
  await refreshUserBootstrap();
  const hashView = window.location.hash.replace(/^#/, "").trim();
  const initialView = Object.prototype.hasOwnProperty.call(VIEW_META, hashView)
    ? hashView
    : "dashboard";
  await navigateTo(initialView);
}

async function bootstrapApplication() {
  applyTheme(state.theme);
  subscribe(syncBadges);
  bindShellEvents();
  initAuth(handleAuthenticated);

  const token = getToken();
  if (!token) {
    showAuthScreen();
    return;
  }

  try {
    const user = await apiGet("/api/auth/me");
    setState({
      user,
      activeCurrency: user?.default_currency || "INR",
    });
    showAppShell();
    await handleAuthenticated();
  } catch {
    clearToken();
    setState({ user: null });
    showAuthScreen();
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootstrapApplication);
} else {
  bootstrapApplication();
}
