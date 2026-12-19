/**
 * Tactile UI micro-effects: cursor spotlight cards, spring sliding pill tabs,
 * animated KPI count-ups, SVG sparklines, radial gauges, skeletons & empty states.
 */

import { escapeHtml } from "./state.js";

function prefersReducedMotion() {
  return (
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches)
  );
}

/**
 * Bind subtle cursor-following radial spotlight coordinates (--mx, --my) to cards.
 * Automatically skips touch-only pointers and reduced-motion users.
 * @param {ParentNode} [rootEl=document]
 */
export function attachSpotlightCards(rootEl = document) {
  if (prefersReducedMotion()) return;
  const finePointer = window.matchMedia?.("(pointer: fine)")?.matches;
  if (!finePointer) return;

  const cards = rootEl.querySelectorAll?.(".lux-card, .kpi-card") || [];
  cards.forEach((card) => {
    if (card.dataset.spotlightBound === "true") return;
    card.dataset.spotlightBound = "true";
    card.addEventListener("pointermove", (event) => {
      const rect = card.getBoundingClientRect();
      card.style.setProperty("--mx", `${(event.clientX - rect.left).toFixed(1)}px`);
      card.style.setProperty("--my", `${(event.clientY - rect.top).toFixed(1)}px`);
    });
  });
}

/**
 * Mount and animate a spring-driven sliding capsule indicator inside a segmented pill bar.
 * @param {HTMLElement|null} containerEl
 * @param {string} [btnSelector=".pill-btn, .pill-tab"]
 */
export function initSlidingPillTabs(containerEl, btnSelector = ".pill-btn, .pill-tab") {
  if (!containerEl) return () => {};
  containerEl.classList.add("has-indicator");

  let indicator = containerEl.querySelector(":scope > .pill-indicator");
  if (!indicator) {
    indicator = document.createElement("div");
    indicator.className = "pill-indicator";
    indicator.setAttribute("aria-hidden", "true");
    containerEl.prepend(indicator);
  }

  const sync = () => {
    const active = containerEl.querySelector(`${btnSelector}.active`);
    if (!active || active.offsetWidth === 0) {
      indicator.style.opacity = "0";
      return;
    }
    indicator.style.opacity = "1";
    indicator.style.width = `${active.offsetWidth}px`;
    indicator.style.transform = `translateX(${active.offsetLeft - 4}px)`;
  };

  requestAnimationFrame(sync);
  return sync;
}

/**
 * Smoothly count up a numeric KPI value using cubic ease-out.
 * @param {HTMLElement|null} el
 * @param {number} targetValue
 * @param {(val: number) => string} formatterFn
 * @param {number} [durationMs=420]
 */
export function animateCountUp(el, targetValue, formatterFn, durationMs = 340) {
  if (!el) return;
  const end = Number.isFinite(Number(targetValue)) ? Number(targetValue) : 0;
  const fmt = typeof formatterFn === "function" ? formatterFn : (v) => String(Math.round(v));

  if (prefersReducedMotion() || durationMs <= 0 || end === 0) {
    el.textContent = fmt(end);
    return;
  }

  const startTime = performance.now();
  const token = `${startTime}-${Math.random()}`;
  el.dataset.countToken = token;

  const step = (now) => {
    if (el.dataset.countToken !== token) return;
    const progress = Math.min(1, (now - startTime) / durationMs);
    const eased = 1 - Math.pow(1 - progress, 3);
    el.textContent = fmt(end * eased);
    if (progress < 1) {
      requestAnimationFrame(step);
    } else {
      el.textContent = fmt(end);
    }
  };
  requestAnimationFrame(step);
}

/**
 * Render an inline SVG sparkline (smooth area line or capsule bars) for KPI cards.
 * @param {number[]} values
 * @param {string} color
 * @param {{ bar?: boolean, height?: number }} [opts]
 * @returns {string}
 */
export function renderSparklineSvg(values, color = "#10b981", opts = {}) {
  const safeValues = Array.isArray(values)
    ? values.map((v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0))
    : [];
  const data = safeValues.length >= 2 ? safeValues : [0, 0, 0, 0, 0];
  const width = 140;
  const height = opts.height || 30;
  const max = Math.max(...data, 1);
  const gradId = `spk-${Math.random().toString(36).slice(2, 9)}`;

  if (opts.bar) {
    const slotW = width / data.length;
    const barW = Math.min(8, Math.max(3, slotW * 0.42));
    const bars = data
      .map((val, i) => {
        const h = val > 0 ? Math.max(6, Math.round((val / max) * (height - 6))) : 3;
        const x = i * slotW + (slotW - barW) / 2;
        const y = height - h;
        return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h}" rx="${(barW / 2).toFixed(1)}" fill="${escapeHtml(color)}" opacity="${val > 0 ? "0.85" : "0.2"}" />`;
      })
      .join("");
    return `<svg class="kpi-sparkline" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">${bars}</svg>`;
  }

  const padY = 3;
  const usableH = height - padY * 2;
  const pts = data.map((val, i) => {
    const x = (i / Math.max(1, data.length - 1)) * width;
    const y = padY + usableH - (val / max) * usableH;
    return [x, y];
  });
  const linePath = pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L${width} ${height} L0 ${height} Z`;

  return `
    <svg class="kpi-sparkline" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${escapeHtml(color)}" stop-opacity="0.32" />
          <stop offset="100%" stop-color="${escapeHtml(color)}" stop-opacity="0" />
        </linearGradient>
      </defs>
      <path d="${areaPath}" fill="url(#${gradId})" />
      <path d="${linePath}" fill="none" stroke="${escapeHtml(color)}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  `;
}

/**
 * Render an executive circular SVG radial gauge ring.
 * @param {number} pct
 * @param {string} strokeColor
 * @param {string} centerLabel
 * @param {string} [subLabel=""]
 * @param {number} [size=72]
 * @returns {string}
 */
export function renderRadialGaugeSvg(pct, strokeColor, centerLabel, subLabel = "", size = 72) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const strokeW = size >= 96 ? 9 : 6;
  const radius = (size - strokeW * 2) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clamped / 100);
  const cx = size / 2;
  const labelLen = String(centerLabel || "").length;
  const fontSize = size >= 96 ? 20 : labelLen > 5 ? 10.5 : 13;
  const subFontSize = size >= 96 ? 10.5 : 8.5;

  return `
    <svg class="radial-gauge" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" aria-hidden="true">
      <circle cx="${cx}" cy="${cx}" r="${radius.toFixed(2)}" fill="none" stroke="var(--surface-2)" stroke-width="${strokeW}" />
      <circle
        cx="${cx}"
        cy="${cx}"
        r="${radius.toFixed(2)}"
        fill="none"
        stroke="${escapeHtml(strokeColor)}"
        stroke-width="${strokeW}"
        stroke-linecap="round"
        stroke-dasharray="${circumference.toFixed(2)}"
        stroke-dashoffset="${dashOffset.toFixed(2)}"
        transform="rotate(-90 ${cx} ${cx})"
        style="transition: stroke-dashoffset 520ms var(--ease-spring);"
      />
      <text x="${cx}" y="${(subLabel ? cx - 2 : cx + fontSize * 0.34).toFixed(1)}" text-anchor="middle" font-size="${fontSize}" font-weight="680" fill="var(--text)">${escapeHtml(centerLabel)}</text>
      ${
        subLabel
          ? `<text x="${cx}" y="${(cx + subFontSize + 4).toFixed(1)}" text-anchor="middle" font-size="${subFontSize}" font-weight="600" fill="${escapeHtml(strokeColor)}">${escapeHtml(subLabel)}</text>`
          : ""
      }
    </svg>
  `;
}

/**
 * Custom monochrome + emerald inline SVG empty state block.
 * @param {"invoices"|"search"|"budgets"|"alerts"|"analytics"} kind
 * @param {string} title
 * @param {string} message
 * @param {string} [ctaLabel=""]
 * @param {string} [ctaAttr=""]
 * @returns {string}
 */
export function emptyStateSvgHtml(kind, title, message, ctaLabel = "", ctaAttr = "") {
  const icons = {
    invoices: `
      <rect x="20" y="14" width="40" height="52" rx="8" fill="var(--surface-2)" stroke="var(--border-strong)" stroke-width="2" />
      <line x1="29" y1="29" x2="51" y2="29" stroke="var(--text-subtle)" stroke-width="2.2" stroke-linecap="round" />
      <line x1="29" y1="38" x2="46" y2="38" stroke="var(--text-subtle)" stroke-width="2.2" stroke-linecap="round" />
      <circle cx="56" cy="54" r="12" fill="var(--primary-soft)" stroke="var(--primary)" stroke-width="2" />
      <path d="M52 54h8M56 50v8" stroke="var(--primary-text)" stroke-width="2.2" stroke-linecap="round" />
    `,
    search: `
      <circle cx="38" cy="36" r="18" fill="var(--surface-2)" stroke="var(--border-strong)" stroke-width="2" />
      <line x1="51" y1="49" x2="64" y2="62" stroke="var(--primary)" stroke-width="3" stroke-linecap="round" />
      <line x1="31" y1="36" x2="45" y2="36" stroke="var(--text-subtle)" stroke-width="2.2" stroke-linecap="round" />
    `,
    budgets: `
      <circle cx="40" cy="40" r="24" fill="var(--surface-2)" stroke="var(--border-strong)" stroke-width="2" />
      <path d="M40 16 A24 24 0 0 1 64 40" fill="none" stroke="var(--primary)" stroke-width="4" stroke-linecap="round" />
      <path d="M40 28v12l8 5" fill="none" stroke="var(--text-muted)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
    `,
    alerts: `
      <circle cx="40" cy="40" r="24" fill="var(--primary-soft)" stroke="var(--primary-border)" stroke-width="2" />
      <path d="m30 41 7 7 14-16" fill="none" stroke="var(--primary-text)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" />
    `,
    analytics: `
      <rect x="14" y="16" width="52" height="48" rx="10" fill="var(--surface-2)" stroke="var(--border-strong)" stroke-width="2" />
      <path d="M24 52 V40 M35 52 V32 M46 52 V38 M57 52 V26" stroke="var(--primary)" stroke-width="4" stroke-linecap="round" />
    `,
  };
  const svgInner = icons[kind] || icons.invoices;
  const ctaHtml =
    ctaLabel && ctaAttr
      ? `<div class="empty-state-actions"><button type="button" class="btn btn-primary btn-sm pressable" ${ctaAttr}>${escapeHtml(ctaLabel)}</button></div>`
      : "";

  return `
    <div class="empty-state">
      <svg class="empty-state-svg" viewBox="0 0 80 80" aria-hidden="true">${svgInner}</svg>
      <strong style="color: var(--text); font-size: 0.96rem;">${escapeHtml(title)}</strong>
      <p class="muted" style="max-width: 380px; margin: 0; font-size: 0.83rem;">${escapeHtml(message)}</p>
      ${ctaHtml}
    </div>
  `;
}

export function skeletonDashboardHtml() {
  return `
    <div style="display:flex; flex-direction:column; gap:18px;">
      <div class="skeleton skeleton-title" style="width: 34%; height: 34px;"></div>
      <div class="kpi-grid">
        <div class="skeleton skeleton-card"></div>
        <div class="skeleton skeleton-card"></div>
        <div class="skeleton skeleton-card"></div>
        <div class="skeleton skeleton-card"></div>
      </div>
      <div class="dashboard-charts-grid">
        <div class="skeleton skeleton-chart"></div>
        <div class="skeleton skeleton-chart"></div>
      </div>
    </div>
  `;
}

export function skeletonTableRowsHtml(count = 5) {
  return Array.from({ length: count })
    .map(() => `<div class="skeleton skeleton-row"></div>`)
    .join("");
}

export function skeletonCardsHtml(count = 3) {
  return `<div class="cards-grid-3">${Array.from({ length: count })
    .map(() => `<div class="skeleton skeleton-card"></div>`)
    .join("")}</div>`;
}
