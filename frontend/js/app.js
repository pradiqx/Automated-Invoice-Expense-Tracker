/**
 * Minimal application shell: 4-page routing, alerts popover, theme toggle, modal, plain toasts.
 */

import { apiGet, apiPost, clearToken, getToken } from "./api.js";
import { initAuth, showAppShell, showAuthScreen } from "./auth.js";
import { renderBudgets } from "./budgets.js";
import { renderDashboard } from "./dashboard.js";
import { renderExpenses } from "./expenses.js";
import { renderReviewQueue } from "./review.js";
import { initScanner, renderScanner } from "./scanner.js";
import { escapeHtml, formatDate, setState, state, subscribe } from "./state.js";

const THEME_KEY = "iet_theme";

const VIEW_TITLES = {
  dashboard: "Overview",
  scan: "Scan",
  expenses: "Expenses",
  budgets: "Budgets",
};

let scannerInitialized = false;
let modalKeyHandler = null;

function $(id) {
  return document.getElementById(id);
}

export function showToast(message, type = "info") {
  const container = $("toast-container");
  if (!container || !message) return;
  const kind = ["info", "success", "warning", "error", "danger"].includes(type) ? type : "info";

  const existing = [...container.querySelectorAll(".toast")];
  if (existing.length >= 2) existing[0].remove();

  const el = document.createElement("div");
  el.className = `toast toast-${kind}`;
  el.setAttribute("role", kind === "error" || kind === "danger" ? "alert" : "status");

  const text = document.createElement("span");
  text.textContent = String(message);
  el.appendChild(text);

  const close = document.createElement("button");
  close.type = "button";
  close.className = "btn btn-ghost btn-xs";
  close.setAttribute("aria-label", "Dismiss");
  close.textContent = "×";
  close.addEventListener("click", () => el.remove());
  el.appendChild(close);

  container.appendChild(el);
  const timeout = kind === "error" || kind === "danger" ? 5000 : 3200;
  setTimeout(() => el.remove(), timeout);
}

export function openModal(title, html, onMount) {
  const root = $("modal-root");
  if (!root) return;
  closeModal();

  root.innerHTML = `
    <div class="modal-scrim" data-modal-scrim>
      <div class="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div class="modal-header">
          <h2 id="modal-title" class="modal-title">${escapeHtml(title)}</h2>
          <button type="button" class="icon-btn" data-modal-close aria-label="Close">×</button>
        </div>
        <div class="modal-body">${html || ""}</div>
      </div>
    </div>
  `;
  root.classList.remove("hidden");
  root.setAttribute("aria-hidden", "false");

  const dialog = root.querySelector(".modal-dialog");
  root.querySelectorAll("[data-modal-close]").forEach((btn) =>
    btn.addEventListener("click", closeModal)
  );
  root.querySelector("[data-modal-scrim]")?.addEventListener("click", (e) => {
    if (e.target.hasAttribute?.("data-modal-scrim")) closeModal();
  });

  modalKeyHandler = (e) => {
    if (e.key === "Escape") closeModal();
  };
  document.addEventListener("keydown", modalKeyHandler);

  if (typeof onMount === "function" && dialog) onMount(dialog, closeModal);
}

export function closeModal() {
  const root = $("modal-root");
  if (!root) return;
  if (modalKeyHandler) {
    document.removeEventListener("keydown", modalKeyHandler);
    modalKeyHandler = null;
  }
  root.innerHTML = "";
  root.classList.add("hidden");
  root.setAttribute("aria-hidden", "true");
}

function applyTheme(theme) {
  const next = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // Ignore storage errors
  }
  setState({ theme: next });
}

function syncBadges() {
  const unread = Number(state.unreadAlertsCount || 0);
  const dot = $("unread-alerts-badge");
  const navAlert = $("nav-alerts-badge");
  if (dot) {
    dot.textContent = unread > 99 ? "99+" : String(unread);
    dot.classList.toggle("hidden", unread <= 0);
  }
  if (navAlert) {
    navAlert.textContent = String(unread);
    navAlert.classList.toggle("hidden", unread <= 0);
  }

  const qLen = Array.isArray(state.reviewQueue) ? state.reviewQueue.length : 0;
  const navQ = $("nav-queue-badge");
  if (navQ) {
    navQ.textContent = String(qLen);
    navQ.classList.toggle("hidden", qLen <= 0);
  }
}

export async function refreshCategories() {
  if (!getToken()) return [];
  const data = await apiGet("/api/categories/");
  const list = Array.isArray(data) ? data : [];
  setState({ categories: list });
  return list;
}

export async function refreshAlertsBadge() {
  if (!getToken()) return 0;
  try {
    const [countRes, alertsRes] = await Promise.all([
      apiGet("/api/alerts/unread-count"),
      apiGet("/api/alerts", { unread_only: true, limit: 20 }),
    ]);
    const list = Array.isArray(alertsRes) ? alertsRes : [];
    const unread = Number(countRes?.unread_count ?? list.length ?? 0);
    setState({ unreadAlertsCount: unread, alerts: list });
    syncBadges();
    return unread;
  } catch {
    return 0;
  }
}

function renderAlertsPopover() {
  const pop = $("notifications-popover");
  if (!pop) return;
  const list = Array.isArray(state.alerts) ? state.alerts : [];
  const unread = list.filter((a) => !a.is_read).length;

  pop.innerHTML = `
    <div class="notif-head">
      <span>Alerts</span>
      ${unread > 0 ? `<button type="button" class="btn btn-ghost btn-xs" id="btn-mark-all-alerts">Mark all read</button>` : ""}
    </div>
    <div class="notif-list">
      ${
        list.length === 0
          ? `<div class="notif-item muted">No unread alerts.</div>`
          : list
              .map(
                (a) => `
              <div class="notif-item ${a.is_read ? "" : "unread"}">
                <div class="row-between" style="gap:6px;">
                  <strong>${escapeHtml(a.title || "Alert")}</strong>
                  <span class="status-text ${a.level === "exceeded" ? "is-over" : "is-warn"}">${a.level === "exceeded" ? "Over" : "Near"}</span>
                </div>
                <span class="muted">${escapeHtml(a.message || "")}</span>
                <div class="row-between" style="margin-top:2px;">
                  <span class="muted" style="font-size:0.74rem;">${escapeHtml(formatDate(a.created_at))}</span>
                  ${!a.is_read ? `<button type="button" class="btn btn-ghost btn-xs" data-read-alert="${escapeHtml(a.id)}">Mark read</button>` : ""}
                </div>
              </div>`
              )
              .join("")
      }
    </div>
  `;

  pop.querySelector("#btn-mark-all-alerts")?.addEventListener("click", async () => {
    try {
      await apiPost("/api/alerts/read-all");
      await refreshAlertsBadge();
      renderAlertsPopover();
    } catch (err) {
      showToast(err.message || "Could not update alerts.", "error");
    }
  });

  pop.querySelectorAll("[data-read-alert]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await apiPost(`/api/alerts/${encodeURIComponent(btn.dataset.readAlert)}/read`);
        await refreshAlertsBadge();
        renderAlertsPopover();
      } catch (err) {
        showToast(err.message || "Could not mark alert read.", "error");
      }
    });
  });
}

function toggleAlertsPopover(force) {
  const pop = $("notifications-popover");
  const btn = $("btn-notifications");
  if (!pop || !btn) return;
  const open = typeof force === "boolean" ? force : pop.classList.contains("hidden");
  pop.classList.toggle("hidden", !open);
  btn.setAttribute("aria-expanded", String(open));
  if (open) {
    renderAlertsPopover();
    refreshAlertsBadge().then(() => {
      if (!pop.classList.contains("hidden")) renderAlertsPopover();
    });
  }
}

export async function navigateTo(view) {
  const target = VIEW_TITLES[view] ? view : "dashboard";
  setState({ activeView: target });
  toggleAlertsPopover(false);

  if ($("page-title")) $("page-title").textContent = VIEW_TITLES[target];

  for (const name of Object.keys(VIEW_TITLES)) {
    $(`view-${name}`)?.classList.toggle("hidden", name !== target);
  }
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === target);
  });

  if (target === "dashboard") {
    await renderDashboard();
  } else if (target === "scan") {
    if (!scannerInitialized) {
      initScanner();
      scannerInitialized = true;
    }
    const hasQueue = Array.isArray(state.reviewQueue) && state.reviewQueue.length > 0;
    $("scanner-panel")?.classList.toggle("hidden", hasQueue);
    $("review-panel")?.classList.toggle("hidden", !hasQueue);
    if (hasQueue) {
      await renderReviewQueue();
    } else {
      await renderScanner();
    }
  } else if (target === "expenses") {
    await renderExpenses();
  } else if (target === "budgets") {
    await renderBudgets();
  }
}

async function onAuthenticated() {
  try {
    await Promise.all([refreshCategories(), refreshAlertsBadge()]);
  } catch {
    // Non-fatal on initial load
  }
  await navigateTo("dashboard");
}

function wireChrome() {
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => navigateTo(btn.dataset.view));
  });

  $("btn-quick-scan")?.addEventListener("click", () => navigateTo("scan"));
  $("btn-theme-toggle")?.addEventListener("click", () =>
    applyTheme(state.theme === "dark" ? "light" : "dark")
  );
  $("btn-notifications")?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleAlertsPopover();
  });
  document.addEventListener("click", (e) => {
    const wrap = document.querySelector(".notif-wrap");
    if (wrap && !wrap.contains(e.target)) toggleAlertsPopover(false);
  });

  subscribe(syncBadges);
}

async function bootstrap() {
  applyTheme(state.theme);
  wireChrome();
  initAuth(onAuthenticated);

  const token = getToken();
  if (!token) {
    showAuthScreen();
    return;
  }

  try {
    const user = await apiGet("/api/auth/me");
    setState({ user, activeCurrency: user.default_currency || "INR" });
    showAppShell();
    await onAuthenticated();
  } catch {
    clearToken();
    showAuthScreen();
  }
}

bootstrap();
