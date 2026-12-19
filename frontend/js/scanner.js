/**
 * Minimal invoice uploader & camera capture screen.
 */

import { apiGet, apiUpload, fetchAuthBlobUrl } from "./api.js";
import { openModal, showToast } from "./app.js";
import { renderReviewQueue } from "./review.js";
import { escapeHtml, setState, state } from "./state.js";

const ACCEPTED_EXT = [".jpg", ".jpeg", ".png", ".webp", ".pdf"];
let selectedFiles = [];
let previewUrls = new Map();
let extracting = false;
let initialized = false;
let activeStream = null;

function $(id) {
  return document.getElementById(id);
}

function isSupported(file) {
  const name = String(file?.name || "").toLowerCase();
  return ACCEPTED_EXT.some((ext) => name.endsWith(ext));
}

function addFiles(fileList) {
  const list = [...(fileList || [])];
  let skipped = 0;
  for (const file of list) {
    if (!isSupported(file)) {
      skipped += 1;
      continue;
    }
    const id = `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 6)}`;
    selectedFiles.push({ id, file });
    if (file.type?.startsWith("image/")) {
      previewUrls.set(id, URL.createObjectURL(file));
    }
  }
  if (skipped > 0) showToast("Only JPG, PNG, WEBP, and PDF files are supported.", "warning");
  renderScanner();
}

function removeFile(id) {
  selectedFiles = selectedFiles.filter((f) => f.id !== id);
  const url = previewUrls.get(id);
  if (url) {
    URL.revokeObjectURL(url);
    previewUrls.delete(id);
  }
  renderScanner();
}

function clearFiles() {
  for (const url of previewUrls.values()) URL.revokeObjectURL(url);
  previewUrls.clear();
  selectedFiles = [];
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return "0 KB";
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function stopCamera() {
  if (activeStream) {
    activeStream.getTracks().forEach((t) => t.stop());
    activeStream = null;
  }
}

async function openCameraModal() {
  if (!navigator.mediaDevices?.getUserMedia) {
    $("scanner-camera-input")?.click();
    return;
  }

  openModal(
    "Take Photo",
    `<div class="form-stack">
      <video id="cam-video" class="camera-video" autoplay playsinline muted></video>
      <div class="row-between">
        <button type="button" class="btn btn-secondary btn-sm" id="cam-qr-btn">Phone QR</button>
        <button type="button" class="btn btn-primary btn-sm" id="cam-capture-btn">Capture</button>
      </div>
      <div id="cam-qr-slot" class="hidden" style="text-align:center;"></div>
    </div>`,
    async (dialog, closeFn) => {
      const video = dialog.querySelector("#cam-video");
      try {
        activeStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        if (video) video.srcObject = activeStream;
      } catch {
        stopCamera();
        closeFn();
        $("scanner-camera-input")?.click();
        return;
      }

      const observer = new MutationObserver(() => {
        if (!dialog.isConnected) {
          stopCamera();
          observer.disconnect();
        }
      });
      observer.observe(document.getElementById("modal-root"), { childList: true });

      dialog.querySelector("#cam-capture-btn")?.addEventListener("click", () => {
        if (!video || !video.videoWidth) return;
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext("2d").drawImage(video, 0, 0);
        canvas.toBlob(
          (blob) => {
            if (!blob) return;
            const file = new File([blob], `camera-${Date.now()}.jpg`, { type: "image/jpeg" });
            stopCamera();
            closeFn();
            addFiles([file]);
          },
          "image/jpeg",
          0.92
        );
      });

      dialog.querySelector("#cam-qr-btn")?.addEventListener("click", async () => {
        const slot = dialog.querySelector("#cam-qr-slot");
        if (!slot) return;
        try {
          const port = Number(window.location.port || (window.location.protocol === "https:" ? 443 : 80));
          const scheme = window.location.protocol === "https:" ? "https" : "http";
          const info = await apiGet("/api/utils/network-info", { port, scheme });
          const url = await fetchAuthBlobUrl(`/api/utils/lan-qr?port=${port}&scheme=${scheme}`);
          slot.classList.remove("hidden");
          slot.innerHTML = `<img src="${url}" alt="LAN QR" style="width:160px;height:160px;margin:8px auto;" /><div class="muted mono" style="font-size:0.75rem;">${escapeHtml(info?.recommended_url || "")}</div>`;
        } catch {
          showToast("Could not generate QR code.", "error");
        }
      });
    }
  );
}

async function runExtraction() {
  if (extracting || selectedFiles.length === 0) return;
  extracting = true;
  renderScanner();

  try {
    const fd = new FormData();
    for (const item of selectedFiles) {
      fd.append("files", item.file, item.file.name);
    }
    const drafts = await apiUpload("/api/ocr/extract-batch", fd);
    const list = Array.isArray(drafts) ? drafts : [];
    if (list.length === 0) {
      throw new Error("No invoices could be extracted.");
    }
    clearFiles();
    extracting = false;
    setState({ reviewQueue: list, reviewIndex: 0 });
    $("scanner-panel")?.classList.add("hidden");
    $("review-panel")?.classList.remove("hidden");
    await renderReviewQueue();
  } catch (err) {
    extracting = false;
    renderScanner();
    showToast(err.message || "Extraction failed.", "error");
  }
}

export function initScanner() {
  if (initialized) return;
  initialized = true;
}

export async function renderScanner() {
  const panel = $("scanner-panel");
  if (!panel) return;

  panel.innerHTML = `
    <div class="card" style="max-width:680px; margin:0 auto;">
      <input type="file" id="scanner-file-input" class="sr-only" accept=".jpg,.jpeg,.png,.webp,.pdf" multiple />
      <input type="file" id="scanner-camera-input" class="sr-only" accept="image/*" capture="environment" />

      <div id="scanner-dropzone" class="dropzone" tabindex="0" role="button" aria-label="Upload invoice files">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="17 8 12 3 7 8" />
          <line x1="12" y1="3" x2="12" y2="15" />
        </svg>
        <strong>Drop invoice files or click to browse</strong>
        <span class="muted" style="font-size:0.8rem;">JPG, PNG, PDF</span>
        <div class="row-wrap" style="margin-top:6px;">
          <button type="button" id="btn-choose-files" class="btn btn-secondary btn-sm">Choose Files</button>
          <button type="button" id="btn-open-camera" class="btn btn-secondary btn-sm">Take Photo</button>
        </div>
      </div>

      ${
        selectedFiles.length > 0
          ? `<div class="form-stack" style="margin-top:16px;">
              ${selectedFiles
                .map((item) => {
                  const thumb = previewUrls.get(item.id);
                  return `
                    <div class="file-row">
                      <div class="row-wrap" style="min-width:0;">
                        ${thumb ? `<img class="file-thumb" src="${thumb}" alt="" />` : `<div class="file-thumb" style="display:flex;align-items:center;justify-content:center;font-size:0.68rem;font-weight:600;">PDF</div>`}
                        <div style="min-width:0;">
                          <div style="font-weight:550; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(item.file.name)}</div>
                          <div class="muted" style="font-size:0.75rem;">${escapeHtml(formatBytes(item.file.size))}</div>
                        </div>
                      </div>
                      <button type="button" class="btn btn-ghost btn-xs" data-remove-file="${escapeHtml(item.id)}" ${extracting ? "disabled" : ""}>Remove</button>
                    </div>`;
                })
                .join("")}

              <div class="row-between" style="margin-top:4px;">
                <button type="button" id="btn-clear-files" class="btn btn-ghost btn-sm" ${extracting ? "disabled" : ""}>Clear</button>
                <button type="button" id="btn-extract-batch" class="btn btn-primary" ${extracting ? "disabled" : ""}>
                  ${extracting ? `<span class="spinner"></span><span>Extracting...</span>` : `Extract Details`}
                </button>
              </div>
            </div>`
          : ""
      }
    </div>
  `;

  const dz = panel.querySelector("#scanner-dropzone");
  const fileInput = panel.querySelector("#scanner-file-input");
  const camInput = panel.querySelector("#scanner-camera-input");

  dz?.addEventListener("click", (e) => {
    if (e.target.closest("button")) return;
    fileInput?.click();
  });
  dz?.addEventListener("dragover", (e) => {
    e.preventDefault();
    dz.classList.add("is-dragover");
  });
  dz?.addEventListener("dragleave", () => dz.classList.remove("is-dragover"));
  dz?.addEventListener("drop", (e) => {
    e.preventDefault();
    dz.classList.remove("is-dragover");
    addFiles(e.dataTransfer?.files);
  });

  panel.querySelector("#btn-choose-files")?.addEventListener("click", () => fileInput?.click());
  panel.querySelector("#btn-open-camera")?.addEventListener("click", () => openCameraModal());
  fileInput?.addEventListener("change", (e) => {
    addFiles(e.target.files);
    e.target.value = "";
  });
  camInput?.addEventListener("change", (e) => {
    addFiles(e.target.files);
    e.target.value = "";
  });

  panel.querySelectorAll("[data-remove-file]").forEach((btn) =>
    btn.addEventListener("click", () => removeFile(btn.dataset.removeFile))
  );
  panel.querySelector("#btn-clear-files")?.addEventListener("click", () => {
    clearFiles();
    renderScanner();
  });
  panel.querySelector("#btn-extract-batch")?.addEventListener("click", runExtraction);
}
