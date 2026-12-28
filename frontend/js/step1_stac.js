import { apiDownloadPost, apiJson, apiUpload, dlUrl, pollJob, toast } from "./api.js";
import { state } from "./state.js";

export function initStep1({ onLoadToStep2, onSendRasterToStep3 }) {
  const aoiInput = document.getElementById("s1AoiFile");
  const aoiInfo = document.getElementById("s1AoiInfo");
  const stateSel = document.getElementById("s1StateField");
  const distSel = document.getElementById("s1DistField");
  const maskMode = document.getElementById("s1MaskMode");
  const maskRow = document.getElementById("s1MaskUploadRow");
  const maskFile = document.getElementById("s1MaskFile");
  const btnRun = document.getElementById("btnRunStep1");
  const btnAEF = document.getElementById("btnRunAEFMask");
  const btnKaggle = document.getElementById("btnExportKaggle");

  maskMode.addEventListener("change", () => {
    maskRow.style.display = maskMode.value === "upload" ? "flex" : "none";
  });

  aoiInput.addEventListener("change", async () => {
    const file = aoiInput.files?.[0];
    if (!file) return;
    try {
      aoiInfo.textContent = "Uploading & inspecting vector boundary…";
      const res = await apiUpload("/api/step1/upload-aoi", file);
      state.step1.aoiPath = res.upload_path;
      stateSel.innerHTML = res.columns.map((c) => `<option value="${c}" ${c === res.state_guess ? "selected" : ""}>${c}</option>`).join("");
      distSel.innerHTML = res.columns.map((c) => `<option value="${c}" ${c === res.district_guess ? "selected" : ""}>${c}</option>`).join("");
      if (res.suggested_epsg) {
        document.getElementById("s1Epsg").placeholder = `Auto (${res.suggested_epsg}, zone ${res.utm_zone})`;
      }
      aoiInfo.textContent = `${file.name}: ${res.feature_count} feature(s) | ${res.crs} | Auto UTM ${res.suggested_epsg}`;
      toast(`AOI loaded: ${res.feature_count} feature(s)`, "ok");
    } catch (err) {
      aoiInfo.textContent = `Error: ${err.message}`;
      toast(err.message, "err");
    }
  });

  maskFile.addEventListener("change", async () => {
    const file = maskFile.files?.[0];
    if (!file) return;
    try {
      const res = await apiUpload("/api/step1/upload-mask", file);
      state.step1.maskPath = res.mask_path;
      toast(`Custom mask uploaded: ${res.filename}`, "ok");
    } catch (err) {
      toast(err.message, "err");
    }
  });

  function updateJobUI(job) {
    const p = job.progress || {};
    document.getElementById("s1JobBadge").textContent = job.status;
    document.getElementById("s1ProgressBar").style.width = `${p.percent || 0}%`;
    document.getElementById("s1ProgressStage").textContent = `${p.stage || "working"}${p.note ? " · " + p.note : ""}`;
    document.getElementById("s1ProgressPct").textContent = `${(p.percent || 0).toFixed(1)}%`;
    document.getElementById("s1ProgressEta").textContent = `ETA ${p.eta_fmt || "—"}`;
    if (p.logs && p.logs.length) {
      const box = document.getElementById("s1Logs");
      box.textContent = p.logs.join("\n");
      box.scrollTop = box.scrollHeight;
    }
  }

  function renderOutputs(res, isMaskOnly = false) {
    const box = document.getElementById("s1OutputsBox");
    box.style.display = "block";
    if (isMaskOnly) {
      box.innerHTML = `
        <div><strong>AlphaEarth Crop Mask Ready!</strong> Acc: ${(res.validation_accuracy * 100).toFixed(2)}% | κ: ${res.validation_kappa} | Crop: ${res.crop_ha.toLocaleString()} ha</div>
        <div>
          <a class="dl-link" href="${dlUrl(res.mask_path)}">⬇ CropMask.tif</a>
          ${res.prob_path ? `<a class="dl-link" href="${dlUrl(res.prob_path)}">⬇ CropProb.tif</a>` : ""}
          <a class="dl-link" href="${dlUrl(res.area_csv)}">⬇ Area CSV</a>
          <button class="btn btn-xs btn-secondary" id="btnUseMaskInStep1" style="margin-top:6px;">Use as Step 1 Mask</button>
        </div>`;
      document.getElementById("btnUseMaskInStep1")?.addEventListener("click", () => {
        state.step1.maskPath = res.mask_path;
        maskMode.value = "upload";
        maskRow.style.display = "flex";
        toast("AlphaEarth CropMask attached to Step 1!", "ok");
      });
      return;
    }

    state.step1.lastResult = res;
    box.innerHTML = `
      <div><strong>Done!</strong> ${res.cluster_count} clusters | ${res.total_area_ha.toLocaleString()} ha | Grid ${res.grid[0]}×${res.grid[1]} | ${res.crs} (${res.device})</div>
      <div style="margin-top:6px;">
        <a class="dl-link" href="${dlUrl(res.cluster_tif)}">⬇ Clusters GeoTIFF</a>
        <a class="dl-link" href="${dlUrl(res.signatures_csv)}">⬇ Signatures CSV</a>
        ${res.signatures_xlsx ? `<a class="dl-link" href="${dlUrl(res.signatures_xlsx)}">⬇ Signatures Excel</a>` : ""}
        ${res.ndvi_stack_tif ? `<a class="dl-link" href="${dlUrl(res.ndvi_stack_tif)}">⬇ NDVI Stack TIFF</a>` : ""}
        <a class="dl-link" href="${dlUrl(res.phenology_tif)}">⬇ Phenology Hint TIFF</a>
      </div>
      <div class="btn-row" style="margin-top:8px;">
        <button class="btn btn-sm btn-primary" id="btnS1ToS2">Open Signatures in Step 2 →</button>
        <button class="btn btn-sm btn-success" id="btnS1ToS3">Send Cluster TIFF to Step 3 →</button>
      </div>`;
    document.getElementById("btnS1ToS2")?.addEventListener("click", () => onLoadToStep2(res.signatures_csv));
    document.getElementById("btnS1ToS3")?.addEventListener("click", () => onSendRasterToStep3(res.cluster_tif));
  }

  btnRun.addEventListener("click", async () => {
    if (!state.step1.aoiPath) {
      toast("Please upload an AOI GeoJSON/GPKG/Shapefile ZIP first.", "warn");
      return;
    }
    btnRun.disabled = true;
    try {
      const payload = {
        aoi_path: state.step1.aoiPath,
        state_field: stateSel.value || "st_name",
        dist_field: distSel.value || "dt_name",
        state: document.getElementById("s1State").value.trim() || null,
        districts: document.getElementById("s1Districts").value.trim() || null,
        prefix: document.getElementById("s1Prefix").value.trim() || "AOI_Unsup",
        stac_source: document.getElementById("s1StacSource").value,
        season: document.getElementById("s1Season").value,
        year: Number(document.getElementById("s1Year").value || 2026),
        n_clusters: Number(document.getElementById("s1Clusters").value || 150),
        resolution_m: Number(document.getElementById("s1Res").value || 10),
        target_epsg: document.getElementById("s1Epsg").value.trim() || null,
        cloud_cover: Number(document.getElementById("s1Cloud").value || 35),
        include_s1_vh: document.getElementById("s1IncludeVH").checked,
        agri_mask_mode: maskMode.value,
        agri_mask_path: state.step1.maskPath,
        num_sample_pixels: Number(document.getElementById("s1Samples").value || 50000),
        min_connected_pixels: Number(document.getElementById("s1Sieve").value || 25),
        smooth_spatial: document.getElementById("s1SmoothSpatial").checked,
        sort_by_ndvi: document.getElementById("s1SortByNdvi").checked,
        save_ndvi_stack: document.getElementById("s1SaveStack").checked,
      };
      const { job_id } = await apiJson("/api/step1/run", { method: "POST", body: payload });
      toast("Step 1 STAC job started…", "info");
      const result = await pollJob(job_id, updateJobUI, 1200);
      renderOutputs(result, false);
      toast("Step 1 complete! Clusters & signatures ready.", "ok");
    } catch (err) {
      toast(`Step 1 failed: ${err.message}`, "err", 6000);
      document.getElementById("s1JobBadge").textContent = "failed";
    } finally {
      btnRun.disabled = false;
    }
  });

  btnAEF.addEventListener("click", async () => {
    if (!state.step1.aoiPath) {
      toast("Please upload an AOI first.", "warn");
      return;
    }
    btnAEF.disabled = true;
    try {
      const payload = {
        aoi_path: state.step1.aoiPath,
        state_field: stateSel.value || "st_name",
        dist_field: distSel.value || "dt_name",
        state: document.getElementById("s1State").value.trim() || null,
        districts: document.getElementById("s1Districts").value.trim() || null,
        prefix: document.getElementById("s1Prefix").value.trim() || "AOI",
        year: Math.min(2025, Number(document.getElementById("s1Year").value || 2024)),
      };
      const { job_id } = await apiJson("/api/step1/run-alphaearth-mask", { method: "POST", body: payload });
      toast("AlphaEarth GPU mask job started…", "info");
      const result = await pollJob(job_id, updateJobUI, 1500);
      renderOutputs(result, true);
      toast("AlphaEarth CropMask ready!", "ok");
    } catch (err) {
      toast(`CropMask error: ${err.message}`, "err", 6000);
    } finally {
      btnAEF.disabled = false;
    }
  });

  btnKaggle.addEventListener("click", async () => {
    try {
      const payload = {
        state: document.getElementById("s1State").value.trim() || "HARYANA",
        districts: document.getElementById("s1Districts").value.trim() || "",
        year: Number(document.getElementById("s1Year").value || 2026),
        season: document.getElementById("s1Season").value,
        n_clusters: Number(document.getElementById("s1Clusters").value || 150),
        cloud_cover: Number(document.getElementById("s1Cloud").value || 35),
        resolution_m: Number(document.getElementById("s1Res").value || 10),
        include_s1_vh: document.getElementById("s1IncludeVH").checked,
        use_alphaearth_mask: true,
      };
      const dl = await apiDownloadPost("/api/step1/export-kaggle-notebook", payload, "kaggle_unsup_gpu.ipynb");
      toast(`Downloaded Kaggle notebook: ${dl.name}`, "ok");
    } catch (err) {
      toast(err.message, "err");
    }
  });
}
