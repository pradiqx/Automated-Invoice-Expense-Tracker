/**
 * Multi-file invoice uploader, dual-mode live/mobile camera capture, and LAN QR modal.
 */

import { apiGet, apiUpload, fetchAuthBlobUrl } from "./api.js";
import { renderReviewQueue } from "./review.js";
import { hapticPulse, playChime } from "./sound_haptics.js";
import { escapeHtml, setState, state, subscribe } from "./state.js";
import { closeModal, openModal, showToast } from "./app.js";

const ALLOWED_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".pdf"]);
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

let initialized = false;
let isExtracting = false;
let useAiEnhancement = true;
let extractError = "";
/** @type {Array<{ id: string, file: File, thumbUrl: string | null, isPdf: boolean }>} */
let pendingItems = [];

function $(id) {
  return document.getElementById(id);
}

function getFileExtension(filename) {
  const name = String(filename || "").trim().toLowerCase();
  const dotIdx = name.lastIndexOf(".");
  return dotIdx >= 0 ? name.slice(dotIdx) : "";
}

function formatBytes(bytes) {
  const num = Number(bytes || 0);
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

function revokePendingThumb(item) {
  if (item?.thumbUrl) {
    try {
      URL.revokeObjectURL(item.thumbUrl);
    } catch {
      // Ignore revoke errors
    }
  }
}

function clearPendingItems() {
  for (const item of pendingItems) {
    revokePendingThumb(item);
  }
  pendingItems = [];
}

function supportsLiveGetUserMedia() {
  return Boolean(
    typeof navigator !== "undefined" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === "function"
  );
}

function addFilesToQueue(fileList) {
  const incoming = Array.from(fileList || []);
  if (incoming.length === 0) return 0;

  let added = 0;
  const rejected = [];

  for (const file of incoming) {
    const ext = getFileExtension(file.name);
    const isImageMime = String(file.type || "").startsWith("image/");
    const resolvedName = !ext && isImageMime ? `${file.name || "capture"}.jpg` : file.name;
    const resolvedExt = ext || (isImageMime ? ".jpg" : "");

    if (!ALLOWED_EXTENSIONS.has(resolvedExt)) {
      rejected.push(`${file.name || "Unknown file"} (unsupported type)`);
      continue;
    }
    if (file.size <= 0) {
      rejected.push(`${file.name || "Unknown file"} (empty file)`);
      continue;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      rejected.push(`${file.name} (exceeds 15 MB limit)`);
      continue;
    }

    const alreadyQueued = pendingItems.some(
      (existing) =>
        existing.file.name === resolvedName &&
        existing.file.size === file.size &&
        existing.file.lastModified === file.lastModified
    );
    if (alreadyQueued) {
      continue;
    }

    const normalizedFile =
      resolvedName === file.name
        ? file
        : new File([file], resolvedName, { type: file.type || "image/jpeg", lastModified: file.lastModified });

    const isPdf = resolvedExt === ".pdf" || normalizedFile.type === "application/pdf";
    const thumbUrl = !isPdf ? URL.createObjectURL(normalizedFile) : null;

    pendingItems.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      file: normalizedFile,
      thumbUrl,
      isPdf,
    });
    added += 1;
  }

  if (rejected.length > 0) {
    showToast(`Skipped ${rejected.length} file(s): ${rejected[0]}`, "warning");
  }
  if (added > 0) {
    extractError = "";
  }
  return added;
}

function removePendingItem(itemId) {
  const index = pendingItems.findIndex((item) => item.id === itemId);
  if (index === -1) return;
  revokePendingThumb(pendingItems[index]);
  pendingItems.splice(index, 1);
  renderScanner();
}

async function openReviewPanel() {
  const scannerPanel = $("scanner-panel");
  const reviewPanel = $("review-panel");
  scannerPanel?.classList.add("hidden");
  reviewPanel?.classList.remove("hidden");
  await renderReviewQueue();
}

async function runBatchExtraction() {
  if (isExtracting) return;
  if (pendingItems.length === 0) {
    showToast("Please add at least one invoice image or PDF first.", "warning");
    return;
  }

  isExtracting = true;
  extractError = "";
  renderScanner();

  try {
    const formData = new FormData();
    for (const item of pendingItems) {
      formData.append("files", item.file, item.file.name);
    }

    const drafts = await apiUpload(
      `/api/ocr/extract-batch?use_ai=${useAiEnhancement ? "true" : "false"}`,
      formData
    );

    if (!Array.isArray(drafts) || drafts.length === 0) {
      throw new Error("OCR returned no reviewable invoice drafts.");
    }

    clearPendingItems();
    playChime("scan");
    hapticPulse(12);

    const existingQueue = Array.isArray(state.reviewQueue) ? state.reviewQueue : [];
    const startIndex = existingQueue.length;
    setState({
      reviewQueue: [...existingQueue, ...drafts],
      reviewIndex: startIndex,
    });

    const dupCount = drafts.filter(
      (d) => Array.isArray(d.duplicate_matches) && d.duplicate_matches.length > 0
    ).length;
    const msg =
      dupCount > 0
        ? `Extracted ${drafts.length} draft(s) — ${dupCount} possible duplicate(s) flagged for review.`
        : `Extracted ${drafts.length} invoice draft(s) ready for review.`;
    showToast(msg, dupCount > 0 ? "warning" : "success");

    await openReviewPanel();
  } catch (err) {
    extractError = err?.message || "Failed to extract invoice data. Please try again.";
    showToast(extractError, "error");
  } finally {
    isExtracting = false;
    if (!$("scanner-panel")?.classList.contains("hidden")) {
      renderScanner();
    }
  }
}

function triggerPhoneCameraFallback() {
  const input = $("scanner-camera-fallback-input");
  if (!input) return;
  input.value = "";
  input.click();
}

function openLiveCameraModal() {
  if (!supportsLiveGetUserMedia()) {
    showToast(
      "Live browser camera requires HTTPS or localhost; opening your phone's native camera.",
      "info"
    );
    triggerPhoneCameraFallback();
    return;
  }

  let facingMode = "environment";
  let activeStream = null;
  let capturedInSession = 0;

  const stopStream = () => {
    if (activeStream) {
      for (const track of activeStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      }
      activeStream = null;
    }
  };

  const modalHtml = `
    <div class="camera-modal">
      <div class="camera-viewport">
        <video id="live-camera-video" autoplay playsinline muted></video>
        <div class="scan-frame" aria-hidden="true"></div>
        <div id="live-camera-status" class="badge badge-neutral" style="position:absolute; top:12px; left:12px;">
          Starting camera...
        </div>
      </div>

      <div id="live-camera-error" class="alert-box alert-warning hidden">
        <div>
          <strong>Live camera unavailable</strong>
          <div class="muted" id="live-camera-error-msg" style="font-size:0.82rem; margin-top:2px;"></div>
        </div>
        <button type="button" id="btn-modal-phone-fallback" class="btn btn-primary btn-sm">
          Take Photo with Phone Camera
        </button>
      </div>

      <div class="camera-controls">
        <button type="button" id="btn-switch-camera" class="btn btn-secondary btn-sm">
          Switch Camera
        </button>
        <button type="button" id="btn-camera-shutter" class="camera-shutter" aria-label="Capture Invoice Photo" title="Capture Photo"></button>
        <div class="toolbar-group">
          <span id="camera-session-count" class="badge badge-neutral">0 captured</span>
          <button type="button" id="btn-camera-extract" class="btn btn-primary btn-sm hidden">
            Extract Now
          </button>
          <button type="button" id="btn-camera-done" class="btn btn-outline btn-sm">
            Done
          </button>
        </div>
      </div>
    </div>
  `;

  openModal("Live Invoice Camera", modalHtml, async (dialogEl, closeFn) => {
    const modalRoot = $("modal-root");
    const videoEl = dialogEl.querySelector("#live-camera-video");
    const statusEl = dialogEl.querySelector("#live-camera-status");
    const errorBox = dialogEl.querySelector("#live-camera-error");
    const errorMsgEl = dialogEl.querySelector("#live-camera-error-msg");
    const shutterBtn = dialogEl.querySelector("#btn-camera-shutter");
    const switchBtn = dialogEl.querySelector("#btn-switch-camera");
    const countEl = dialogEl.querySelector("#camera-session-count");
    const extractNowBtn = dialogEl.querySelector("#btn-camera-extract");
    const doneBtn = dialogEl.querySelector("#btn-camera-done");
    const fallbackBtn = dialogEl.querySelector("#btn-modal-phone-fallback");

    let observer = null;
    if (modalRoot) {
      observer = new MutationObserver(() => {
        if (!dialogEl.isConnected) {
          stopStream();
          observer?.disconnect();
        }
      });
      observer.observe(modalRoot, { childList: true });
    }

    const startCamera = async () => {
      stopStream();
      errorBox?.classList.add("hidden");
      if (statusEl) {
        statusEl.textContent = facingMode === "environment" ? "Rear Camera" : "Front Camera";
        statusEl.classList.remove("hidden");
      }
      if (shutterBtn) shutterBtn.disabled = true;

      try {
        activeStream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
          audio: false,
        });

        if (!dialogEl.isConnected) {
          stopStream();
          return;
        }

        if (videoEl) {
          videoEl.srcObject = activeStream;
          await videoEl.play().catch(() => {});
        }
        if (shutterBtn) shutterBtn.disabled = false;
      } catch (err) {
        stopStream();
        if (statusEl) statusEl.classList.add("hidden");
        if (errorMsgEl) {
          errorMsgEl.textContent =
            err?.message ||
            "Permission denied, no camera detected, or insecure context. Use native phone camera instead.";
        }
        errorBox?.classList.remove("hidden");
        if (shutterBtn) shutterBtn.disabled = true;
      }
    };

    switchBtn?.addEventListener("click", () => {
      facingMode = facingMode === "environment" ? "user" : "environment";
      startCamera();
    });

    fallbackBtn?.addEventListener("click", () => {
      stopStream();
      closeFn();
      triggerPhoneCameraFallback();
    });

    doneBtn?.addEventListener("click", () => {
      stopStream();
      closeFn();
      renderScanner();
    });

    extractNowBtn?.addEventListener("click", async () => {
      stopStream();
      closeFn();
      await runBatchExtraction();
    });

    shutterBtn?.addEventListener("click", () => {
      if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) {
        showToast("Camera feed is not ready yet.", "warning");
        return;
      }

      const canvas = document.createElement("canvas");
      canvas.width = videoEl.videoWidth;
      canvas.height = videoEl.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            showToast("Could not capture camera image.", "error");
            return;
          }
          const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
          const file = new File([blob], `camera_invoice_${stamp}.jpg`, {
            type: "image/jpeg",
            lastModified: Date.now(),
          });
          const added = addFilesToQueue([file]);
          if (added > 0) {
            capturedInSession += 1;
            if (countEl) {
              countEl.textContent = `${capturedInSession} captured`;
              countEl.className = "badge badge-success";
            }
            extractNowBtn?.classList.remove("hidden");
            if (extractNowBtn) {
              extractNowBtn.textContent = `Extract (${pendingItems.length})`;
            }
            showToast("Captured invoice photo added to upload queue.", "success");
            renderScanner();
          }
        },
        "image/jpeg",
        0.92
      );
    });

    await startCamera();
  });
}

function getCurrentPortAndScheme() {
  const protocol = window.location.protocol === "https:" ? "https" : "http";
  let port = Number(window.location.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    port = protocol === "https" ? 443 : 80;
  }
  return { port, scheme: protocol };
}

async function openConnectPhoneQrModal() {
  const { port, scheme } = getCurrentPortAndScheme();
  let qrBlobUrl = "";

  const revokeQr = () => {
    if (qrBlobUrl) {
      try {
        URL.revokeObjectURL(qrBlobUrl);
      } catch {
        // Ignore
      }
      qrBlobUrl = "";
    }
  };

  const modalHtml = `
    <div style="display:flex; flex-direction:column; align-items:center; gap:14px; text-align:center;">
      <p class="muted" style="margin:0; font-size:0.88rem;">
        Scan this QR code from your phone on the same Wi-Fi / LAN to open InvoiceIQ and capture receipts directly from your phone camera.
      </p>
      <div id="qr-preview-box" style="width:236px; height:236px; border:1px solid var(--border); border-radius:var(--radius-md); background:#ffffff; display:flex; align-items:center; justify-content:center; padding:10px;">
        <span class="spinner" aria-label="Loading QR code"></span>
      </div>
      <div style="width:100%; display:flex; flex-direction:column; gap:8px;">
        <div class="input-with-action">
          <input type="text" id="qr-lan-url-input" class="form-control mono" readonly value="Detecting LAN URL..." aria-label="LAN URL" />
          <button type="button" id="btn-copy-lan-url" class="btn btn-secondary btn-sm">Copy URL</button>
        </div>
        <div class="alert-box alert-info" style="text-align:left; font-size:0.8rem;">
          <span>
            Note: Over plain HTTP LAN on mobile, browsers automatically use your phone's native camera capture (<code>Take Photo with Phone Camera</code>).
          </span>
        </div>
      </div>
    </div>
  `;

  openModal("Connect Phone via QR", modalHtml, async (dialogEl) => {
    const modalRoot = $("modal-root");
    if (modalRoot) {
      const observer = new MutationObserver(() => {
        if (!dialogEl.isConnected) {
          revokeQr();
          observer.disconnect();
        }
      });
      observer.observe(modalRoot, { childList: true });
    }

    const qrBox = dialogEl.querySelector("#qr-preview-box");
    const urlInput = dialogEl.querySelector("#qr-lan-url-input");
    const copyBtn = dialogEl.querySelector("#btn-copy-lan-url");

    copyBtn?.addEventListener("click", async () => {
      const urlVal = urlInput?.value || "";
      if (!urlVal) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(urlVal);
        } else {
          urlInput.select();
          document.execCommand("copy");
        }
        showToast("LAN URL copied to clipboard.", "success");
      } catch {
        showToast("Could not copy URL automatically; please copy manually.", "warning");
      }
    });

    try {
      const [info, blobUrl] = await Promise.all([
        apiGet("/api/utils/network-info", { port, scheme }),
        fetchAuthBlobUrl(`/api/utils/lan-qr?port=${encodeURIComponent(port)}&scheme=${encodeURIComponent(scheme)}`),
      ]);
      if (!dialogEl.isConnected) {
        URL.revokeObjectURL(blobUrl);
        return;
      }
      qrBlobUrl = blobUrl;
      if (urlInput && info?.lan_url) {
        urlInput.value = info.lan_url;
      }
      if (qrBox) {
        qrBox.innerHTML = `<img src="${escapeHtml(qrBlobUrl)}" alt="LAN QR code for mobile invoice upload" style="width:100%; height:100%; object-fit:contain;" />`;
      }
    } catch (err) {
      if (qrBox) {
        qrBox.innerHTML = `<span class="muted" style="font-size:0.84rem;">${escapeHtml(
          err?.message || "Failed to generate QR code."
        )}</span>`;
      }
      if (urlInput) {
        urlInput.value = window.location.origin;
      }
    }
  });
}

/**
 * Initialize scanner lifecycle listeners once on app bootstrap.
 */
export function initScanner() {
  if (initialized) return;
  initialized = true;

  subscribe((nextState) => {
    if (!nextState.user) {
      closeModal();
      clearPendingItems();
      isExtracting = false;
      extractError = "";
    }
  });
}

/**
 * Ingest files dropped anywhere on the browser window via global_drop.js.
 * @param {File[]|FileList} fileList
 */
export async function ingestExternalFiles(fileList) {
  if (!fileList || fileList.length === 0) return;
  const added = addFilesToQueue(fileList);
  if (added === 0) return;
  playChime("pop");
  await renderScanner();
  if (!isExtracting && pendingItems.length > 0) {
    await runBatchExtraction();
  }
}

/**
 * Render the multi-file upload, camera scanner, and pending queue UI into #scanner-panel.
 */
export async function renderScanner() {
  const scannerPanel = $("scanner-panel");
  const reviewPanel = $("review-panel");
  if (!scannerPanel) return;

  const queueCount = Array.isArray(state.reviewQueue) ? state.reviewQueue.length : 0;
  if (queueCount === 0) {
    reviewPanel?.classList.add("hidden");
    if (reviewPanel) reviewPanel.innerHTML = "";
    scannerPanel.classList.remove("hidden");
  }

  const liveCameraSupported = supportsLiveGetUserMedia();

  const resumeBannerHtml =
    queueCount > 0
      ? `
        <div class="alert-box alert-info" role="status">
          <div>
            <strong>Pending Review Queue</strong>
            <div class="muted" style="font-size:0.83rem;">
              You have ${queueCount} extracted invoice draft${queueCount === 1 ? "" : "s"} waiting for confirmation.
            </div>
          </div>
          <button type="button" id="btn-resume-review" class="btn btn-primary btn-sm">
            Resume Review Queue (${queueCount} pending)
          </button>
        </div>
      `
      : "";

  const errorBannerHtml = extractError
    ? `
      <div class="alert-box alert-danger" role="alert">
        <span>${escapeHtml(extractError)}</span>
        <button type="button" id="btn-dismiss-extract-err" class="btn btn-ghost btn-xs">&times;</button>
      </div>
    `
    : "";

  const cameraButtonHtml = liveCameraSupported
    ? `
      <button type="button" id="btn-open-camera" class="btn btn-secondary" ${isExtracting ? "disabled" : ""}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
          <circle cx="12" cy="13" r="4" />
        </svg>
        <span>Open Live Camera</span>
      </button>
    `
    : `
      <button type="button" id="btn-camera-fallback" class="btn btn-secondary" ${isExtracting ? "disabled" : ""}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
          <circle cx="12" cy="13" r="4" />
        </svg>
        <span>Take Photo with Phone Camera</span>
      </button>
    `;

  const queueItemsHtml = pendingItems
    .map((item) => {
      const thumbHtml = item.isPdf
        ? `<div class="file-thumb" style="display:flex; align-items:center; justify-content:center; font-size:0.7rem; font-weight:700; color:var(--danger);">PDF</div>`
        : `<img class="file-thumb" src="${escapeHtml(item.thumbUrl || "")}" alt="${escapeHtml(item.file.name)}" />`;

      return `
        <div class="upload-queue-item" data-file-id="${escapeHtml(item.id)}">
          <div style="display:flex; align-items:center; gap:12px; min-width:0; flex:1;">
            ${thumbHtml}
            <div style="min-width:0; flex:1;">
              <div style="font-weight:600; font-size:0.9rem; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                ${escapeHtml(item.file.name)}
              </div>
              <div class="muted" style="font-size:0.78rem;">
                ${escapeHtml(formatBytes(item.file.size))} &middot; ${item.isPdf ? "PDF Document" : "Image"}
              </div>
            </div>
          </div>
          <div class="toolbar-group">
            <span class="badge ${item.isPdf ? "badge-primary" : "badge-neutral"}">
              ${item.isPdf ? "PDF" : "IMAGE"}
            </span>
            <button
              type="button"
              class="btn btn-ghost btn-xs"
              data-remove-file="${escapeHtml(item.id)}"
              aria-label="Remove ${escapeHtml(item.file.name)}"
              ${isExtracting ? "disabled" : ""}
            >
              Remove
            </button>
          </div>
        </div>
      `;
    })
    .join("");

  const queueCardHtml =
    pendingItems.length > 0
      ? `
        <div class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">Ready to Extract (${pendingItems.length} file${pendingItems.length === 1 ? "" : "s"})</h2>
              <p class="card-subtitle">Files stay in temporary staging until you confirm &amp; save each invoice.</p>
            </div>
            <button type="button" id="btn-clear-files" class="btn btn-ghost btn-sm" ${isExtracting ? "disabled" : ""}>
              Clear All
            </button>
          </div>
          <div class="card-body" style="display:flex; flex-direction:column; gap:14px;">
            <div class="upload-queue-list">${queueItemsHtml}</div>
            ${
              isExtracting
                ? (() => {
                    const firstThumb = pendingItems.find((i) => !i.isPdf && i.thumbUrl)?.thumbUrl || "";
                    return `
                      <div class="laser-stage" role="status">
                        <div class="laser-preview-box">
                          ${
                            firstThumb
                              ? `<img src="${escapeHtml(firstThumb)}" alt="Scanning receipt" />`
                              : `<div style="width:100%; height:100%; display:flex; align-items:center; justify-content:center; color:#0f172a; font-family:var(--font-mono); font-size:0.72rem; font-weight:700;">PDF</div>`
                          }
                          <div class="laser-line" aria-hidden="true"></div>
                        </div>
                        <div style="display:flex; flex-direction:column; gap:4px;">
                          <strong style="font-size:0.9rem;">Scanning ${pendingItems.length} invoice${pendingItems.length === 1 ? "" : "s"}…</strong>
                          <span class="muted" style="font-size:0.8rem;">
                            Reading text locally, parsing GSTIN/line items, categorizing, and checking for duplicates.
                          </span>
                          <span class="badge badge-primary" style="align-self:flex-start; margin-top:2px;">Zero Auto-Save • Staging Only</span>
                        </div>
                      </div>
                    `;
                  })()
                : ""
            }
          </div>
          <div class="card-footer">
            <label class="checkbox-label">
              <input type="checkbox" id="scanner-use-ai" ${useAiEnhancement ? "checked" : ""} ${isExtracting ? "disabled" : ""} />
              <span>Use Vision AI enhancement (if API key configured)</span>
            </label>
            <button type="button" id="btn-extract-batch" class="btn btn-primary" ${isExtracting ? "disabled" : ""}>
              ${
                isExtracting
                  ? `<span class="spinner" style="width:15px; height:15px; border-width:2px; border-top-color:#fff;" aria-hidden="true"></span><span>Extracting...</span>`
                  : `<span>Extract &amp; Review (${pendingItems.length})</span>`
              }
            </button>
          </div>
        </div>
      `
      : "";

  scannerPanel.innerHTML = `
    <div style="display:flex; flex-direction:column; gap:18px;">
      <div class="guided-ribbon" aria-label="Invoice capture progress">
        <div class="guided-step is-active">
          <span class="guided-step-num">1</span>
          <span>Drop or Capture</span>
        </div>
        <div class="guided-line" aria-hidden="true"></div>
        <div class="guided-step">
          <span class="guided-step-num">2</span>
          <span>Quick Verify</span>
        </div>
        <div class="guided-line" aria-hidden="true"></div>
        <div class="guided-step">
          <span class="guided-step-num">3</span>
          <span>Saved &amp; Tracked</span>
        </div>
      </div>
      ${resumeBannerHtml}
      ${errorBannerHtml}

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Scan &amp; Upload Invoices</h2>
            <p class="card-subtitle">
              Batch upload JPG, PNG, WEBP, or PDF invoices, snap directly from your camera, or pair a mobile phone via QR.
            </p>
          </div>
          <div class="toolbar-group">
            <button type="button" id="btn-connect-phone-qr" class="btn btn-outline btn-sm" ${isExtracting ? "disabled" : ""}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="3" y="3" width="7" height="7" />
                <rect x="14" y="3" width="7" height="7" />
                <rect x="3" y="14" width="7" height="7" />
                <path d="M14 14h3v3h-3zM17 17h4v4h-4zM14 20h1" />
              </svg>
              <span>Connect Phone (QR)</span>
            </button>
          </div>
        </div>

        <div class="card-body">
          <div id="scanner-dropzone" class="dropzone" tabindex="0" role="region" aria-label="Invoice upload dropzone">
            <div class="dropzone-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:26px; height:26px;">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" y1="3" x2="12" y2="15" />
              </svg>
            </div>
            <div>
              <h3 style="margin:0 0 4px; font-size:1.05rem;">Drag &amp; drop invoices or receipts here</h3>
              <p class="muted" style="margin:0; font-size:0.86rem;">
                Supports JPG, PNG, WEBP, and multi-page PDF files up to 15 MB each.
              </p>
            </div>

            <div class="dropzone-actions">
              <button type="button" id="btn-select-files" class="btn btn-primary" ${isExtracting ? "disabled" : ""}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                </svg>
                <span>Select Files</span>
              </button>
              ${cameraButtonHtml}
            </div>

            ${
              !liveCameraSupported
                ? `<p class="muted" style="margin:4px 0 0; font-size:0.78rem;">
                    Plain HTTP LAN context detected &mdash; phone camera button opens your device's native camera automatically.
                  </p>`
                : ""
            }

            <input
              type="file"
              id="scanner-file-input"
              class="sr-only"
              accept=".jpg,.jpeg,.png,.webp,.pdf"
              multiple
            />
            <input
              type="file"
              id="scanner-camera-fallback-input"
              class="sr-only"
              accept="image/*"
              capture="environment"
            />
          </div>
        </div>
      </div>

      ${queueCardHtml}
    </div>
  `;

  // Bind events
  const fileInput = $("scanner-file-input");
  const cameraFallbackInput = $("scanner-camera-fallback-input");
  const dropzone = $("scanner-dropzone");

  $("btn-resume-review")?.addEventListener("click", () => {
    openReviewPanel();
  });

  $("btn-dismiss-extract-err")?.addEventListener("click", () => {
    extractError = "";
    renderScanner();
  });

  $("btn-select-files")?.addEventListener("click", () => {
    if (isExtracting || !fileInput) return;
    fileInput.value = "";
    fileInput.click();
  });

  fileInput?.addEventListener("change", () => {
    const added = addFilesToQueue(fileInput.files);
    if (added > 0) {
      renderScanner();
    }
  });

  cameraFallbackInput?.addEventListener("change", () => {
    const added = addFilesToQueue(cameraFallbackInput.files);
    if (added > 0) {
      showToast("Phone camera photo added to upload queue.", "success");
      renderScanner();
    }
  });

  $("btn-open-camera")?.addEventListener("click", () => {
    if (isExtracting) return;
    openLiveCameraModal();
  });

  $("btn-camera-fallback")?.addEventListener("click", () => {
    if (isExtracting) return;
    triggerPhoneCameraFallback();
  });

  $("btn-connect-phone-qr")?.addEventListener("click", () => {
    openConnectPhoneQrModal();
  });

  if (dropzone) {
    dropzone.addEventListener("dragenter", (event) => {
      event.preventDefault();
      if (!isExtracting) dropzone.classList.add("drag-over");
    });

    dropzone.addEventListener("dragover", (event) => {
      event.preventDefault();
      if (!isExtracting) dropzone.classList.add("drag-over");
    });

    dropzone.addEventListener("dragleave", (event) => {
      if (!dropzone.contains(event.relatedTarget)) {
        dropzone.classList.remove("drag-over");
      }
    });

    dropzone.addEventListener("drop", (event) => {
      event.preventDefault();
      dropzone.classList.remove("drag-over");
      if (isExtracting) return;
      const files = event.dataTransfer?.files;
      const added = addFilesToQueue(files);
      if (added > 0) {
        renderScanner();
      }
    });
  }

  scannerPanel.querySelectorAll("[data-remove-file]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (isExtracting) return;
      const fileId = btn.getAttribute("data-remove-file");
      if (fileId) removePendingItem(fileId);
    });
  });

  $("btn-clear-files")?.addEventListener("click", () => {
    if (isExtracting) return;
    clearPendingItems();
    extractError = "";
    renderScanner();
  });

  $("scanner-use-ai")?.addEventListener("change", (event) => {
    useAiEnhancement = Boolean(event.target?.checked);
  });

  $("btn-extract-batch")?.addEventListener("click", () => {
    runBatchExtraction();
  });
}
