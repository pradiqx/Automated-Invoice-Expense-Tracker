/**
 * Minimal application shell: 4-page routing, alerts popover, theme toggle, modal, plain toasts.
 */

import { apiGet, apiPatch, apiPost, clearToken, getToken } from "./api.js";
import { initAuth, logout, showAppShell, showAuthScreen } from "./auth.js";
import { renderBudgets } from "./budgets.js";
import { renderDashboard } from "./dashboard.js";
import { renderExpenses, setExpensesSearch } from "./expenses.js";
import { renderReviewQueue } from "./review.js";
import { initScanner, renderScanner } from "./scanner.js";
import { escapeHtml, formatDate, setState, state, subscribe } from "./state.js";

const THEME_KEY = "iet_theme";

const VIEW_TITLES = {
  dashboard: "Overview",
  scan: "Scan",
  expenses: "Expenses",
  budgets: "Budgets",
  profile: "Profile",
};

function getGreetingTitle() {
  const hr = new Date().getHours();
  const part = hr < 12 ? "Good morning" : hr < 17 ? "Good afternoon" : "Good evening";
  const raw = String(state.user?.full_name || "").trim();
  const first = raw.split(/\s+/)[0];
  return first ? `${part}, ${first}` : part;
}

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

function getInitials(user) {
  const raw = String(user?.full_name || user?.email || "U").trim();
  const parts = raw.split(/[\s@._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return raw.slice(0, 2).toUpperCase() || "U";
}

function syncProfileButton() {
  const initials = state.user ? getInitials(state.user) : "U";
  const el = $("profile-initials");
  const mobileEl = $("mobile-profile-initials");
  const nameEl = $("sidebar-profile-name");
  if (el) el.textContent = initials;
  if (mobileEl) mobileEl.textContent = initials;
  if (nameEl) nameEl.textContent = state.user?.full_name || state.user?.email || "Account";
}

function syncBadges() {
  syncProfileButton();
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

function toggleProfilePopover(force) {
  const pop = $("profile-popover");
  const btn = $("btn-sidebar-profile");
  if (!pop || !btn) return;
  const open = typeof force === "boolean" ? force : pop.classList.contains("hidden");
  pop.classList.toggle("hidden", !open);
  btn.setAttribute("aria-expanded", String(open));
  if (open) {
    toggleAlertsPopover(false);
    renderProfilePopover();
  }
}

function renderProfilePopover() {
  const pop = $("profile-popover");
  if (!pop || !state.user) return;
  const name = state.user.full_name || "Account";
  const email = state.user.email || "";

  pop.innerHTML = `
    <div class="profile-head">
      <span class="profile-name">${escapeHtml(name)}</span>
      <span class="profile-email">${escapeHtml(email)}</span>
    </div>
    <button type="button" class="profile-item" role="menuitem" id="menu-profile">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
        <circle cx="12" cy="7" r="4" />
      </svg>
      <span>Profile</span>
    </button>
    <button type="button" class="profile-item" role="menuitem" id="menu-help">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="10" />
        <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
      <span>Help</span>
    </button>
    <div class="profile-sep" role="separator"></div>
    <button type="button" class="profile-item profile-item-danger" role="menuitem" id="menu-logout">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
        <polyline points="16 17 21 12 16 7" />
        <line x1="21" y1="12" x2="9" y2="12" />
      </svg>
      <span>Sign Out</span>
    </button>
  `;

  pop.querySelector("#menu-profile")?.addEventListener("click", () => {
    toggleProfilePopover(false);
    openProfileModal();
  });
  pop.querySelector("#menu-help")?.addEventListener("click", () => {
    toggleProfilePopover(false);
    openHelpModal();
  });
  pop.querySelector("#menu-logout")?.addEventListener("click", () => {
    toggleProfilePopover(false);
    logout();
  });
}

function openProfileModal() {
  const user = state.user;
  if (!user) return;
  const currencies = ["INR", "USD", "EUR", "GBP"];
  const isDemo = Boolean(user.is_demo);

  openModal(
    "Profile",
    `<div class="form-stack">
      <form id="profile-form" class="form-stack" novalidate>
        <div class="field">
          <label for="pf-name">Name</label>
          <input type="text" id="pf-name" class="input" value="${escapeHtml(user.full_name || "")}" maxlength="120" required />
        </div>
        <div class="field">
          <label for="pf-email">Email</label>
          <input type="email" id="pf-email" class="input" value="${escapeHtml(user.email || "")}" disabled />
        </div>
        <div class="field">
          <label for="pf-currency">Default Currency</label>
          <select id="pf-currency" class="select">
            ${currencies
              .map(
                (c) =>
                  `<option value="${c}" ${(user.default_currency || "INR") === c ? "selected" : ""}>${c}</option>`
              )
              .join("")}
          </select>
        </div>
        <div id="pf-err" class="banner banner-danger hidden"></div>
        <div class="row-between">
          <button type="button" class="btn btn-secondary btn-sm" data-modal-close>Cancel</button>
          <button type="submit" id="pf-save" class="btn btn-primary btn-sm">Save</button>
        </div>
      </form>

      ${
        isDemo
          ? `<div class="banner" style="font-size:0.8rem;">Password change is disabled for the demo account.</div>`
          : `<details class="details-box">
              <summary>Change password</summary>
              <form id="pw-form" class="details-body" novalidate>
                <div class="field">
                  <label for="pw-current">Current password</label>
                  <input type="password" id="pw-current" class="input" autocomplete="current-password" required />
                </div>
                <div class="field">
                  <label for="pw-new">New password</label>
                  <input type="password" id="pw-new" class="input" placeholder="Min. 6 chars" minlength="6" autocomplete="new-password" required />
                </div>
                <div id="pw-err" class="banner banner-danger hidden"></div>
                <div style="display:flex; justify-content:flex-end;">
                  <button type="submit" id="pw-save" class="btn btn-secondary btn-sm">Update password</button>
                </div>
              </form>
            </details>`
      }
    </div>`,
    (dialog, closeFn) => {
      dialog.querySelector("#profile-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const errEl = dialog.querySelector("#pf-err");
        const saveBtn = dialog.querySelector("#pf-save");
        const full_name = (dialog.querySelector("#pf-name")?.value || "").trim();
        const default_currency = dialog.querySelector("#pf-currency")?.value || "INR";

        if (!full_name) {
          if (errEl) {
            errEl.textContent = "Name is required.";
            errEl.classList.remove("hidden");
          }
          return;
        }
        if (errEl) errEl.classList.add("hidden");
        if (saveBtn) saveBtn.disabled = true;

        try {
          const prevCurrency = state.activeCurrency;
          const updated = await apiPatch("/api/auth/me", { full_name, default_currency });
          setState({ user: updated, activeCurrency: updated.default_currency || default_currency });
          syncProfileButton();
          closeFn();
          showToast("Profile updated.", "success");
          if (prevCurrency !== updated.default_currency && state.activeView === "dashboard") {
            renderDashboard();
          } else if (prevCurrency !== updated.default_currency && state.activeView === "budgets") {
            renderBudgets();
          } else if (state.activeView === "profile") {
            renderProfileView();
          }
          if (state.activeView === "dashboard") updateHeaderState("dashboard");
        } catch (err) {
          if (saveBtn) saveBtn.disabled = false;
          if (errEl) {
            errEl.textContent = err.message || "Could not update profile.";
            errEl.classList.remove("hidden");
          }
        }
      });

      dialog.querySelector("#pw-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const errEl = dialog.querySelector("#pw-err");
        const saveBtn = dialog.querySelector("#pw-save");
        const current_password = dialog.querySelector("#pw-current")?.value || "";
        const new_password = dialog.querySelector("#pw-new")?.value || "";

        if (!current_password || new_password.length < 6) {
          if (errEl) {
            errEl.textContent = "Enter your current password and a new password (min. 6 chars).";
            errEl.classList.remove("hidden");
          }
          return;
        }
        if (errEl) errEl.classList.add("hidden");
        if (saveBtn) saveBtn.disabled = true;

        try {
          await apiPost("/api/auth/change-password", { current_password, new_password });
          dialog.querySelector("#pw-form")?.reset();
          const det = dialog.querySelector("details.details-box");
          if (det) det.open = false;
          showToast("Password updated.", "success");
        } catch (err) {
          if (errEl) {
            errEl.textContent = err.message || "Could not update password.";
            errEl.classList.remove("hidden");
          }
        } finally {
          if (saveBtn) saveBtn.disabled = false;
        }
      });
    }
  );
}

function openHelpModal() {
  openModal(
    "Help",
    `<div class="form-stack">
      <ol class="help-steps">
        <li><strong>Scan</strong> — Upload JPG, PNG, WEBP, or PDF invoices, or use your camera.</li>
        <li><strong>Verify &amp; Save</strong> — Review and edit extracted details. Nothing is saved until you click <em>Save Expense</em>.</li>
        <li><strong>Expenses &amp; Export</strong> — Search, filter, view stored receipts, edit, delete, or export Excel and PDF reports.</li>
        <li><strong>Budgets</strong> — Set monthly limits and get alerts when spending nears 80% or goes over.</li>
      </ol>
      <div class="help-faq">
        <div><strong>Formats:</strong> JPG, PNG, WEBP, and PDF.</div>
        <div><strong>OCR tip:</strong> Use clear, flat, well-lit photos for best accuracy. Double-check any highlighted fields before saving.</div>
        <div><strong>Privacy:</strong> Invoices and data stay stored locally on your machine.</div>
      </div>
      <div style="display:flex; justify-content:flex-end;">
        <button type="button" class="btn btn-primary btn-sm" data-modal-close>Done</button>
      </div>
    </div>`
  );
}

function toggleAlertsPopover(force) {
  const pop = $("notifications-popover");
  const btn = $("btn-notifications");
  if (!pop || !btn) return;
  const open = typeof force === "boolean" ? force : pop.classList.contains("hidden");
  pop.classList.toggle("hidden", !open);
  btn.setAttribute("aria-expanded", String(open));
  if (open) {
    toggleProfilePopover(false);
    renderAlertsPopover();
    refreshAlertsBadge().then(() => {
      if (!pop.classList.contains("hidden")) renderAlertsPopover();
    });
  }
}

function renderProfileView() {
  const container = $("view-profile");
  if (!container || !state.user) return;
  const user = state.user;
  const initials = getInitials(user);
  const themeLabel = state.theme === "dark" ? "Dark" : "Light";

  container.innerHTML = `
    <div class="card mobile-profile-hero">
      <div class="profile-avatar-lg">${escapeHtml(initials)}</div>
      <div style="font-size:1.1rem; font-weight:700;">${escapeHtml(user.full_name || "Account")}</div>
      <div class="muted" style="font-size:0.84rem;">${escapeHtml(user.email || "")}</div>
    </div>

    <div class="card profile-list">
      <button type="button" class="profile-list-row" id="pv-edit-profile">
        <span class="profile-list-left">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" />
          </svg>
          <span>Edit Profile</span>
        </span>
        <span class="profile-list-right">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6" /></svg>
        </span>
      </button>

      <button type="button" class="profile-list-row" id="pv-budgets">
        <span class="profile-list-left">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 3" />
          </svg>
          <span>Budgets</span>
        </span>
        <span class="profile-list-right">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6" /></svg>
        </span>
      </button>

      <button type="button" class="profile-list-row" id="pv-theme">
        <span class="profile-list-left">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
          </svg>
          <span>Appearance</span>
        </span>
        <span class="profile-list-right">
          <span>${themeLabel}</span>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6" /></svg>
        </span>
      </button>

      <button type="button" class="profile-list-row" id="pv-help">
        <span class="profile-list-left">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="10" /><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" /><line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <span>Help</span>
        </span>
        <span class="profile-list-right">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6" /></svg>
        </span>
      </button>

      <button type="button" class="profile-list-row profile-list-danger" id="pv-logout">
        <span class="profile-list-left">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" />
          </svg>
          <span>Sign Out</span>
        </span>
      </button>
    </div>
  `;

  container.querySelector("#pv-edit-profile")?.addEventListener("click", openProfileModal);
  container.querySelector("#pv-budgets")?.addEventListener("click", () => navigateTo("budgets"));
  container.querySelector("#pv-theme")?.addEventListener("click", () => {
    applyTheme(state.theme === "dark" ? "light" : "dark");
    renderProfileView();
  });
  container.querySelector("#pv-help")?.addEventListener("click", openHelpModal);
  container.querySelector("#pv-logout")?.addEventListener("click", () => logout());
}

function updateHeaderState(target) {
  const topbar = $("topbar");
  const titleEl = $("page-title");
  const isHome = target === "dashboard";
  if (topbar) {
    topbar.classList.toggle("is-home", isHome);
    topbar.classList.toggle("is-subpage", !isHome);
  }
  if (titleEl) {
    titleEl.textContent = isHome ? getGreetingTitle() : VIEW_TITLES[target];
  }
}

export async function navigateTo(view) {
  const target = VIEW_TITLES[view] ? view : "dashboard";
  setState({ activeView: target });
  toggleAlertsPopover(false);
  toggleProfilePopover(false);

  updateHeaderState(target);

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
  } else if (target === "profile") {
    renderProfileView();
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
  $("btn-mobile-back")?.addEventListener("click", () => navigateTo("dashboard"));
  $("btn-mobile-avatar")?.addEventListener("click", () => navigateTo("profile"));
  $("header-search-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = ($("header-search-input")?.value || "").trim();
    setExpensesSearch(q);
    navigateTo("expenses");
  });
  $("btn-theme-toggle")?.addEventListener("click", () =>
    applyTheme(state.theme === "dark" ? "light" : "dark")
  );
  $("btn-notifications")?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleAlertsPopover();
  });
  $("btn-sidebar-profile")?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleProfilePopover();
  });
  document.addEventListener("click", (e) => {
    const notifWrap = document.querySelector(".notif-wrap");
    if (notifWrap && !notifWrap.contains(e.target)) toggleAlertsPopover(false);
    const profWrap = document.querySelector(".profile-wrap");
    if (profWrap && !profWrap.contains(e.target)) toggleProfilePopover(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      toggleAlertsPopover(false);
      toggleProfilePopover(false);
    }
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
