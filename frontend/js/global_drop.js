/**
 * Global window drag-and-drop invoice overlay.
 * Drop JPG, PNG, WEBP, or PDF files anywhere in the app to jump directly into OCR Scan & Review.
 */

import { navigateTo, showToast } from "./app.js";
import { state } from "./state.js";

let initialized = false;
let dragDepth = 0;

function hasFilePayload(event) {
  const types = event?.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes("Files");
}

function setOverlayVisible(visible) {
  const overlay = document.getElementById("global-drop-overlay");
  if (!overlay) return;
  overlay.classList.toggle("hidden", !visible);
  overlay.setAttribute("aria-hidden", String(!visible));
}

export function initGlobalDrop(onFilesDropped) {
  if (initialized) return;
  initialized = true;

  window.addEventListener("dragenter", (event) => {
    if (!state.user || !hasFilePayload(event)) return;
    // Let local dropzone highlight cleanly if already on scan view without forcing flicker
    event.preventDefault();
    dragDepth += 1;
    setOverlayVisible(true);
  });

  window.addEventListener("dragover", (event) => {
    if (!state.user || !hasFilePayload(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
  });

  window.addEventListener("dragleave", (event) => {
    if (!state.user) return;
    if (dragDepth > 0) dragDepth -= 1;
    if (dragDepth === 0 || (event.clientX === 0 && event.clientY === 0)) {
      dragDepth = 0;
      setOverlayVisible(false);
    }
  });

  window.addEventListener("drop", async (event) => {
    if (!state.user || !hasFilePayload(event)) return;
    event.preventDefault();
    dragDepth = 0;
    setOverlayVisible(false);

    const files = Array.from(event.dataTransfer?.files || []);
    if (files.length === 0) return;

    try {
      await navigateTo("scan");
      if (typeof onFilesDropped === "function") {
        await onFilesDropped(files);
      }
    } catch (err) {
      showToast(err.message || "Could not ingest dropped files.", "error");
    }
  });

  window.addEventListener("blur", () => {
    dragDepth = 0;
    setOverlayVisible(false);
  });
}
