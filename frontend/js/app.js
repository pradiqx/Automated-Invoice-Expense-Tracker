/**
 * Application shell controller: routing, collapsible rail, frosted topbar,
 * ⌘K command palette, global drag-drop, slide-over/bottom-sheet drawer,
 * Undo glass toasts, theme & sound cue toggles.
 */

import { apiGet, apiPost, clearToken, getToken } from "./api.js";
import { initAuth, showAppShell, showAuthScreen } from "./auth.js";
import { initCommandPalette } from "./command_palette.js";
import { renderDashboard } from "./dashboard.js";
import { initGlobalDrop } from "./global_drop.js";
import { renderReviewQueue } from "./review.js";
import { ingestExternalFiles, initScanner, renderScanner } from "./scanner.js";
import { isSoundEnabled, playChime, toggleSound } from "./sound_haptics.js";
import { escapeHtml, formatDate, setState, state, subscribe } from "./state.js";
import { attachSpotlightCards } from "./ui_fx.js";

const THEME_STORAGE_KEY = "iet_theme";
const SIDEBAR_STORAGE_KEY = "iet_sidebar_collapsed";

const VIEW_META = {
  dashboard: { title: "Dashboard" },
  scan: { title: "Scan & Review" },
  expenses: { title: "Expenses" },
  analytics: { title: "Analytics" },
  budgets: { title: "Budgets & Alerts" },
};

const PHASE5_VIEWS = {
  expenses: { path: "./expenses.js", exportName: "renderExpenses", label: "Expenses Ledger" },
  analytics: { path: "./analytics.js", exportName: "renderAnalytics", label: "Spending Analytics" },
  budgets: { path: "./budgets.js", exportName: "renderBudgets", label: "Budgets & Alerts" },
};

let scannerInitialized = false;
let modalKeyHandler = null;
let drawerKeyHandler = null;
let drawerCloseCallback = null;

function $(id) {
  return document.getElementById(id);
}

/**
 * Display a zero-overlap top-right frosted glass toast notification.
 * Supports optional `{ undoLabel, onUndo, durationMs }` for deferred undo-delete.
 * @param {string} message
 * @param {"info"|"success"|"warning"|"error"|"danger"|{ type?: string, undoLabel?: string, onUndo?: () => void, durationMs?: number }} [typeOrOpts="info"]
 * @returns {{ dismiss: () => void }}
 */
export function showToast(message, typeOrOpts = "info") {
  const container = $("toast-container");
  if (!container || !message) {
    return { dismiss: () => {} };
  }

  const opts = typeof typeOrOpts === "string" ? { type: typeOrOpts } : typeOrOpts || {};
  const rawType = opts.type || "info";
  const normalizedType = ["info", "success", "warning", "error", "danger"].includes(rawType)
    ? rawType
    : "info";

  const hasUndo = typeof opts.onUndo === "function" && Boolean(opts.undoLabel);
  const durationMs = opts.durationMs || (hasUndo ? 5000 : normalizedType === "error" || normalizedType === "danger" ? 5500 : 3400);

  const toast = document.createElement("div");
  toast.className = `toast toast-${normalizedType}`;
  toast.setAttribute(
    "role",
    normalizedType === "error" || normalizedType === "danger" ? "alert" : "status"
  );

  const messageSpan = document.createElement("span");
  messageSpan.className = "toast-message";
  messageSpan.textContent = String(message);
  toast.appendChild(messageSpan);

  let dismissed = false;
  let remainingMs = durationMs;
  let timerStartedAt = Date.now();
  let timer = null;

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    clearTimeout(timer);
    if (!toast.isConnected) return;
    toast.classList.add("toast-exit");
    setTimeout(() => toast.remove(), 190);
  };

  if (hasUndo) {
    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "btn btn-accent btn-xs pressable";
    undoBtn.textContent = opts.undoLabel;
    undoBtn.addEventListener("click", () => {
      clearTimeout(timer);
      playChime("undo");
      opts.onUndo();
      dismiss();
    });
    toast.appendChild(undoBtn);

    const bar = document.createElement("div");
    bar.className = "undo-bar";
    bar.style.animationDuration = `${durationMs}ms`;
    toast.appendChild(bar);
  } else {
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn btn-ghost btn-xs";
    closeBtn.setAttribute("aria-label", "Dismiss notification");
    closeBtn.innerHTML = "&times;";
    closeBtn.addEventListener("click", dismiss);
    toast.appendChild(closeBtn);
  }

  const startTimer = (ms) => {
    timerStartedAt = Date.now();
    timer = setTimeout(() => {
      opts.onExpire?.();
      dismiss();
    }, Math.max(0, ms));
  };

  toast.addEventListener("mouseenter", () => {
    if (dismissed) return;
    clearTimeout(timer);
    remainingMs = Math.max(250, remainingMs - (Date.now() - timerStartedAt));
  });

  toast.addEventListener("mouseleave", () => {
    if (dismissed) return;
    startTimer(remainingMs);
  });

  // Keep top-right toast stack calm (max 2 existing non-undo toasts)
  const existing = [...container.querySelectorAll(".toast:not(.toast-exit)")];
  for (const el of existing) {
    if (container.querySelectorAll(".toast:not(.toast-exit)").length < 2) break;
    if (!el.querySelector(".undo-bar")) {
      el.remove();
    }
  }

  container.appendChild(toast);
  startTimer(durationMs);

  return { dismiss };
}

/**
 * Open the shared accessible modal inside #modal-root.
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
    if (event.target === backdrop) closeModal();
  });

  modalKeyHandler = (event) => {
    if (event.key === "Escape") closeModal();
  };
  document.addEventListener("keydown", modalKeyHandler);

  if (typeof onMount === "function" && dialog) {
    onMount(dialog, closeModal);
  }
}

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

/**
 * Open a slide-over inspector drawer on desktop (bottom-sheet on mobile <640px).
 * Supports optional ↑/↓ keyboard navigation callbacks (`onPrev`, `onNext`).
 */
export function openDrawer({
  title = "",
  subtitle = "",
  bodyHtml = "",
  footerHtml = "",
  onPrev = null,
  onNext = null,
  onClose = null,
  onMount = null,
} = {}) {
  const root = $("drawer-root");
  if (!root) return;

  closeDrawer();
  drawerCloseCallback = typeof onClose === "function" ? onClose : null;

  const navBtns =
    onPrev || onNext
      ? `
        <button type="button" class="icon-btn icon-btn-subtle" data-drawer-prev ${onPrev ? "" : "disabled"} aria-label="Previous invoice" title="Previous (↑)">&#8593;</button>
        <button type="button" class="icon-btn icon-btn-subtle" data-drawer-next ${onNext ? "" : "disabled"} aria-label="Next invoice" title="Next (↓)">&#8595;</button>
      `
      : "";

  root.innerHTML = `
    <div class="drawer-backdrop" data-drawer-backdrop>
      <div class="drawer-panel" role="dialog" aria-modal="true" aria-labelledby="drawer-dialog-title">
        <div class="drawer-grabber" aria-hidden="true"></div>
        <div class="drawer-header">
          <div style="min-width:0;">
            <h3 id="drawer-dialog-title" class="drawer-title">${escapeHtml(title)}</h3>
            ${subtitle ? `<div class="drawer-subtitle">${subtitle}</div>` : ""}
          </div>
          <div class="toolbar-group" style="gap:4px; flex-shrink:0;">
            ${navBtns}
            <button type="button" class="icon-btn" data-drawer-close aria-label="Close inspector">&times;</button>
          </div>
        </div>
        <div class="drawer-body">${bodyHtml}</div>
        ${footerHtml ? `<div class="drawer-footer">${footerHtml}</div>` : ""}
      </div>
    </div>
  `;
  root.classList.remove("hidden");
  root.setAttribute("aria-hidden", "false");

  const panel = root.querySelector(".drawer-panel");
  const backdrop = root.querySelector("[data-drawer-backdrop]");

  root.querySelectorAll("[data-drawer-close]").forEach((btn) => {
    btn.addEventListener("click", closeDrawer);
  });
  root.querySelector("[data-drawer-prev]")?.addEventListener("click", () => onPrev?.());
  root.querySelector("[data-drawer-next]")?.addEventListener("click", () => onNext?.());

  backdrop?.addEventListener("click", (event) => {
    if (event.target === backdrop) closeDrawer();
  });

  drawerKeyHandler = (event) => {
    const tag = (event.target?.tagName || "").toLowerCase();
    if (event.key === "Escape") {
      event.preventDefault();
      closeDrawer();
    } else if (tag !== "input" && tag !== "textarea" && tag !== "select") {
      if (event.key === "ArrowUp" && onPrev) {
        event.preventDefault();
        onPrev();
      } else if (event.key === "ArrowDown" && onNext) {
        event.preventDefault();
        onNext();
      }
    }
  };
  document.addEventListener("keydown", drawerKeyHandler);

  if (typeof onMount === "function" && panel) {
    onMount(panel, closeDrawer);
  }
}

export function closeDrawer() {
  const root = $("drawer-root");
  if (drawerKeyHandler) {
    document.removeEventListener("keydown", drawerKeyHandler);
    drawerKeyHandler = null;
  }
  const cb = drawerCloseCallback;
  drawerCloseCallback = null;
  if (root) {
    root.innerHTML = "";
    root.classList.add("hidden");
    root.setAttribute("aria-hidden", "true");
  }
  if (cb) {
    try {
      cb();
    } catch {
      // Ignore cleanup callback errors
    }
  }
}

function applyTheme(theme) {
  const resolved = theme === "light" ? "light" : "dark";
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
      resolved === "dark" ? "Switch to Porcelain Light Theme" : "Switch to Obsidian Dark Theme"
    );
  }
}

function applySidebarCollapsed(collapsed) {
  const flag = Boolean(collapsed);
  document.documentElement.dataset.sidebarCollapsed = flag ? "true" : "false";
  try {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, String(flag));
  } catch {
    // Ignore storage errors
  }
  const toggleBtn = $("btn-sidebar-toggle");
  if (toggleBtn) {
    toggleBtn.setAttribute("aria-expanded", String(!flag));
  }
}

function syncSoundButton() {
  const on = isSoundEnabled();
  const btn = $("btn-sound-toggle");
  if (!btn) return;
  btn.setAttribute("aria-pressed", String(on));
  btn.setAttribute(
    "title",
    on ? "UI sound cues active (click to mute)" : "Sound cues muted (click to enable)"
  );
}

async function handleToggleTheme() {
  const nextTheme = state.theme === "dark" ? "light" : "dark";
  applyTheme(nextTheme);
  setState({ theme: nextTheme });
  playChime("pop");
  window.dispatchEvent(new CustomEvent("theme:changed", { detail: { theme: nextTheme } }));

  if (state.user && state.activeView === "dashboard") {
    try {
      await renderDashboard();
    } catch (err) {
      console.error("Failed to refresh dashboard theme:", err);
    }
  }
}

function handleToggleSidebar() {
  const next = !state.sidebarCollapsed;
  applySidebarCollapsed(next);
  setState({ sidebarCollapsed: next });
}

function handleToggleSound() {
  const on = toggleSound();
  syncSoundButton();
  showToast(on ? "Subtle sound cues enabled." : "Sound cues muted.", "info");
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
                <span class="muted" style="font-size: 0.74rem;">${escapeHtml(formatDate(alert.created_at))}</span>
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

  initCommandPalette({
    onToggleTheme: handleToggleTheme,
    onToggleSidebar: handleToggleSidebar,
    onToggleSound: handleToggleSound,
  });

  initGlobalDrop(async (files) => {
    await ingestExternalFiles(files);
  });

  syncBadges();
  attachSpotlightCards(document);
}

async function loadPhase5View(viewName, container) {
  const cfg = PHASE5_VIEWS[viewName];
  if (!cfg || !container) return;

  const mod = await import(cfg.path);
  const renderFn = mod?.[cfg.exportName] || mod?.default;
  if (typeof renderFn === "function") {
    await renderFn(container);
  }
}

export async function navigateTo(viewName) {
  const targetView = Object.prototype.hasOwnProperty.call(VIEW_META, viewName)
    ? viewName
    : "dashboard";

  closeDrawer();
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
    attachSpotlightCards(document);
  } catch (err) {
    console.error(`Error rendering view '${targetView}':`, err);
    showToast(err.message || `Failed to load ${VIEW_META[targetView].title}.`, "error");
  }
}

function bindShellEvents() {
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const view = btn.getAttribute("data-view");
      if (view) navigateTo(view);
    });
  });

  $("btn-quick-scan")?.addEventListener("click", () => navigateTo("scan"));
  $("btn-theme-toggle")?.addEventListener("click", handleToggleTheme);
  $("btn-sidebar-toggle")?.addEventListener("click", handleToggleSidebar);
  $("btn-sound-toggle")?.addEventListener("click", handleToggleSound);

  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") {
      const tag = (event.target?.tagName || "").toLowerCase();
      if (tag !== "input" && tag !== "textarea") {
        event.preventDefault();
        handleToggleSidebar();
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
  applySidebarCollapsed(state.sidebarCollapsed);
  syncSoundButton();
  attachSpotlightCards(document);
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
