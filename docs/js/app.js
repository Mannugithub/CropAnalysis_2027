import { apiJson, toast } from "./api.js";
import { state } from "./state.js";
import { initStep1 } from "./step1_stac.js";
import { initStep2, loadStep2FromPath, resizeStep2Charts } from "./step2_analysis.js";
import { initStep3, setStep3Mapping, setStep3Raster } from "./step3_integrate.js";
import { initStep4, resizeStep4Charts } from "./step4_des_live.js";

function switchStep(stepId) {
  document.querySelectorAll("#stepNav .step-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.step === stepId);
  });
  document.querySelectorAll("#mobileStepNav .mbn-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.step === stepId);
  });
  document.querySelectorAll(".step-section").forEach((s) => {
    s.classList.toggle("active", s.id === stepId);
  });
  if (stepId === "step2") setTimeout(resizeStep2Charts, 40);
  if (stepId === "step4") setTimeout(resizeStep4Charts, 40);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function initPwaAndMobile() {
  // Sync mobile bottom nav
  document.querySelectorAll("#mobileStepNav .mbn-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchStep(btn.dataset.step));
  });

  // Register offline Service Worker (GitHub Pages / HTTPS)
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  // Android Chrome "Install App" prompt button
  let deferredPrompt = null;
  const installBtn = document.getElementById("btnInstallApp");
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e;
    if (installBtn) installBtn.style.display = "inline-flex";
  });
  installBtn?.addEventListener("click", async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    const res = await deferredPrompt.userChoice;
    if (res?.outcome === "accepted") toast("App installed to your home screen!", "ok");
    deferredPrompt = null;
    installBtn.style.display = "none";
  });
  window.addEventListener("appinstalled", () => {
    if (installBtn) installBtn.style.display = "none";
  });
}

async function boot() {
  initPwaAndMobile();
  document.querySelectorAll("#stepNav .step-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchStep(btn.dataset.step));
  });

  // Load presets + GPU health
  try {
    const [health, presets] = await Promise.all([
      apiJson("/api/health"),
      apiJson("/api/presets"),
    ]);
    const pill = document.getElementById("gpuPill");
    if (health.gpu?.mode === "static") {
      pill.textContent = "GitHub Pages · Browser Mode";
      pill.style.color = "#6ee7b7";
      pill.style.borderColor = "rgba(16,185,129,.4)";
      pill.style.background = "rgba(16,185,129,.12)";
    } else if (health.gpu?.has_cupy || health.gpu?.has_cuda_xgb) {
      pill.textContent = `GPU: ${health.gpu.device_name}`;
    } else {
      pill.textContent = "CPU Fast Mode";
      pill.style.color = "#93c5fd";
      pill.style.borderColor = "rgba(59,130,246,.35)";
      pill.style.background = "rgba(59,130,246,.12)";
    }
    if (presets.default_crop_classes) state.cropClasses = presets.default_crop_classes;
    if (presets.batch_palette) state.batchPalette = presets.batch_palette;
    if (presets.rule_presets) state.rulePresets = presets.rule_presets;
  } catch (err) {
    toast(`Backend connection warning: ${err.message}`, "warn");
  }

  initStep1({
    onLoadToStep2: async (csvPath) => {
      switchStep("step2");
      await loadStep2FromPath(csvPath);
    },
    onSendRasterToStep3: (tifPath) => {
      setStep3Raster(tifPath, tifPath.split(/[\\/]/).pop());
      switchStep("step3");
    },
  });

  initStep2({
    onSendMappingToStep3: (csvPath) => {
      setStep3Mapping(csvPath, csvPath.split(/[\\/]/).pop());
      switchStep("step3");
    },
  });

  initStep3();
  initStep4();

  // One-click Demo button (loads synthetic 150-cluster Rabi Excel + GeoTIFF!)
  document.getElementById("btnLoadSample").addEventListener("click", async () => {
    try {
      const files = await apiJson("/api/files");
      const sampleXlsx = files.samples.tables.find((f) => f.name.includes("150_clusters.xlsx"))
        || files.samples.tables[0];
      const sampleTif = files.samples.rasters[0];
      if (!sampleXlsx) {
        return toast("Sample files not generated yet. Run scripts/generate_sample_data.py", "warn");
      }
      switchStep("step2");
      await loadStep2FromPath(sampleXlsx.path);
      if (sampleTif) {
        setStep3Raster(sampleTif.path, `${sampleTif.name} (Demo 150c raster)`);
      }
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

boot();
