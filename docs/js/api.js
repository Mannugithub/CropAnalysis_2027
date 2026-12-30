/**
 * Static browser-mode API adapter for GitHub Pages.
 * Exposes the exact same functions as api.js so step2_analysis.js runs
 * unchanged with ZERO backend server!
 */
import {
  BATCH_PALETTE,
  DEFAULT_CROP_CLASSES,
  RULE_PRESETS,
  applyRuleFilter,
  computeSimilarityMatch,
  computeSimilarityMultiMatch,
  computeTwdtwMatch,
  computeTwdtwMultiMatch,
  exportMappingFile,
  generateDemoDataset,
  generateKaggleNotebookDownload,
  parseUploadedFile,
  reloadLastTable,
  synthesizeDecisionTree,
import {
  inspectRasterBrowser,
  integrateBrowserRaster,
  loadMappingBrowser,
  setMappingFromStep2State,
  validateBrowserIntegration,
} from "./raster_engine.js";

export async function apiJson(url, options = {}) {
  const body = options.body || {};
  if (url === "/api/health") {
    return { status: "ok", app: "Crop Spectral Studio (GitHub Pages)", gpu: { has_cupy: false, has_cuda_xgb: false, device_name: "Browser JS", mode: "static" }, has_samples: true };
  }
  if (url.startsWith("/api/presets")) {
    return { default_crop_classes: DEFAULT_CROP_CLASSES, batch_palette: BATCH_PALETTE, rule_presets: RULE_PRESETS };
  }
  if (url === "/api/files") {
    return { samples: { tables: [{ name: "demo_150_rabi_clusters.xlsx", path: "__DEMO_150__" }], rasters: [] } };
  }
  if (url === "/api/step2/load-path") {
    if (body.file_path === "__DEMO_150__") return generateDemoDataset(150);
    return reloadLastTable({
      id_col: body.id_col,
      area_col: body.area_col,
      ndvi_cols: body.ndvi_cols,
      vh_cols: body.vh_cols,
    });
  }
  if (url === "/api/step2/filter") return applyRuleFilter(body);
  if (url === "/api/step2/similarity") return computeSimilarityMatch(body);
  if (url === "/api/step2/similarity-multi") return computeSimilarityMultiMatch(body);
  if (url === "/api/step2/twdtw") return computeTwdtwMatch(body);
  if (url === "/api/step2/twdtw-multi") return computeTwdtwMultiMatch(body);
  if (url === "/api/step2/synthesize") return synthesizeDecisionTree(body);
  if (url === "/api/step2/save-for-step3") {
    const dl = exportMappingFile({ ...body, format: "csv" });
    setMappingFromStep2State({
      clusters: body.clusters,
      assignments: body.assignments,
      cropClasses: body.crop_classes,
      filename: dl.name,
    });
    return { csv_path: dl.name, xlsx_path: dl.name, summary: [] };
  }
  if (url === "/api/step3/validate") {
    return validateBrowserIntegration();
  }
  if (url === "/api/step3/integrate") {
    const res = await integrateBrowserRaster({
      outPrefix: body.out_prefix,
      fallbackCode: body.fallback_code,
    });
    return { job_id: "__BROWSER_DONE__", __direct_result: res };
  }
  throw new Error("This action (STAC satellite download / live disk .img polling) requires running the local Python backend (start_app.bat). Step 2, Step 3 (≤250 MB GeoTIFF), and DES Explorer run 100% in-browser on GitHub Pages!");
}

export async function apiUpload(url, file, extraFields = {}, onStatus) {
  if (url === "/api/step2/upload") {
    return parseUploadedFile(file);
  }
  if (url === "/api/step3/upload-raster") {
    return inspectRasterBrowser(file, onStatus);
  }
  if (url === "/api/step3/upload-mapping") {
    return loadMappingBrowser(file);
  }
  throw new Error("Vector/live disk uploads for Step 1 & live ERDAS polling require the local Python backend.");
}

export async function apiDownloadPost(url, body) {
  if (url === "/api/step2/export") return exportMappingFile(body);
  if (url === "/api/step1/export-kaggle-notebook") return generateKaggleNotebookDownload(body);
  throw new Error("Requires local Python backend.");
}

export function toast(message, kind = "info", ms = 3600) {
  const stack = document.getElementById("toastStack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

export async function pollJob() {
  throw new Error("Background raster jobs require the local Python backend.");
}

export function dlUrl(path) {
  return `#${encodeURIComponent(path)}`;
}
