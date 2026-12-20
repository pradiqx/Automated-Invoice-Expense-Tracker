/**
 * Authentication UI wiring (Sign In, Create Account, One-Click Demo, Logout, Session Expiry).
 */

import { apiPost, clearToken, setToken } from "./api.js";
import { setState, state } from "./state.js";

let initialized = false;
let onAuthSuccess = null;

function $(id) {
  return document.getElementById(id);
}

/**
 * Display an error message in the auth screen alert box.
 * @param {string} message
 */
export function showAuthError(message) {
  const el = $("auth-error");
  if (!el) return;
  el.textContent = message || "Authentication failed";
  el.classList.remove("hidden");
}

/**
 * Clear and hide the auth screen alert box.
 */
export function clearAuthError() {
  const el = $("auth-error");
  if (!el) return;
  el.textContent = "";
  el.classList.add("hidden");
}

/**
 * Switch UI from auth screen to the authenticated application shell.
 */
export function showAppShell() {
  $("auth-screen")?.classList.add("hidden");
  $("app-shell")?.classList.remove("hidden");
}

/**
 * Switch UI from the application shell back to the auth screen.
 */
export function showAuthScreen() {
  $("app-shell")?.classList.add("hidden");
  $("auth-screen")?.classList.remove("hidden");
}

function setAuthTab(mode) {
  const isRegister = mode === "register";
  const tabLogin = $("tab-login");
  const tabRegister = $("tab-register");
  const loginForm = $("auth-login-form");
  const registerForm = $("auth-register-form");

  tabLogin?.classList.toggle("active", !isRegister);
  tabLogin?.setAttribute("aria-selected", String(!isRegister));
  tabRegister?.classList.toggle("active", isRegister);
  tabRegister?.setAttribute("aria-selected", String(isRegister));

  loginForm?.classList.toggle("hidden", isRegister);
  registerForm?.classList.toggle("hidden", !isRegister);
  clearAuthError();
}

function setAuthPending(pending, activeButton = null, pendingLabel = "Signing in...") {
  const controls = [
    $("auth-login-form")?.querySelector('button[type="submit"]'),
    $("auth-register-form")?.querySelector('button[type="submit"]'),
    $("btn-demo-login"),
  ].filter(Boolean);

  for (const btn of controls) {
    const labelTarget = btn.querySelector("span") || btn;
    if (pending) {
      if (!labelTarget.dataset.origText) {
        labelTarget.dataset.origText = labelTarget.textContent || "";
      }
      btn.disabled = true;
      if (btn === activeButton && pendingLabel) {
        labelTarget.textContent = pendingLabel;
      }
    } else {
      btn.disabled = false;
      if (labelTarget.dataset.origText) {
        labelTarget.textContent = labelTarget.dataset.origText;
      }
    }
  }
}

async function applyAuthenticatedSession(tokenResponse) {
  if (!tokenResponse?.access_token || !tokenResponse?.user) {
    throw new Error("Invalid authentication response from server");
  }
  setToken(tokenResponse.access_token);
  setState({
    user: tokenResponse.user,
    activeCurrency: tokenResponse.user.default_currency || "INR",
  });
  showAppShell();
  if (typeof onAuthSuccess === "function") {
    await onAuthSuccess(tokenResponse.user);
  }
}

/**
 * Clear JWT & user session state and return to the login screen.
 * @param {string} [message] Optional reason shown on the auth screen
 */
export function logout(message = "") {
  clearToken();
  setState({
    user: null,
    categories: [],
    alerts: [],
    unreadAlertsCount: 0,
    reviewQueue: [],
    reviewIndex: 0,
    activeView: "dashboard",
    activeCurrency: "INR",
  });
  $("notifications-popover")?.classList.add("hidden");
  $("profile-popover")?.classList.add("hidden");
  $("btn-sidebar-profile")?.setAttribute("aria-expanded", "false");
  showAuthScreen();
  setAuthTab("login");
  if (message) {
    showAuthError(message);
  } else {
    clearAuthError();
  }
}

/**
 * Wire login/register tabs, form submits, demo button, logout button, and expiry listener.
 * @param {(user: Record<string, any>) => Promise<void> | void} onAuthenticated
 */
export function initAuth(onAuthenticated) {
  onAuthSuccess = onAuthenticated;
  if (initialized) {
    return;
  }
  initialized = true;

  $("tab-login")?.addEventListener("click", () => setAuthTab("login"));
  $("tab-register")?.addEventListener("click", () => setAuthTab("register"));

  document.querySelectorAll("[data-toggle-password]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.getAttribute("data-toggle-password");
      const input = targetId ? $(targetId) : null;
      if (!input) return;
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      btn.textContent = show ? "Hide" : "Show";
      btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
    });
  });

  $("auth-login-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearAuthError();

    const email = ($("login-email")?.value || "").trim();
    const password = $("login-password")?.value || "";
    if (!email || !password) {
      showAuthError("Please enter both your email address and password.");
      return;
    }

    const submitBtn = event.currentTarget?.querySelector('button[type="submit"]');
    setAuthPending(true, submitBtn, "Signing in...");
    try {
      const data = await apiPost("/api/auth/login", { email, password });
      if ($("login-password")) $("login-password").value = "";
      await applyAuthenticatedSession(data);
    } catch (err) {
      showAuthError(err.message || "Invalid email or password.");
    } finally {
      setAuthPending(false);
    }
  });

  $("auth-register-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearAuthError();

    const full_name = ($("reg-name")?.value || "").trim();
    const email = ($("reg-email")?.value || "").trim();
    const password = $("reg-password")?.value || "";
    const default_currency = ($("reg-currency")?.value || "INR").trim().toUpperCase() || "INR";

    if (!full_name) {
      showAuthError("Please enter your full name.");
      return;
    }
    if (!email || !email.includes("@")) {
      showAuthError("Please enter a valid email address.");
      return;
    }
    if (password.length < 6) {
      showAuthError("Password must be at least 6 characters long.");
      return;
    }

    const submitBtn = event.currentTarget?.querySelector('button[type="submit"]');
    setAuthPending(true, submitBtn, "Creating account...");
    try {
      const data = await apiPost("/api/auth/register", {
        full_name,
        email,
        password,
        default_currency,
      });
      if ($("reg-password")) $("reg-password").value = "";
      await applyAuthenticatedSession(data);
    } catch (err) {
      showAuthError(err.message || "Could not create account.");
    } finally {
      setAuthPending(false);
    }
  });

  $("btn-demo-login")?.addEventListener("click", async (event) => {
    clearAuthError();
    const btn = event.currentTarget;
    setAuthPending(true, btn, "Loading...");
    try {
      const data = await apiPost("/api/auth/demo");
      await applyAuthenticatedSession(data);
    } catch (err) {
      showAuthError(err.message || "Unable to start demo session.");
    } finally {
      setAuthPending(false);
    }
  });

  $("btn-logout")?.addEventListener("click", () => {
    logout();
  });

  window.addEventListener("auth:expired", () => {
    const wasLoggedIn = Boolean(state.user);
    logout(wasLoggedIn ? "Your session expired. Please sign in again." : "");
  });
}
