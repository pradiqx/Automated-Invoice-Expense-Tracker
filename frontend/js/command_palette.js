/**
 * Global ⌘K / Ctrl+K Command Palette with fuzzy action filtering & live invoice search.
 */

import { apiGet, downloadAuthFile } from "./api.js";
import { navigateTo, showToast } from "./app.js";
import { logout } from "./auth.js";
import { playChime } from "./sound_haptics.js";
import { escapeHtml, formatCurrency, formatDate, state } from "./state.js";

let initialized = false;
let isOpen = false;
let selectedIdx = 0;
let searchTimer = null;
let searchSeq = 0;
let currentItems = [];
let lastInvoiceMatches = [];
let keyHandler = null;
let handlersRef = {};

function getActions() {
  return [
    {
      group: "Navigation",
      id: "go-dashboard",
      label: "Dashboard — Executive Overview",
      shortcut: "G D",
      run: () => navigateTo("dashboard"),
    },
    {
      group: "Navigation",
      id: "go-scan",
      label: "Scan & Review Invoices",
      shortcut: "G S",
      run: () => navigateTo("scan"),
    },
    {
      group: "Navigation",
      id: "go-expenses",
      label: "Expenses Ledger & History",
      shortcut: "G E",
      run: () => navigateTo("expenses"),
    },
    {
      group: "Navigation",
      id: "go-analytics",
      label: "Spending Analytics & GST",
      shortcut: "G A",
      run: () => navigateTo("analytics"),
    },
    {
      group: "Navigation",
      id: "go-budgets",
      label: "Budgets & Spending Alerts",
      shortcut: "G B",
      run: () => navigateTo("budgets"),
    },
    {
      group: "Quick Actions",
      id: "act-theme",
      label: state.theme === "dark" ? "Switch to Porcelain Light Theme" : "Switch to Obsidian Dark Theme",
      shortcut: "⌘ J",
      run: () => handlersRef.onToggleTheme?.(),
    },
    {
      group: "Quick Actions",
      id: "act-rail",
      label: "Toggle Sidebar Rail",
      shortcut: "Ctrl+B",
      run: () => handlersRef.onToggleSidebar?.(),
    },
    {
      group: "Quick Actions",
      id: "act-sound",
      label: "Toggle Subtle UI Sound Cues",
      shortcut: "",
      run: () => handlersRef.onToggleSound?.(),
    },
    {
      group: "Exports",
      id: "exp-xlsx",
      label: "Export All Expenses to Excel (.xlsx)",
      shortcut: "",
      run: async () => {
        try {
          const fname = await downloadAuthFile("/api/exports/excel", "expense_report.xlsx");
          showToast(`Exported ${fname}`, "success");
        } catch (err) {
          showToast(err.message || "Excel export failed.", "error");
        }
      },
    },
    {
      group: "Exports",
      id: "exp-pdf",
      label: "Export All Expenses to PDF (.pdf)",
      shortcut: "",
      run: async () => {
        try {
          const fname = await downloadAuthFile("/api/exports/pdf", "expense_report.pdf");
          showToast(`Exported ${fname}`, "success");
        } catch (err) {
          showToast(err.message || "PDF export failed.", "error");
        }
      },
    },
    {
      group: "Account",
      id: "act-logout",
      label: "Sign Out of InvoiceIQ",
      shortcut: "",
      run: () => logout(),
    },
  ];
}

function renderResults(root, invoiceMatches = lastInvoiceMatches, loadingInvoices = false) {
  const resultsEl = root.querySelector("#cmdk-results");
  if (!resultsEl) return;

  lastInvoiceMatches = invoiceMatches;

  const query = (root.querySelector("#cmdk-input")?.value || "").trim().toLowerCase();
  const actions = getActions().filter((act) => {
    if (!query) return true;
    return act.label.toLowerCase().includes(query) || act.group.toLowerCase().includes(query);
  });

  currentItems = [];
  const sections = [];

  if (query.length >= 2) {
    if (loadingInvoices) {
      sections.push(`<div class="cmdk-group-label">Searching Invoices…</div>`);
    } else if (invoiceMatches.length > 0) {
      const invRows = invoiceMatches.map((exp) => {
        const idx = currentItems.length;
        currentItems.push({
          run: () => {
            navigateTo("expenses");
            setTimeout(() => {
              window.dispatchEvent(new CustomEvent("expenses:open-detail", { detail: { id: exp.id } }));
            }, 220);
          },
        });
        return `
          <button type="button" class="cmdk-item ${idx === selectedIdx ? "active" : ""}" data-cmdk-idx="${idx}">
            <span>
              <strong>${escapeHtml(exp.merchant_name)}</strong>
              <span class="cmdk-item-meta mono" style="margin-left:8px;">${escapeHtml(exp.invoice_number || formatDate(exp.invoice_date))}</span>
            </span>
            <span class="tabular-nums" style="font-weight:600; color:var(--primary-text);">${escapeHtml(formatCurrency(exp.total_amount, exp.currency))}</span>
          </button>
        `;
      });
      sections.push(`<div class="cmdk-group-label">Matching Invoices</div>${invRows.join("")}`);
    }
  }

  const grouped = new Map();
  actions.forEach((act) => {
    if (!grouped.has(act.group)) grouped.set(act.group, []);
    grouped.get(act.group).push(act);
  });

  for (const [group, list] of grouped.entries()) {
    const rows = list.map((act) => {
      const idx = currentItems.length;
      currentItems.push(act);
      return `
        <button type="button" class="cmdk-item ${idx === selectedIdx ? "active" : ""}" data-cmdk-idx="${idx}">
          <span>${escapeHtml(act.label)}</span>
          ${act.shortcut ? `<kbd class="kbd-chip">${escapeHtml(act.shortcut)}</kbd>` : ""}
        </button>
      `;
    });
    sections.push(`<div class="cmdk-group-label">${escapeHtml(group)}</div>${rows.join("")}`);
  }

  if (!loadingInvoices && currentItems.length === 0) {
    resultsEl.innerHTML = `<div class="notif-empty">No commands or invoices matched "${escapeHtml(query)}".</div>`;
    return;
  }

  if (selectedIdx >= currentItems.length) {
    selectedIdx = 0;
  }

  resultsEl.innerHTML = sections.join("");
  resultsEl.querySelectorAll("[data-cmdk-idx]").forEach((btn) => {
    btn.addEventListener("mouseenter", () => {
      selectedIdx = Number(btn.dataset.cmdkIdx || 0);
      resultsEl.querySelectorAll(".cmdk-item").forEach((el) => {
        el.classList.toggle("active", Number(el.dataset.cmdkIdx) === selectedIdx);
      });
    });
    btn.addEventListener("click", () => {
      const chosen = currentItems[Number(btn.dataset.cmdkIdx || 0)];
      closeCommandPalette();
      playChime("pop");
      chosen?.run?.();
    });
  });
}

export function closeCommandPalette() {
  const root = document.getElementById("cmdk-root");
  if (!root || !isOpen) return;
  isOpen = false;
  clearTimeout(searchTimer);
  if (keyHandler) {
    document.removeEventListener("keydown", keyHandler);
    keyHandler = null;
  }
  root.innerHTML = "";
  root.classList.add("hidden");
  root.setAttribute("aria-hidden", "true");
}

export function openCommandPalette() {
  if (!state.user) return;
  const root = document.getElementById("cmdk-root");
  if (!root) return;

  if (isOpen) {
    closeCommandPalette();
    return;
  }
  isOpen = true;
  selectedIdx = 0;
  lastInvoiceMatches = [];

  root.innerHTML = `
    <div class="cmdk-backdrop" data-cmdk-backdrop>
      <div class="cmdk-panel" role="dialog" aria-modal="true" aria-label="Command palette">
        <div class="cmdk-input-row">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" />
          </svg>
          <input id="cmdk-input" class="cmdk-input" type="text" placeholder="Search invoices, navigate views, or run actions…" autocomplete="off" />
          <kbd class="kbd-chip">ESC</kbd>
        </div>
        <div id="cmdk-results" class="cmdk-results"></div>
        <div class="cmdk-footer">
          <span>↑↓ Navigate &nbsp;•&nbsp; ↵ Select</span>
          <span>⌘K Command Bar</span>
        </div>
      </div>
    </div>
  `;
  root.classList.remove("hidden");
  root.setAttribute("aria-hidden", "false");

  const input = root.querySelector("#cmdk-input");
  input?.focus();
  renderResults(root);

  root.querySelector("[data-cmdk-backdrop]")?.addEventListener("click", (e) => {
    if (e.target.hasAttribute?.("data-cmdk-backdrop")) {
      closeCommandPalette();
    }
  });

  input?.addEventListener("input", () => {
    selectedIdx = 0;
    const q = input.value.trim();
    clearTimeout(searchTimer);
    if (q.length < 2) {
      renderResults(root, [], false);
      return;
    }
    renderResults(root, [], true);
    const seq = ++searchSeq;
    searchTimer = setTimeout(async () => {
      try {
        const res = await apiGet("/api/expenses", { q, page: 1, page_size: 5 });
        if (seq !== searchSeq || !isOpen) return;
        renderResults(root, Array.isArray(res?.items) ? res.items : [], false);
      } catch {
        if (seq !== searchSeq || !isOpen) return;
        renderResults(root, [], false);
      }
    }, 180);
  });

  keyHandler = (e) => {
    if (!isOpen) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeCommandPalette();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (currentItems.length > 0) {
        selectedIdx = (selectedIdx + 1) % currentItems.length;
        renderResults(root);
        const activeBtn = root.querySelector(`[data-cmdk-idx="${selectedIdx}"]`);
        activeBtn?.scrollIntoView({ block: "nearest" });
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (currentItems.length > 0) {
        selectedIdx = (selectedIdx - 1 + currentItems.length) % currentItems.length;
        renderResults(root);
        const activeBtn = root.querySelector(`[data-cmdk-idx="${selectedIdx}"]`);
        activeBtn?.scrollIntoView({ block: "nearest" });
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const chosen = currentItems[selectedIdx];
      closeCommandPalette();
      playChime("pop");
      chosen?.run?.();
    }
  };
  document.addEventListener("keydown", keyHandler);
}

/**
 * Initialize global ⌘K / Ctrl+K shortcut and topbar search trigger.
 * @param {{ onToggleTheme?: () => void, onToggleSidebar?: () => void, onToggleSound?: () => void }} handlers
 */
export function initCommandPalette(handlers = {}) {
  handlersRef = handlers;
  if (initialized) return;
  initialized = true;

  document.getElementById("btn-command-palette")?.addEventListener("click", openCommandPalette);

  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openCommandPalette();
    }
  });
}
