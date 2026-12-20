/**
 * Core HTTP API client, JWT storage, authenticated blob preview, and file download helpers.
 */

const TOKEN_KEY = "iet_token";
let memoryToken = "";

/**
 * Retrieve the persisted JWT access token from localStorage (with in-memory fallback).
 * @returns {string}
 */
export function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || memoryToken || "";
  } catch {
    return memoryToken || "";
  }
}

/**
 * Persist a JWT access token in localStorage.
 * @param {string} token
 */
export function setToken(token) {
  const cleaned = typeof token === "string" ? token.trim() : "";
  memoryToken = cleaned;
  try {
    if (cleaned) {
      localStorage.setItem(TOKEN_KEY, cleaned);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    // Fallback remains in memoryToken when storage is unavailable
  }
}

/**
 * Remove any stored JWT access token.
 */
export function clearToken() {
  memoryToken = "";
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Ignore storage access errors
  }
}

function isPublicAuthPath(path) {
  const pathname = String(path || "").split("?")[0];
  return pathname === "/api/auth/login" || pathname === "/api/auth/register";
}

function formatErrorDetail(detail, fallbackText) {
  if (typeof detail === "string" && detail.trim()) {
    return detail.trim();
  }
  if (Array.isArray(detail) && detail.length > 0) {
    const messages = detail
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const loc = Array.isArray(item.loc)
            ? item.loc.filter((part) => part !== "body").join(".")
            : "";
          const msg = item.msg || JSON.stringify(item);
          return loc ? `${loc}: ${msg}` : msg;
        }
        return String(item);
      })
      .filter(Boolean);
    if (messages.length > 0) {
      return messages.join("; ");
    }
  }
  return fallbackText;
}

async function parseErrorResponse(response, path) {
  if (response.status === 401 && !isPublicAuthPath(path)) {
    window.dispatchEvent(new CustomEvent("auth:expired", { detail: { path } }));
  }

  let data = null;
  let rawText = "";
  try {
    rawText = await response.text();
    if (rawText) {
      data = JSON.parse(rawText);
    }
  } catch {
    // Response may be plain text or empty
  }

  const fallback =
    rawText && rawText.trim().length < 300
      ? rawText.trim()
      : response.statusText || `Request failed (${response.status})`;
  const message =
    data && typeof data === "object"
      ? formatErrorDetail(data.detail ?? data.message ?? data.error, fallback)
      : fallback;

  const error = new Error(message);
  error.status = response.status;
  error.data = data;
  return error;
}

function buildHeaders(customHeaders = {}, { includeAuth = true, isJson = false } = {}) {
  const headers = { ...customHeaders };
  const hasHeader = (name) =>
    Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase());

  if (includeAuth) {
    const token = getToken();
    if (token && !hasHeader("Authorization")) {
      headers.Authorization = `Bearer ${token}`;
    }
  }

  if (isJson && !hasHeader("Content-Type")) {
    headers["Content-Type"] = "application/json";
  }

  return headers;
}

/**
 * Execute an authenticated JSON/FormData API request.
 * @param {string} path
 * @param {{ method?: string, body?: any, isFormData?: boolean, headers?: Record<string, string> }} [options]
 * @returns {Promise<any>}
 */
export async function apiRequest(
  path,
  { method = "GET", body = null, isFormData = false, headers = {} } = {}
) {
  const formPayload = isFormData || (typeof FormData !== "undefined" && body instanceof FormData);
  const hasBody = body !== null && body !== undefined && method.toUpperCase() !== "GET";
  const requestHeaders = buildHeaders(headers, {
    includeAuth: true,
    isJson: hasBody && !formPayload,
  });

  if (formPayload) {
    for (const key of Object.keys(requestHeaders)) {
      if (key.toLowerCase() === "content-type") {
        delete requestHeaders[key];
      }
    }
  }

  const fetchOptions = {
    method,
    headers: requestHeaders,
  };

  if (hasBody) {
    fetchOptions.body = formPayload || typeof body === "string" ? body : JSON.stringify(body);
  }

  const response = await fetch(path, fetchOptions);
  if (!response.ok) {
    throw await parseErrorResponse(response, path);
  }

  if (response.status === 204) {
    return null;
  }

  const rawText = await response.text();
  if (!rawText) {
    return null;
  }

  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json") || /^[\[{]/.test(rawText.trim())) {
    try {
      return JSON.parse(rawText);
    } catch {
      return rawText;
    }
  }

  return rawText;
}

function appendQueryParams(path, params) {
  if (!params || typeof params !== "object") {
    return path;
  }
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    search.set(key, String(value));
  }
  const qs = search.toString();
  if (!qs) {
    return path;
  }
  return `${path}${path.includes("?") ? "&" : "?"}${qs}`;
}

/**
 * Perform an authenticated GET request with optional query parameter filtering.
 * @param {string} path
 * @param {Record<string, any>} [params]
 * @returns {Promise<any>}
 */
export function apiGet(path, params) {
  return apiRequest(appendQueryParams(path, params), { method: "GET" });
}

/**
 * Perform an authenticated POST request with a JSON payload.
 * @param {string} path
 * @param {any} body
 * @returns {Promise<any>}
 */
export function apiPost(path, body = null) {
  return apiRequest(path, { method: "POST", body });
}

/**
 * Perform an authenticated PUT request with a JSON payload.
 * @param {string} path
 * @param {any} body
 * @returns {Promise<any>}
 */
export function apiPut(path, body = null) {
  return apiRequest(path, { method: "PUT", body });
}

/**
 * Perform an authenticated PATCH request with a JSON payload.
 * @param {string} path
 * @param {any} body
 * @returns {Promise<any>}
 */
export function apiPatch(path, body = null) {
  return apiRequest(path, { method: "PATCH", body });
}

/**
 * Perform an authenticated DELETE request.
 * @param {string} path
 * @returns {Promise<any>}
 */
export function apiDelete(path) {
  return apiRequest(path, { method: "DELETE" });
}

/**
 * Perform an authenticated multipart/form-data POST upload.
 * @param {string} path
 * @param {FormData} formData
 * @returns {Promise<any>}
 */
export function apiUpload(path, formData) {
  return apiRequest(path, { method: "POST", body: formData, isFormData: true });
}

/**
 * Fetch a protected binary asset (PNG preview, QR code, etc.) with Bearer auth and return a Blob URL.
 * Caller should revoke the returned object URL with URL.revokeObjectURL() when no longer needed.
 * @param {string} path
 * @returns {Promise<string>}
 */
export async function fetchAuthBlobUrl(path) {
  const response = await fetch(path, {
    method: "GET",
    headers: buildHeaders({}, { includeAuth: true, isJson: false }),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, path);
  }

  const blob = await response.blob();
  return URL.createObjectURL(blob);
}

function extractFilenameFromDisposition(disposition, fallbackFilename) {
  if (!disposition) {
    return fallbackFilename;
  }

  const utf8Match = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utf8Match && utf8Match[1]) {
    try {
      const decoded = decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ""));
      if (decoded) return decoded;
    } catch {
      // Fall through to standard filename parser
    }
  }

  const quotedMatch = disposition.match(/filename\s*=\s*"([^"]+)"/i);
  if (quotedMatch && quotedMatch[1]) {
    return quotedMatch[1].trim();
  }

  const bareMatch = disposition.match(/filename\s*=\s*([^;\s]+)/i);
  if (bareMatch && bareMatch[1]) {
    return bareMatch[1].trim().replace(/^["']|["']$/g, "");
  }

  return fallbackFilename;
}

/**
 * Download a protected file (.xlsx, .pdf, or stored invoice) using Bearer auth and trigger browser save.
 * @param {string} path
 * @param {string} [fallbackFilename]
 * @returns {Promise<string>} Resolved download filename
 */
export async function downloadAuthFile(path, fallbackFilename = "download") {
  const response = await fetch(path, {
    method: "GET",
    headers: buildHeaders({}, { includeAuth: true, isJson: false }),
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, path);
  }

  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") || "";
  const filename = extractFilenameFromDisposition(disposition, fallbackFilename);

  const blobUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = blobUrl;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();

  setTimeout(() => {
    URL.revokeObjectURL(blobUrl);
  }, 1500);

  return filename;
}
