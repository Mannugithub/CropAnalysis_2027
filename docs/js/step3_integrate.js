import { apiJson, apiUpload, dlUrl, pollJob, toast } from "./api.js";
import { state } from "./state.js";

export function setStep3Raster(path, label) {
  state.step3.tifPath = path;
  document.getElementById("s3RasterInfo").textContent = `Selected: ${label || path}`;
}

export function setStep3Mapping(path, label) {
  state.step3.mappingPath = path;
  document.getElementById("s3MapInfo").textContent = `Selected: ${label || path}`;
}

export function initStep3() {
  const rasterInput = document.getElementById("s3RasterFile");
  const mapInput = document.getElementById("s3MapFile");
  const btnVal = document.getElementById("btnValidateStep3");
  const btnRun = document.getElementById("btnRunStep3");

  rasterInput.addEventListener("change", async () => {
    const file = rasterInput.files?.[0];
    if (!file) return;
    try {
      const rInfoEl = document.getElementById("s3RasterInfo");
      rInfoEl.textContent = "Reading raster…";
      const info = await apiUpload("/api/step3/upload-raster", file, {}, (msg) => {
        rInfoEl.textContent = msg;
      });
      state.step3.tifPath = info.path;
      rInfoEl.textContent =
        `${info.filename} | ${info.width}×${info.height} px | ${info.crs} | ${info.unique_cluster_count} clusters (${info.total_valid_area_ha.toLocaleString()} ha)`;
      toast("Cluster raster loaded & scanned!", "ok");
    } catch (err) {
      document.getElementById("s3RasterInfo").textContent = `Error: ${err.message}`;
      toast(err.message, "err", 6000);
    }
  });

  mapInput.addEventListener("change", async () => {
    const file = mapInput.files?.[0];
    if (!file) return;
    try {
      const res = await apiUpload("/api/step3/upload-mapping", file);
      state.step3.mappingPath = res.mapping_path;
      document.getElementById("s3MapInfo").textContent = `Uploaded: ${res.filename}`;
      toast("Mapping CSV/Excel loaded!", "ok");
    } catch (err) {
      document.getElementById("s3MapInfo").textContent = `Error: ${err.message}`;
      toast(err.message, "err", 6000);
    }
  });

  btnVal.addEventListener("click", async () => {
    if (!state.step3.tifPath || !state.step3.mappingPath) {
      return toast("Select both a classified GeoTIFF and a CSV/Excel mapping first.", "warn");
    }
    try {
      const res = await apiJson("/api/step3/validate", {
        method: "POST",
        body: { tif_path: state.step3.tifPath, mapping_path: state.step3.mappingPath },
      });
      const box = document.getElementById("s3ValidationBox");
      box.style.display = "block";
      const cov = res.coverage;
      box.innerHTML = `
        <div><strong>Validation Summary</strong></div>
        <div style="margin-top:4px;">
          Matched: <strong style="color:#34d399">${cov.matched_percent}%</strong> (${cov.matched_clusters} clusters · ${cov.matched_area_ha.toLocaleString()} ha)<br/>
          Unmapped: <strong style="color:${cov.unmapped_clusters ? "#fbbf24" : "#34d399"}">${cov.unmapped_clusters}</strong> clusters (${cov.unmapped_area_ha.toLocaleString()} ha)
          ${res.mapping.duplicate_ids.length ? `<br/><span style="color:#f87171">Duplicate IDs: ${res.mapping.duplicate_ids.join(", ")}</span>` : ""}
        </div>`;
      toast(`Coverage validated: ${cov.matched_percent}% matched`, "ok");
    } catch (err) {
      toast(err.message, "err", 6000);
    }
  });

  btnRun.addEventListener("click", async () => {
    if (!state.step3.tifPath || !state.step3.mappingPath) {
      return toast("Select both a classified GeoTIFF and a CSV/Excel mapping first.", "warn");
    }
    btnRun.disabled = true;
    document.getElementById("s3StatusBadge").textContent = "Running";
    try {
      const runResp = await apiJson("/api/step3/integrate", {
        method: "POST",
        body: {
          tif_path: state.step3.tifPath,
          mapping_path: state.step3.mappingPath,
          out_prefix: document.getElementById("s3OutPrefix").value.trim() || "Final_Crop_Map",
          fallback_code: Number(document.getElementById("s3Fallback").value || 255),
        },
      });
      const res = runResp.__direct_result
        ? runResp.__direct_result
        : await pollJob(runResp.job_id, (job) => {
            const p = job.progress || {};
            document.getElementById("s3ProgressBar").style.width = `${p.percent || 0}%`;
            document.getElementById("s3ProgressStage").textContent = `${p.stage}${p.note ? " · " + p.note : ""}`;
            document.getElementById("s3ProgressPct").textContent = `${(p.percent || 0).toFixed(1)}%`;
            document.getElementById("s3ProgressEta").textContent = `ETA ${p.eta_fmt || "—"}`;
          }, 450);

      if (res.is_blob) {
        document.getElementById("s3ProgressBar").style.width = "100%";
        document.getElementById("s3ProgressStage").textContent = "completed in browser";
        document.getElementById("s3ProgressPct").textContent = "100%";
        document.getElementById("s3ProgressEta").textContent = "Done";
      }

      state.step3.lastResult = res;
      document.getElementById("s3StatusBadge").textContent = "Complete";
      const prevSrc = res.preview_url ? res.preview_url : `${dlUrl(res.preview_png)}&t=${Date.now()}`;
      document.getElementById("s3PreviewWrap").innerHTML = `<img src="${prevSrc}" alt="Final crop map preview" />`;

      const dlBox = document.getElementById("s3DownloadsBox");
      dlBox.style.display = "block";
      const tifHref = res.is_blob ? res.output_tif : dlUrl(res.output_tif);
      const qmlHref = res.is_blob ? res.output_qml : dlUrl(res.output_qml);
      const csvHref = res.is_blob ? res.output_csv : dlUrl(res.output_csv);
      const jsonHref = res.is_blob ? res.output_legend : dlUrl(res.output_legend);
      dlBox.innerHTML = `
        <strong>Downloads (Total: ${res.total_area_ha.toLocaleString()} ha · ${res.out_dtype})</strong><br/>
        <a class="dl-link" href="${tifHref}" download="${res.tif_name || "Final_Crop_Map.tif"}">⬇ Final Crop GeoTIFF</a>
        <a class="dl-link" href="${qmlHref}" download="${res.qml_name || "Final_Crop_Map.qml"}">⬇ QGIS Style (.qml)</a>
        <a class="dl-link" href="${csvHref}" download="${res.csv_name || "area_summary.csv"}">⬇ Area Summary CSV</a>
        <a class="dl-link" href="${jsonHref}" download="${res.legend_name || "legend.json"}">⬇ Legend JSON</a>`;

      document.getElementById("s3AreaTableWrap").innerHTML = `
        <table class="data-table">
          <thead><tr><th>Code</th><th>Crop Category</th><th>Pixels</th><th>Area (Ha)</th><th>%</th></tr></thead>
          <tbody>
            ${res.summary.map((r) => `
              <tr>
                <td>${r.Crop_Code}</td>
                <td><span class="dot" style="background:${r.Color_Hex}"></span>${r.Crop_Category}</td>
                <td>${r.Pixels.toLocaleString()}</td>
                <td>${r.Area_ha.toLocaleString()}</td>
                <td>${r.Percent.toFixed(2)}%</td>
              </tr>`).join("")}
          </tbody>
        </table>`;
      toast("Final categorized crop map generated!", "ok");
    } catch (err) {
      document.getElementById("s3StatusBadge").textContent = "Failed";
      toast(err.message, "err", 6000);
    } finally {
      btnRun.disabled = false;
    }
  });
}
