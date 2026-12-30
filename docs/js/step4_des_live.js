import { apiJson, apiUpload, toast } from "./api.js";
import {
  DES_YEARS,
  cleanDesRecords,
  compareLiveVsDes,
  computeDesKpis,
  downloadRecordsAsCsv,
  filterDesRecords,
  fmtHa,
  generateDemoDesDataset,
  parseDesExcelFile,
} from "./des_engine.js";

const charts4 = {};
const s4 = {
  // DES state
  desFilePath: null,
  desFilename: null,
  desRawRows: null,
  desRecords: [],
  desFiltered: [],
  desSelectedDists: new Set(),
  desSortCol: "2024-25",
  desSortAsc: false,

  // Live LULC state
  liveRasterPath: null,
  liveRasterInfo: null,
  liveShpPath: null,
  liveShpInfo: null,
  liveSelectedDists: new Set(),
  liveResult: null,
  liveSnapshot: null,
  liveTimer: null,
  liveIsPolling: false,

  // Comparison mapping { "1": "Wheat", "2": "Rapeseed & Mustard" }
  codeToDesCrop: {},
};

const PALETTE = ["#38bdf8", "#34d399", "#fbbf24", "#c084fc", "#f472b6", "#fb7185", "#818cf8", "#2dd4bf"];

function getCh4(id) {
  const el = document.getElementById(id);
  if (!el || typeof echarts === "undefined") return null;
  if (!charts4[id]) charts4[id] = echarts.init(el, null, { renderer: "canvas" });
  return charts4[id];
}

export function resizeStep4Charts() {
  Object.values(charts4).forEach((c) => { try { c.resize(); } catch (_) {} });
}

export function setStep4LiveRasterPath(path, label) {
  s4.liveRasterPath = path;
  const inp = document.getElementById("s4LiveRasterPath");
  if (inp) inp.value = path;
  const info = document.getElementById("s4LiveRasterInfo");
  if (info) info.textContent = `Selected: ${label || path}`;
}

function isStaticMode() {
  const pill = document.getElementById("gpuPill");
  return pill && pill.textContent.toLowerCase().includes("pages");
}

// ── DES Explorer Rendering ────────────────────────────────────────────────────

function getDesAvailDistricts() {
  const st = document.getElementById("s4DesState").value;
  const list = s4.desRecords
    .filter((r) => st === "ALL" || r.State === st)
    .map((r) => r.District);
  return [...new Set(list)].sort();
}

function updateDesDistBtn() {
  const btn = document.getElementById("s4DesDistBtn");
  const n = s4.desSelectedDists.size;
  btn.textContent = n === 0 ? "All Districts (Select…)" : n === 1 ? [...s4.desSelectedDists][0] : `${n} Districts Selected`;
}

function populateDesFilters() {
  const stateSel = document.getElementById("s4DesState");
  const cropSel = document.getElementById("s4DesCrop");
  const seasonSel = document.getElementById("s4DesSeason");

  const states = [...new Set(s4.desRecords.map((r) => r.State))].sort();
  const prevS = stateSel.value;
  stateSel.innerHTML = ['<option value="ALL">All States</option>'].concat(states.map((s) => `<option value="${s}">${s}</option>`)).join("");
  if ([...stateSel.options].some((o) => o.value === prevS)) stateSel.value = prevS;

  const avail = new Set(getDesAvailDistricts());
  s4.desSelectedDists = new Set([...s4.desSelectedDists].filter((d) => avail.has(d)));
  updateDesDistBtn();

  const crops = [...new Set(s4.desRecords.map((r) => r.Crop))].sort();
  const prevC = cropSel.value;
  cropSel.innerHTML = ['<option value="ALL">All Crops</option>'].concat(crops.map((c) => `<option value="${c}">${c}</option>`)).join("");
  if ([...cropSel.options].some((o) => o.value === prevC)) cropSel.value = prevC;

  const seasons = [...new Set(s4.desRecords.map((r) => r.Season).filter(Boolean))].sort();
  const prevSe = seasonSel.value;
  seasonSel.innerHTML = ['<option value="ALL">All Seasons</option>'].concat(seasons.map((s) => `<option value="${s}">${s}</option>`)).join("");
  if ([...seasonSel.options].some((o) => o.value === prevSe)) seasonSel.value = prevSe;
}

function renderDesViews() {
  const f = filterDesRecords(s4.desRecords, {
    state: document.getElementById("s4DesState").value,
    districts: s4.desSelectedDists,
    crop: document.getElementById("s4DesCrop").value,
    season: document.getElementById("s4DesSeason").value,
    search: document.getElementById("s4DesSearch").value,
  });
  s4.desFiltered = f;

  const k = computeDesKpis(f);
  document.getElementById("kpiDes23").textContent = fmtHa(k.a23);
  document.getElementById("kpiDes24").textContent = fmtHa(k.a24);
  document.getElementById("kpiDes25").textContent = fmtHa(k.a25);
  const yoyEl = document.getElementById("kpiDesYoy");
  yoyEl.textContent = k.yoy !== null ? `${k.yoy >= 0 ? "+" : ""}${k.yoy.toFixed(2)}%` : "N/A";
  yoyEl.style.color = k.yoy === null ? "#94a3b8" : k.yoy >= 0 ? "#34d399" : "#f87171";
  document.getElementById("kpiDesCount").textContent = `${k.rowCount.toLocaleString()} / ${k.districtCount.toLocaleString()}`;

  renderDesChart(f);
  renderDesTable(f);
  renderComparisonView();
}

function renderDesChart(rows) {
  const ch = getCh4("chartDesMain");
  if (!ch) return;
  const mode = document.getElementById("s4DesChartMode").value;
  const yr = document.getElementById("s4DesYear").value;

  if (!rows.length) {
    ch.setOption({ title: { text: "No DES data loaded — upload Excel or click Load DES Demo", left: "center", top: "middle", textStyle: { color: "#93a4c3", fontSize: 13 } }, xAxis: { show: false }, yAxis: { show: false }, series: [] }, true);
    return;
  }

  const baseOpt = {
    animation: false,
    backgroundColor: "transparent",
    tooltip: { trigger: "axis", axisPointer: { type: "shadow" }, backgroundColor: "#0b1222", borderColor: "#334155", textStyle: { color: "#e8eef7", fontSize: 11 } },
    legend: { top: 4, textStyle: { color: "#cbd5e1", fontSize: 11 } },
    grid: { left: 64, right: 16, top: 38, bottom: 52 },
  };

  if (mode === "compare_districts") {
    const distTotals = {}, cropTotals = {}, matrix = {};
    rows.forEach((r) => {
      const v = Number(r[yr] || 0);
      distTotals[r.District] = (distTotals[r.District] || 0) + v;
      cropTotals[r.Crop] = (cropTotals[r.Crop] || 0) + v;
      matrix[`${r.Crop}|${r.District}`] = (matrix[`${r.Crop}|${r.District}`] || 0) + v;
    });
    const dists = s4.desSelectedDists.size > 0
      ? Object.keys(distTotals).sort((a, b) => distTotals[b] - distTotals[a])
      : Object.keys(distTotals).sort((a, b) => distTotals[b] - distTotals[a]).slice(0, 6);
    const crops = Object.keys(cropTotals).sort((a, b) => cropTotals[b] - cropTotals[a]).slice(0, 8);
    const series = dists.map((d, i) => ({
      name: d, type: "bar", itemStyle: { color: PALETTE[i % PALETTE.length], borderRadius: [3, 3, 0, 0] },
      data: crops.map((c) => Number((matrix[`${c}|${d}`] || 0).toFixed(1))),
    }));
    ch.setOption({ ...baseOpt, xAxis: { type: "category", data: crops, axisLabel: { color: "#cbd5e1", fontSize: 10, rotate: 20 } }, yAxis: { type: "value", axisLabel: { color: "#93a4c3", fontSize: 10, formatter: (v) => v >= 1e6 ? `${(v/1e6).toFixed(1)}M` : v >= 1e3 ? `${(v/1e3).toFixed(0)}k` : v }, splitLine: { lineStyle: { color: "rgba(148,163,184,0.12)" } } }, series }, true);
  } else if (mode === "top_crops") {
    const agg = {};
    rows.forEach((r) => {
      if (!agg[r.Crop]) agg[r.Crop] = { a23: 0, a24: 0 };
      agg[r.Crop].a23 += Number(r["2023-24"] || 0);
      agg[r.Crop].a24 += Number(r["2024-25"] || 0);
    });
    const items = Object.entries(agg).sort((a, b) => b[1].a24 - a[1].a24).slice(0, 10).reverse();
    ch.setOption({
      ...baseOpt,
      grid: { left: 130, right: 18, top: 34, bottom: 30 },
      xAxis: { type: "value", axisLabel: { color: "#93a4c3", fontSize: 10, formatter: (v) => v >= 1e3 ? `${(v/1e3).toFixed(0)}k` : v }, splitLine: { lineStyle: { color: "rgba(148,163,184,0.12)" } } },
      yAxis: { type: "category", data: items.map((x) => x[0]), axisLabel: { color: "#e8eef7", fontSize: 10 } },
      series: [
        { name: "2023-24", type: "bar", data: items.map((x) => Math.round(x[1].a23)), itemStyle: { color: "#38bdf8" } },
        { name: "2024-25", type: "bar", data: items.map((x) => Math.round(x[1].a24)), itemStyle: { color: "#34d399" } },
      ],
    }, true);
  } else if (mode === "top_districts") {
    const useDist = document.getElementById("s4DesState").value !== "ALL" || s4.desSelectedDists.size > 0;
    const keyFn = (r) => useDist ? r.District : r.State;
    const agg = {};
    rows.forEach((r) => {
      const k = keyFn(r);
      if (!agg[k]) agg[k] = { a23: 0, a24: 0 };
      agg[k].a23 += Number(r["2023-24"] || 0);
      agg[k].a24 += Number(r["2024-25"] || 0);
    });
    const items = Object.entries(agg).sort((a, b) => b[1].a24 - a[1].a24).slice(0, 10);
    ch.setOption({
      ...baseOpt,
      xAxis: { type: "category", data: items.map((x) => x[0]), axisLabel: { color: "#cbd5e1", fontSize: 10, rotate: 22 } },
      yAxis: { type: "value", axisLabel: { color: "#93a4c3", fontSize: 10, formatter: (v) => v >= 1e3 ? `${(v/1e3).toFixed(0)}k` : v }, splitLine: { lineStyle: { color: "rgba(148,163,184,0.12)" } } },
      series: [
        { name: "2023-24", type: "bar", data: items.map((x) => Math.round(x[1].a23)), itemStyle: { color: "#818cf8" } },
        { name: "2024-25", type: "bar", data: items.map((x) => Math.round(x[1].a24)), itemStyle: { color: "#fbbf24" } },
      ],
    }, true);
  } else if (mode === "seasonal") {
    const agg = {};
    rows.forEach((r) => {
      if (!agg[r.Season]) agg[r.Season] = { "2023-24": 0, "2024-25": 0, "2025-26": 0 };
      DES_YEARS.forEach((y) => { agg[r.Season][y] += Number(r[y] || 0); });
    });
    const seasons = ["Kharif", "Rabi", "Summer", "Total"].filter((s) => s in agg);
    ch.setOption({
      ...baseOpt,
      xAxis: { type: "category", data: seasons, axisLabel: { color: "#e8eef7", fontSize: 11 } },
      yAxis: { type: "value", axisLabel: { color: "#93a4c3", fontSize: 10, formatter: (v) => v >= 1e3 ? `${(v/1e3).toFixed(0)}k` : v }, splitLine: { lineStyle: { color: "rgba(148,163,184,0.12)" } } },
      series: DES_YEARS.map((y, i) => ({
        name: y, type: "bar", itemStyle: { color: ["#38bdf8", "#34d399", "#fbbf24"][i] },
        data: seasons.map((s) => Math.round(agg[s][y])),
      })),
    }, true);
  } else if (mode === "yoy") {
    const agg = {};
    rows.forEach((r) => {
      if (!agg[r.Crop]) agg[r.Crop] = { a23: 0, a24: 0 };
      agg[r.Crop].a23 += Number(r["2023-24"] || 0);
      agg[r.Crop].a24 += Number(r["2024-25"] || 0);
    });
    const list = Object.entries(agg)
      .filter(([, v]) => v.a23 > 0)
      .map(([crop, v]) => ({ crop, a23: v.a23, pct: ((v.a24 - v.a23) / v.a23) * 100 }));
    const major = list.filter((x) => x.a23 >= 1000);
    const pool = (major.length ? major : list).sort((a, b) => a.pct - b.pct);
    const picked = pool.length > 10 ? [...pool.slice(0, 5), ...pool.slice(-5)] : pool;
    ch.setOption({
      ...baseOpt,
      grid: { left: 130, right: 20, top: 20, bottom: 30 },
      xAxis: { type: "value", axisLabel: { color: "#93a4c3", fontSize: 10, formatter: "{value}%" }, splitLine: { lineStyle: { color: "rgba(148,163,184,0.12)" } } },
      yAxis: { type: "category", data: picked.map((x) => x.crop), axisLabel: { color: "#e8eef7", fontSize: 10 } },
      series: [{
        name: "YoY %", type: "bar",
        data: picked.map((x) => ({ value: Number(x.pct.toFixed(2)), itemStyle: { color: x.pct >= 0 ? "#34d399" : "#f87171" } })),
      }],
    }, true);
  }
}

function renderDesTable(rows) {
  const wrap = document.getElementById("s4DesTableWrap");
  const sorted = [...rows].sort((a, b) => {
    const c = s4.desSortCol;
    const va = a[c], vb = b[c];
    const dir = s4.desSortAsc ? 1 : -1;
    if (DES_YEARS.includes(c)) return ((Number(va) || 0) - (Number(vb) || 0)) * dir;
    return String(va || "").localeCompare(String(vb || "")) * dir;
  });
  const cols = ["State", "District", "Crop", "Season", ...DES_YEARS];
  const fmt = (v) => v === null || v === undefined || Number.isNaN(v) ? "—" : Number(v).toLocaleString(undefined, { maximumFractionDigits: 1 });
  wrap.innerHTML = `
    <table class="data-table">
      <thead><tr>${cols.map((c) => `<th class="sortable-th" data-col="${c}">${c}${s4.desSortCol === c ? (s4.desSortAsc ? " ▲" : " ▼") : ""}</th>`).join("")}</tr></thead>
      <tbody>
        ${sorted.slice(0, 400).map((r) => `
          <tr>
            <td>${r.State}</td><td>${r.District}</td><td>${r.Crop}</td><td>${r.Season}</td>
            <td style="text-align:right">${fmt(r["2023-24"])}</td>
            <td style="text-align:right">${fmt(r["2024-25"])}</td>
            <td style="text-align:right">${fmt(r["2025-26"])}</td>
          </tr>`).join("")}
      </tbody>
    </table>
    ${sorted.length > 400 ? `<div class="hint" style="padding:6px;">Showing top 400 of ${sorted.length.toLocaleString()} rows (Export CSV downloads all rows).</div>` : ""}`;
  wrap.querySelectorAll(".sortable-th").forEach((th) => {
    th.addEventListener("click", () => {
      const col = th.dataset.col;
      if (s4.desSortCol === col) s4.desSortAsc = !s4.desSortAsc;
      else { s4.desSortCol = col; s4.desSortAsc = !DES_YEARS.includes(col); }
      renderDesTable(s4.desFiltered);
    });
  });
}

// ── Live LULC Monitor (Local FastAPI) ─────────────────────────────────────────

function renderLiveShpControls(info) {
  s4.liveShpInfo = info;
  const stFieldSel = document.getElementById("s4LiveStateField");
  const distFieldSel = document.getElementById("s4LiveDistField");
  stFieldSel.innerHTML = ['<option value="">&lt;All States&gt;</option>']
    .concat(info.columns.map((c) => `<option value="${c}" ${c === info.state_guess ? "selected" : ""}>${c}</option>`)).join("");
  distFieldSel.innerHTML = info.columns.map((c) => `<option value="${c}" ${c === info.district_guess ? "selected" : ""}>${c}</option>`).join("");
  populateLiveStateVals();
}

function populateLiveStateVals() {
  const info = s4.liveShpInfo;
  if (!info) return;
  const sf = document.getElementById("s4LiveStateField").value;
  const svSel = document.getElementById("s4LiveStateVal");
  const vals = sf && info.unique_values?.[sf] ? info.unique_values[sf] : [];
  svSel.innerHTML = ['<option value="ALL">ALL</option>'].concat(vals.map((v) => `<option value="${v}">${v}</option>`)).join("");
  if (vals.length) svSel.value = vals[0];
  populateLiveDistrictChecks();
}

function populateLiveDistrictChecks() {
  const info = s4.liveShpInfo;
  const wrap = document.getElementById("s4LiveDistChecks");
  if (!info) { wrap.innerHTML = ""; return; }
  const df = document.getElementById("s4LiveDistField").value;
  const vals = df && info.unique_values?.[df] ? info.unique_values[df] : [];
  s4.liveSelectedDists = new Set(vals.slice(0, 3));
  wrap.innerHTML = vals.map((v) =>
    `<label class="check-inline compact"><input type="checkbox" value="${v}" ${s4.liveSelectedDists.has(v) ? "checked" : ""} /> ${v}</label>`
  ).join("");
  wrap.querySelectorAll("input").forEach((inp) => {
    inp.addEventListener("change", () => {
      if (inp.checked) s4.liveSelectedDists.add(inp.value);
      else s4.liveSelectedDists.delete(inp.value);
    });
  });
}

async function runLiveCompute(silent = false) {
  if (!s4.liveRasterPath || !s4.liveShpPath) {
    if (!silent) toast("Load both LULC raster (.img/.tif) and boundary shapefile first.", "warn");
    return;
  }
  const dists = [...s4.liveSelectedDists];
  if (!dists.length) {
    if (!silent) toast("Select at least one district.", "warn");
    return;
  }
  try {
    const res = await apiJson("/api/step4/compute-live", {
      method: "POST",
      body: {
        raster_path: s4.liveRasterPath,
        shp_path: s4.liveShpPath,
        state_field: document.getElementById("s4LiveStateField").value || null,
        state_val: document.getElementById("s4LiveStateVal").value || "ALL",
        dist_field: document.getElementById("s4LiveDistField").value || null,
        selected_districts: dists,
        code_col: document.getElementById("s4LiveCodeCol").value || "<Raster Pixel Value>",
        unit: document.getElementById("s4LiveUnit").value || "ha",
        all_touched: document.getElementById("s4LiveAllTouched").checked,
        prev_snapshot: s4.liveSnapshot,
      },
    });
    s4.liveResult = res;
    s4.liveSnapshot = res.snapshot;
    renderLiveTable(res);
    renderCompareMappingUI();
    renderComparisonView();
    document.getElementById("s4LiveStatus").textContent =
      `Updated ${res.updated_at} | ${res.crs} | ${res.districts.length} dist(s) | Recode: ${res.code_col} | ${res.raster_name}`;
  } catch (err) {
    document.getElementById("s4LiveStatus").textContent = `Error: ${err.message}`;
    if (!silent) toast(err.message, "err");
  }
}

function renderLiveTable(res) {
  const wrap = document.getElementById("s4LiveTableWrap");
  if (!res?.rows?.length) { wrap.innerHTML = `<div class="hint">No pixel classes found.</div>`; return; }
  const u = res.unit;
  const dists = res.districts;
  const hasDelta = res.rows.some((r) => r.delta_total !== 0 || Object.values(r.deltas || {}).some((d) => d !== 0));
  const fmtD = (v) => v > 0 ? `<span style="color:#34d399">+${v.toLocaleString()}</span>` : v < 0 ? `<span style="color:#f87171">${v.toLocaleString()}</span>` : "0";
  wrap.innerHTML = `
    <table class="data-table">
      <thead><tr>
        <th>Code</th><th>Class</th>
        ${dists.map((d) => `<th style="text-align:right">${d} (${u})</th>`).join("")}
        <th style="text-align:right">Total (${u})</th>
        ${hasDelta ? `<th style="text-align:right">Δ Total</th>` : ""}
      </tr></thead>
      <tbody>
        ${res.rows.map((r) => `
          <tr>
            <td><strong>${r.code}</strong></td>
            <td>${r.label}</td>
            ${dists.map((d) => `<td style="text-align:right">${Number(r.districts[d] || 0).toLocaleString()}</td>`).join("")}
            <td style="text-align:right"><strong>${Number(r.total).toLocaleString()}</strong></td>
            ${hasDelta ? `<td style="text-align:right">${fmtD(r.delta_total)}</td>` : ""}
          </tr>`).join("")}
      </tbody>
    </table>`;
}

// ── Live vs DES Comparison ────────────────────────────────────────────────────

function renderCompareMappingUI() {
  const wrap = document.getElementById("s4CompareMapWrap");
  if (!wrap) return;
  if (!s4.liveResult?.rows?.length || !s4.desRecords.length) {
    wrap.innerHTML = `<div class="hint">Load both <strong>Live Area</strong> (or simulate from Step 3) and <strong>DES Data</strong> to map raster codes → DES crop names.</div>`;
    return;
  }
  const desCrops = [...new Set(s4.desRecords.map((r) => r.Crop))].sort();
  wrap.innerHTML = s4.liveResult.rows.slice(0, 20).map((r) => {
    const ck = String(r.code);
    if (s4.codeToDesCrop[ck] === undefined) {
      // Auto-guess DES crop match by label text!
      const lbl = String(r.label || "").toLowerCase();
      const guess = desCrops.find((dc) => {
        const dl = dc.toLowerCase();
        return lbl.includes("mustard") && dl.includes("mustard")
          || lbl.includes("wheat") && dl.includes("wheat")
          || (lbl.includes("gram") || lbl.includes("chickpea")) && dl.includes("gram")
          || lbl.includes("rice") && dl.includes("rice")
          || lbl.includes("cotton") && dl.includes("cotton");
      });
      s4.codeToDesCrop[ck] = guess || "__SKIP__";
    }
    return `
      <div class="compare-map-row">
        <span><strong>Code ${r.code}</strong> <small class="hint">${r.label}</small></span>
        <select data-ck="${ck}">
          <option value="__SKIP__">(Ignore)</option>
          ${desCrops.map((dc) => `<option value="${dc}" ${s4.codeToDesCrop[ck] === dc ? "selected" : ""}>${dc}</option>`).join("")}
        </select>
      </div>`;
  }).join("");
  wrap.querySelectorAll("select").forEach((sel) => {
    sel.addEventListener("change", () => {
      s4.codeToDesCrop[sel.dataset.ck] = sel.value;
      renderComparisonView();
    });
  });
}

function renderComparisonView() {
  const tblWrap = document.getElementById("s4CompareTableWrap");
  const ch = getCh4("chartLiveVsDes");
  if (!tblWrap) return;

  const year = document.getElementById("s4CompareYear")?.value || "2024-25";
  const season = document.getElementById("s4CompareSeason")?.value || "Rabi";
  const comp = compareLiveVsDes({
    liveResult: s4.liveResult,
    desRecords: s4.desRecords,
    year,
    season,
    codeToDesCrop: s4.codeToDesCrop,
  });

  if (!comp.length) {
    tblWrap.innerHTML = `<div class="hint" style="padding:8px;">No mapped Live vs DES pairs yet. Map at least one raster <code>code</code> to a DES crop above (or click <strong>Load Live vs DES Demo</strong>).</div>`;
    if (ch) ch.setOption({ title: { text: "Load Live + DES to compare districts", left: "center", top: "middle", textStyle: { color: "#93a4c3", fontSize: 12 } }, xAxis: { show: false }, yAxis: { show: false }, series: [] }, true);
    return;
  }

  const badge = (st) => {
    const cls = st === "Match" ? "color:#34d399" : st === "Watch" ? "color:#fbbf24" : st === "Gap" ? "color:#f87171" : "color:#94a3b8";
    return `<strong style="${cls}">${st}</strong>`;
  };
  tblWrap.innerHTML = `
    <table class="data-table">
      <thead><tr><th>District</th><th>Crop</th><th style="text-align:right">Live (Ha)</th><th style="text-align:right">DES ${year} (Ha)</th><th style="text-align:right">Diff (Ha)</th><th style="text-align:right">Ratio</th><th>Status</th></tr></thead>
      <tbody>
        ${comp.map((r) => `
          <tr>
            <td><strong>${r.district}</strong></td>
            <td>${r.crop} <small class="hint">(C${r.code})</small></td>
            <td style="text-align:right">${r.live_ha.toLocaleString()}</td>
            <td style="text-align:right">${r.des_ha.toLocaleString()}</td>
            <td style="text-align:right;color:${r.diff_ha >= 0 ? "#38bdf8" : "#fbbf24"}">${r.diff_ha >= 0 ? "+" : ""}${r.diff_ha.toLocaleString()}</td>
            <td style="text-align:right">${r.ratio_pct !== null ? r.ratio_pct.toFixed(1) + "%" : "—"}</td>
            <td>${badge(r.status)}</td>
          </tr>`).join("")}
      </tbody>
    </table>`;

  if (ch) {
    const xLbls = comp.map((r) => `${r.district}\n${r.crop.split(" ")[0]}`);
    ch.setOption({
      animation: false,
      backgroundColor: "transparent",
      tooltip: { trigger: "axis", axisPointer: { type: "shadow" }, backgroundColor: "#0b1222", textStyle: { color: "#e8eef7", fontSize: 11 } },
      legend: { top: 4, textStyle: { color: "#cbd5e1", fontSize: 11 } },
      grid: { left: 60, right: 16, top: 36, bottom: 52 },
      xAxis: { type: "category", data: xLbls, axisLabel: { color: "#cbd5e1", fontSize: 10 } },
      yAxis: { type: "value", axisLabel: { color: "#93a4c3", fontSize: 10, formatter: (v) => v >= 1e3 ? `${(v/1e3).toFixed(0)}k` : v }, splitLine: { lineStyle: { color: "rgba(148,163,184,0.12)" } } },
      series: [
        { name: "Live Raster (Ha)", type: "bar", data: comp.map((r) => r.live_ha), itemStyle: { color: "#38bdf8", borderRadius: [3, 3, 0, 0] } },
        { name: `DES Official ${year} (Ha)`, type: "bar", data: comp.map((r) => r.des_ha), itemStyle: { color: "#10b981", borderRadius: [3, 3, 0, 0] } },
      ],
    }, true);
  }
}

// ── Init & Event Wiring ───────────────────────────────────────────────────────

export function initStep4() {
  // Subtab switcher inside Step 4
  document.querySelectorAll("#s4Subtabs .subtab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#s4Subtabs .subtab").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".s4-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(btn.dataset.s4tab).classList.add("active");
      setTimeout(resizeStep4Charts, 40);
    });
  });

  // Upload DES Excel (works 100% in browser via SheetJS!)
  document.getElementById("s4DesFile").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const strict = document.getElementById("s4DesStrict").checked;
      const parsed = await parseDesExcelFile(file, strict);
      s4.desFilename = parsed.filename;
      s4.desRawRows = parsed.raw_rows;
      s4.desRecords = parsed.records;
      document.getElementById("s4DesSourceLbl").textContent = `${parsed.filename} (${parsed.row_count.toLocaleString()} rows)`;
      populateDesFilters();
      renderDesViews();
      renderCompareMappingUI();
      toast(`Loaded DES file: ${parsed.row_count.toLocaleString()} rows!`, "ok");
    } catch (err) {
      toast(`DES load error: ${err.message}`, "err");
    }
    e.target.value = "";
  });

  // Strict toggle
  document.getElementById("s4DesStrict").addEventListener("change", (e) => {
    if (!s4.desRawRows) return;
    s4.desRecords = cleanDesRecords(s4.desRawRows, e.target.checked);
    document.getElementById("s4DesSourceLbl").textContent = `${s4.desFilename} (${s4.desRecords.length.toLocaleString()} rows)`;
    populateDesFilters();
    renderDesViews();
  });

  // Demo DES + Live comparison loader (instant everywhere — PC, Pages, Android!)
  document.getElementById("btnLoadDesDemo").addEventListener("click", () => {
    const demo = generateDemoDesDataset();
    s4.desFilename = demo.filename;
    s4.desRawRows = demo.raw_rows;
    s4.desRecords = demo.records;
    document.getElementById("s4DesSourceLbl").textContent = `${demo.filename} (${demo.row_count} rows · Demo)`;

    // Also attach a realistic simulated live Haryana raster summary if none loaded yet
    if (!s4.liveResult) {
      s4.liveResult = {
        updated_at: new Date().toLocaleTimeString(),
        raster_name: "HR_Rabi_2026_Demo.tif",
        crs: "EPSG:32644",
        unit: "ha",
        code_col: "code",
        districts: ["Bhiwani", "Rohtak", "Charkhi Dadri"],
        rows: [
          { code: 1, label: "Wheat", districts: { Bhiwani: 129800, Rohtak: 98400, "Charkhi Dadri": 53900 }, total: 282100, delta_total: 0, deltas: {} },
          { code: 2, label: "Mustard", districts: { Bhiwani: 124600, Rohtak: 33100, "Charkhi Dadri": 76800 }, total: 234500, delta_total: 0, deltas: {} },
          { code: 3, label: "Gram / Chickpea", districts: { Bhiwani: 12800, Rohtak: 3100, "Charkhi Dadri": 4800 }, total: 20700, delta_total: 0, deltas: {} },
        ],
      };
      renderLiveTable(s4.liveResult);
    }

    populateDesFilters();
    renderDesViews();
    renderCompareMappingUI();
    renderComparisonView();
    toast("Loaded DES + Live Haryana Demo comparison!", "ok");
  });

  // Filters
  document.getElementById("s4DesState").addEventListener("change", () => {
    const avail = new Set(getDesAvailDistricts());
    s4.desSelectedDists = new Set([...s4.desSelectedDists].filter((d) => avail.has(d)));
    updateDesDistBtn();
    renderDesViews();
  });
  ["s4DesCrop", "s4DesSeason", "s4DesYear", "s4DesChartMode"].forEach((id) => {
    document.getElementById(id).addEventListener("change", renderDesViews);
  });
  document.getElementById("s4DesSearch").addEventListener("input", renderDesViews);
  document.getElementById("btnDesReset").addEventListener("click", () => {
    document.getElementById("s4DesState").value = "ALL";
    s4.desSelectedDists.clear();
    updateDesDistBtn();
    document.getElementById("s4DesCrop").value = "ALL";
    document.getElementById("s4DesSeason").value = "ALL";
    document.getElementById("s4DesYear").value = "2024-25";
    document.getElementById("s4DesSearch").value = "";
    renderDesViews();
  });
  document.getElementById("btnDesExportCsv").addEventListener("click", () => {
    if (!s4.desFiltered.length) return toast("No filtered DES records to export.", "warn");
    downloadRecordsAsCsv(s4.desFiltered, "DES_Filtered_Area_Ha.csv");
    toast("Exported DES CSV!", "ok");
  });

  // Multi-district modal for DES
  const dModal = document.getElementById("desDistModal");
  const dList = document.getElementById("desDistList");
  const dSearch = document.getElementById("desDistSearch");
  const renderDistModalList = () => {
    const q = dSearch.value.trim().toLowerCase();
    const avail = getDesAvailDistricts().filter((d) => !q || d.toLowerCase().includes(q));
    dList.innerHTML = avail.map((d) =>
      `<label class="check-inline compact"><input type="checkbox" value="${d}" ${s4.desSelectedDists.has(d) ? "checked" : ""} /> ${d}</label>`
    ).join("");
  };
  document.getElementById("s4DesDistBtn").addEventListener("click", () => {
    if (!s4.desRecords.length) return toast("Load DES Excel or click Load Demo first.", "warn");
    dSearch.value = "";
    renderDistModalList();
    dModal.style.display = "flex";
  });
  dSearch.addEventListener("input", renderDistModalList);
  document.getElementById("closeDesDistModal").addEventListener("click", () => { dModal.style.display = "none"; });
  document.getElementById("btnDesDistSelectVis").addEventListener("click", () => {
    dList.querySelectorAll("input").forEach((i) => { i.checked = true; });
  });
  document.getElementById("btnDesDistClear").addEventListener("click", () => {
    dList.querySelectorAll("input").forEach((i) => { i.checked = false; });
  });
  document.getElementById("btnDesDistApply").addEventListener("click", () => {
    const visible = new Set([...dList.querySelectorAll("input")].map((i) => i.value));
    const next = new Set([...s4.desSelectedDists].filter((d) => !visible.has(d)));
    dList.querySelectorAll("input:checked").forEach((i) => next.add(i.value));
    s4.desSelectedDists = next;
    updateDesDistBtn();
    dModal.style.display = "none";
    renderDesViews();
  });

  // Comparison selectors
  ["s4CompareYear", "s4CompareSeason"].forEach((id) => {
    document.getElementById(id).addEventListener("change", renderComparisonView);
  });

  // Live LULC controls (Local FastAPI)
  document.getElementById("s4LiveRasterFile")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const info = await apiUpload("/api/step4/upload-live-raster", file);
      s4.liveRasterPath = info.path;
      s4.liveRasterInfo = info;
      document.getElementById("s4LiveRasterPath").value = info.path;
      document.getElementById("s4LiveCodeCol").innerHTML = info.vat_columns.map((c) => `<option value="${c}" ${c === info.default_code_col ? "selected" : ""}>${c}</option>`).join("");
      document.getElementById("s4LiveRasterInfo").textContent = `${info.filename} | ${info.crs} | ${info.width}×${info.height} px | Recode: ${info.default_code_col}`;
      toast("Live raster loaded!", "ok");
    } catch (err) { toast(err.message, "err"); }
  });
  document.getElementById("btnLiveLoadRasterPath")?.addEventListener("click", async () => {
    const path = document.getElementById("s4LiveRasterPath").value.trim();
    if (!path) return;
    try {
      const info = await apiJson("/api/step4/inspect-live-raster-path", { method: "POST", body: { path } });
      s4.liveRasterPath = info.path;
      s4.liveRasterInfo = info;
      document.getElementById("s4LiveCodeCol").innerHTML = info.vat_columns.map((c) => `<option value="${c}" ${c === info.default_code_col ? "selected" : ""}>${c}</option>`).join("");
      document.getElementById("s4LiveRasterInfo").textContent = `${info.filename} | ${info.crs} | ${info.width}×${info.height} px`;
      toast("Local ERDAS/GeoTIFF path attached for live polling!", "ok");
    } catch (err) { toast(err.message, "err"); }
  });
  document.getElementById("s4LiveShpFile")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const info = await apiUpload("/api/step1/upload-aoi", file);
      s4.liveShpPath = info.upload_path;
      renderLiveShpControls(info);
      document.getElementById("s4LiveShpInfo").textContent = `${file.name}: ${info.feature_count} features`;
      toast("Boundary shapefile loaded!", "ok");
    } catch (err) { toast(err.message, "err"); }
  });
  document.getElementById("s4LiveStateField")?.addEventListener("change", populateLiveStateVals);
  document.getElementById("s4LiveStateVal")?.addEventListener("change", populateLiveDistrictChecks);
  document.getElementById("s4LiveDistField")?.addEventListener("change", populateLiveDistrictChecks);
  document.getElementById("btnLiveSelAll")?.addEventListener("click", () => {
    document.querySelectorAll("#s4LiveDistChecks input").forEach((i) => { i.checked = true; s4.liveSelectedDists.add(i.value); });
  });
  document.getElementById("btnLiveClrAll")?.addEventListener("click", () => {
    document.querySelectorAll("#s4LiveDistChecks input").forEach((i) => { i.checked = false; });
    s4.liveSelectedDists.clear();
  });
  document.getElementById("btnLiveCalcNow")?.addEventListener("click", () => runLiveCompute(false));
  document.getElementById("btnLiveTogglePoll")?.addEventListener("click", () => {
    if (isStaticMode()) {
      return toast("Live disk polling requires the local Python backend (start_app.bat).", "warn");
    }
    const btn = document.getElementById("btnLiveTogglePoll");
    if (!s4.liveIsPolling) {
      s4.liveIsPolling = true;
      btn.textContent = "⏹ Stop Live Monitor";
      const sec = Math.max(1, Number(document.getElementById("s4LivePollSec").value || 2));
      runLiveCompute(false);
      s4.liveTimer = setInterval(() => runLiveCompute(true), sec * 1000);
    } else {
      s4.liveIsPolling = false;
      clearInterval(s4.liveTimer);
      btn.textContent = "▶ Start Live Monitor";
    }
  });
  document.getElementById("btnLiveExportCsv")?.addEventListener("click", () => {
    if (!s4.liveResult?.rows?.length) return toast("No live area table yet.", "warn");
    const recs = s4.liveResult.rows.map((r) => ({ code: r.code, label: r.label, ...r.districts, Total: r.total, Delta_Total: r.delta_total }));
    downloadRecordsAsCsv(recs, "Live_LULC_District_Areas.csv");
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && dModal && dModal.style.display !== "none") {
      dModal.style.display = "none";
    }
  });

  window.addEventListener("resize", resizeStep4Charts);
}
