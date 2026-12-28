import { apiDownloadPost, apiJson, apiUpload, toast } from "./api.js";
import { formatNdviVals, getCropByCode, state, totalAssignedStats } from "./state.js";

const charts = {};
let simExcluded = new Set();     // manual unchecked overrides in Similarity tab
let simManualIncl = new Set();   // manual checked overrides in Similarity tab
let simRanked = [];              // latest ranked distance list from backend
let filterExcluded = new Set();  // manual unchecked overrides in Filter tab
let twRanked = [];               // latest ranked TWDTW matches
let simHoveredCid = null;
let synthSelectedCid = null;
let inspectedCid = null;
let activeSubtab = "tabManual";

function computeCurveMetrics(vals, bands) {
  const clean = (vals || []).map((v, i) => ({ v, b: bands[i] || `B${i + 1}` })).filter((x) => x.v !== null && x.v !== undefined && !Number.isNaN(x.v));
  if (!clean.length) return { peak: 0, peakBand: "—", min: 0, amp: 0, early: 0, late: 0, slope: 0 };
  const peakObj = clean.reduce((a, b) => (b.v > a.v ? b : a));
  const minObj = clean.reduce((a, b) => (b.v < a.v ? b : a));
  const third = Math.max(1, Math.floor(clean.length / 3));
  const avg = (arr) => arr.reduce((s, x) => s + x.v, 0) / Math.max(1, arr.length);
  const slope = clean.length >= 2 ? clean[clean.length - 1].v - clean[clean.length - 2].v : 0;
  return {
    peak: peakObj.v,
    peakBand: peakObj.b,
    min: minObj.v,
    amp: peakObj.v - minObj.v,
    early: avg(clean.slice(0, third)),
    late: avg(clean.slice(-third)),
    slope,
  };
}

function openSignatureInspector(cid) {
  if (cid === null || cid === undefined || !state.step2.clusters.includes(Number(cid))) return;
  cid = Number(cid);
  inspectedCid = cid;
  const key = String(cid);
  const box = document.getElementById("sigInspector");
  if (!box) return;
  box.style.display = "flex";

  const st = totalAssignedStats();
  const area = Number(state.step2.areas[key] || 0);
  const pct = st.totalArea > 0 ? (area / st.totalArea) * 100 : 0;
  const code = Number(state.step2.assignments[key] || 0);
  const crop = getCropByCode(code);
  const method = state.step2.methods[key] || "unassigned";
  const predCode = state.step2.synthResult?.predictions?.[key];

  document.getElementById("sigInspId").textContent = `Cluster ${cid}`;
  document.getElementById("sigInspArea").textContent = `${area.toLocaleString(undefined, { maximumFractionDigits: 1 })} ha`;
  document.getElementById("sigInspPct").textContent = `${pct.toFixed(2)}%`;

  let subHtml = `<span class="dot" style="background:${crop.color};margin-right:2px;"></span><strong>${crop.name}</strong>`;
  if (code !== 0) subHtml += `<span>(${method})</span>`;
  if (predCode !== undefined) {
    const pc = getCropByCode(predCode);
    subHtml += `<span style="color:#fbbf24">· DT: ${pc.name}</span>`;
  }
  document.getElementById("sigInspClassRow").innerHTML = subHtml;

  const ndviVals = formatNdviVals(state.step2.ndviProfiles[key] || []);
  const vhVals = state.step2.vhProfiles[key] || [];
  const m = computeCurveMetrics(ndviVals, state.step2.ndviBands);

  const simEntry = simRanked.find((r) => r.cluster_id === cid);
  const twEntry = twRanked.find((r) => r.cid === cid);
  const extraLabel = activeSubtab === "tabSim" && simEntry
    ? { lbl: "Sim Dist", val: simEntry.distance.toFixed(4), cls: simEntry.matched ? "hi" : "" }
    : activeSubtab === "tabTwdtw" && twEntry
    ? { lbl: "TWDTW Dist", val: twEntry.dist.toFixed(4), cls: twEntry.matched ? "warn" : "" }
    : { lbl: "Last Slope", val: `${m.slope >= 0 ? "+" : ""}${m.slope.toFixed(3)}`, cls: m.slope >= 0 ? "hi" : "" };

  document.getElementById("sigInspMetrics").innerHTML = `
    <div class="sig-metric"><div class="m-lbl">Peak NDVI</div><div class="m-val hi">${m.peak.toFixed(3)}</div></div>
    <div class="sig-metric"><div class="m-lbl">Peak Band</div><div class="m-val">${String(m.peakBand).replace(/_mean$/i, "")}</div></div>
    <div class="sig-metric"><div class="m-lbl">Amplitude</div><div class="m-val">${m.amp.toFixed(3)}</div></div>
    <div class="sig-metric"><div class="m-lbl">Early Mean</div><div class="m-val">${m.early.toFixed(3)}</div></div>
    <div class="sig-metric"><div class="m-lbl">Late Mean</div><div class="m-val">${m.late.toFixed(3)}</div></div>
    <div class="sig-metric"><div class="m-lbl">${extraLabel.lbl}</div><div class="m-val ${extraLabel.cls}">${extraLabel.val}</div></div>`;

  // Sync assign dropdown
  const assignSel = document.getElementById("sigInspAssignSel");
  assignSel.innerHTML = state.cropClasses.map((c) => `<option value="${c.code}">${c.code}: ${c.name}</option>`).join("");
  assignSel.value = String(predCode !== undefined && code === 0 ? predCode : code);

  // Mini sparkline chart comparing selected cluster vs active reference / assigned crop mean
  const ch = getChart("chartSigInsp");
  if (ch) {
    const series = [{
      name: `Cluster ${cid}`,
      type: "line",
      data: ndviVals,
      symbol: "circle",
      symbolSize: 5,
      lineStyle: { width: 2.5, color: "#38bdf8" },
      itemStyle: { color: "#38bdf8" },
      areaStyle: { color: "rgba(56,189,248,0.12)" },
    }];
    const refInfo = activeSubtab === "tabSim" ? getSimRefPayload() : null;
    if (refInfo && refInfo.isPrototype && refInfo.ref_ndvi_profile) {
      series.push({
        name: refInfo.label,
        type: "line",
        data: formatNdviVals(refInfo.ref_ndvi_profile),
        showSymbol: false,
        lineStyle: { width: 1.8, color: "#ef4444", type: "dashed" },
      });
    } else if (refInfo && refInfo.ref_id !== null && refInfo.ref_id !== cid) {
      series.push({
        name: `Ref C${refInfo.ref_id}`,
        type: "line",
        data: formatNdviVals(state.step2.ndviProfiles[String(refInfo.ref_id)] || []),
        showSymbol: false,
        lineStyle: { width: 1.8, color: "#ef4444", type: "dashed" },
      });
    } else if (activeSubtab === "tabTwdtw" && state.step2.twRef !== null && state.step2.twRef !== cid) {
      series.push({
        name: `Ref C${state.step2.twRef}`,
        type: "line",
        data: formatNdviVals(state.step2.ndviProfiles[String(state.step2.twRef)] || []),
        showSymbol: false,
        lineStyle: { width: 1.8, color: "#ef4444", type: "dashed" },
      });
    } else if (code !== 0) {
      const meanP = computeCropMeanProfile(code, false);
      if (meanP) {
        series.push({
          name: `Mean ${crop.name}`,
          type: "line",
          data: formatNdviVals(meanP),
          showSymbol: false,
          lineStyle: { width: 1.5, color: crop.color, type: "dashed" },
        });
      }
    }
    ch.setOption({
      animation: false,
      backgroundColor: "transparent",
      tooltip: { trigger: "axis", backgroundColor: "#0f172a", textStyle: { color: "#e8eef7", fontSize: 10 } },
      grid: { left: 36, right: 8, top: 8, bottom: 22 },
      xAxis: { type: "category", data: state.step2.ndviBands.map((b) => b.replace(/_mean$/i, "")), axisLabel: { color: "#93a4c3", fontSize: 9, rotate: 25 } },
      yAxis: { type: "value", scale: true, axisLabel: { color: "#93a4c3", fontSize: 9 }, splitLine: { lineStyle: { color: "rgba(148,163,184,0.12)" } } },
      series,
    }, true);
    setTimeout(() => ch.resize(), 10);
  }

  // Exact band-by-band table
  const hasVh = vhVals.length > 0;
  let tbl = `<thead><tr><th>Band</th><th>NDVI</th>${hasVh ? "<th>VH (dB)</th>" : ""}</tr></thead><tbody>`;
  state.step2.ndviBands.forEach((b, i) => {
    const nv = ndviVals[i];
    const vv = vhVals[i];
    tbl += `<tr><td>${b.replace(/_mean$/i, "")}</td><td>${nv !== null && nv !== undefined ? Number(nv).toFixed(4) : "—"}</td>${hasVh ? `<td>${vv !== null && vv !== undefined ? Number(vv).toFixed(2) : "—"}</td>` : ""}</tr>`;
  });
  tbl += "</tbody>";
  document.getElementById("sigInspTable").innerHTML = tbl;
}

function initSignatureInspector() {
  const box = document.getElementById("sigInspector");
  document.getElementById("closeSigInspector")?.addEventListener("click", () => {
    box.style.display = "none";
    inspectedCid = null;
  });

  document.getElementById("btnSigInspAssign")?.addEventListener("click", () => {
    if (inspectedCid === null) return;
    const code = Number(document.getElementById("sigInspAssignSel").value);
    state.step2.assignments[String(inspectedCid)] = code;
    state.step2.methods[String(inspectedCid)] = "inspector";
    toast(`Assigned C${inspectedCid} → ${getCropByCode(code).name}`, "ok");
    refreshAllViews();
    openSignatureInspector(inspectedCid);
  });

  document.getElementById("btnSigInspSetSimRef")?.addEventListener("click", () => {
    if (inspectedCid === null) return;
    const cid = inspectedCid;
    document.querySelector('#s2Subtabs .subtab[data-tab="tabSim"]')?.click();
    setSimRef(cid);
    openSignatureInspector(cid);
  });

  document.getElementById("btnSigInspSetTwRef")?.addEventListener("click", () => {
    if (inspectedCid === null) return;
    const cid = inspectedCid;
    document.querySelector('#s2Subtabs .subtab[data-tab="tabTwdtw"]')?.click();
    setTwRef(cid);
    openSignatureInspector(cid);
  });

  document.getElementById("btnSigInspQueue")?.addEventListener("click", () => {
    if (inspectedCid === null) return;
    const cid = inspectedCid;
    const code = Number(document.getElementById("sigInspAssignSel").value);
    if (!state.step2.simQueue.some((q) => q.ref_id === cid)) {
      state.step2.simQueue.push({ ref_id: cid, target_code: code, label: `C${cid}` });
      renderQueue("s2SimQueue", state.step2.simQueue);
      toast(`Queued C${cid} → ${getCropByCode(code).name}`, "ok");
    } else {
      toast(`C${cid} is already in queue`, "warn");
    }
  });

  // Draggable header
  const handle = document.getElementById("sigInspDrag");
  let dragging = false, offX = 0, offY = 0;
  handle?.addEventListener("mousedown", (e) => {
    if (e.target.closest("button")) return;
    dragging = true;
    const rect = box.getBoundingClientRect();
    offX = e.clientX - rect.left;
    offY = e.clientY - rect.top;
    box.style.right = "auto";
    box.style.left = `${rect.left}px`;
    box.style.top = `${rect.top}px`;
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const x = Math.max(8, Math.min(window.innerWidth - box.offsetWidth - 8, e.clientX - offX));
    const y = Math.max(8, Math.min(window.innerHeight - 60, e.clientY - offY));
    box.style.left = `${x}px`;
    box.style.top = `${y}px`;
  });
  window.addEventListener("mouseup", () => { dragging = false; });
}

function getChart(id) {
  const el = document.getElementById(id);
  if (!el || typeof echarts === "undefined") return null;
  if (!charts[id]) {
    charts[id] = echarts.init(el, null, { renderer: "canvas" });
  }
  return charts[id];
}

export function resizeStep2Charts() {
  Object.values(charts).forEach((c) => {
    try { c.resize(); } catch (_) {}
  });
}

function baseChartOpts(xData, series, extra = {}) {
  return {
    animation: false,
    backgroundColor: "transparent",
    tooltip: {
      trigger: "item",
      backgroundColor: "#0b1222",
      borderColor: "#3b82f6",
      borderWidth: 1,
      textStyle: { color: "#e8eef7", fontSize: 11 },
      formatter: (p) => {
        if (!p.seriesName) return "";
        const val = typeof p.value === "number" ? p.value.toFixed(3) : p.value;
        const m = String(p.seriesName).match(/^Cluster\s+(\d+)/);
        if (m) {
          const cid = m[1];
          const area = Number(state.step2.areas[cid] || 0).toFixed(1);
          const code = Number(state.step2.assignments[cid] || 0);
          const crop = getCropByCode(code).name;
          const distEntry = simRanked.find((r) => String(r.cluster_id) === cid);
          const distLine = (activeSubtab === "tabSim" && distEntry)
            ? `<br/>Dist: <b style="color:#6ee7b7">${distEntry.distance.toFixed(4)}</b>`
            : "";
          const predCode = state.step2.synthResult?.predictions?.[cid];
          const predLine = (activeSubtab === "tabSynth" && predCode !== undefined)
            ? `<br/>Predicted: <b style="color:#fbbf24">${getCropByCode(predCode).name}</b>`
            : "";
          return `<b>Cluster ${cid}</b> (${area} ha)<br/>Class: ${crop}${predLine}${distLine}<br/>${p.name}: <b>${val}</b>`;
        }
        return `<b>${p.seriesName}</b><br/>${p.name}: <b>${val}</b>`;
      },
    },
    grid: { left: 48, right: 16, top: 18, bottom: 38 },
    xAxis: {
      type: "category",
      data: xData,
      axisLabel: { color: "#93a4c3", fontSize: 10, rotate: xData.length > 10 ? 35 : 0 },
      axisLine: { lineStyle: { color: "#334155" } },
    },
    yAxis: {
      type: "value",
      scale: true,
      axisLabel: { color: "#93a4c3", fontSize: 10 },
      splitLine: { lineStyle: { color: "rgba(148,163,184,0.12)" } },
    },
    series,
    ...extra,
  };
}

function parseClusterFromParams(params) {
  const m = String(params?.seriesName || "").match(/^Cluster\s+(\d+)/);
  return m ? Number(m[1]) : null;
}

function syncAllCropDropdowns() {
  const optsHtml = state.cropClasses
    .map((c) => `<option value="${c.code}">${c.code}: ${c.name}</option>`)
    .join("");
  document.querySelectorAll(".crop-select").forEach((sel) => {
    const prev = sel.value;
    sel.innerHTML = optsHtml;
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  });
}

function computeCropMeanProfile(code, useVh = false) {
  const bands = useVh ? state.step2.vhBands : state.step2.ndviBands;
  const profs = useVh ? state.step2.vhProfiles : state.step2.ndviProfiles;
  if (!bands.length) return null;
  const members = state.step2.clusters.filter((cid) => Number(state.step2.assignments[String(cid)] || 0) === Number(code));
  if (!members.length) return null;
  const out = bands.map((_, bi) => {
    const vals = members.map((cid) => profs[String(cid)]?.[bi]).filter((v) => v !== null && v !== undefined && !Number.isNaN(v));
    if (!vals.length) return null;
    return Number((vals.reduce((a, b) => a + Number(b), 0) / vals.length).toFixed(5));
  });
  return out;
}

function syncRefDropdowns() {
  // Include assigned Crop Class Mean prototypes at top of Similarity dropdown!
  const protoOpts = [];
  for (const c of state.cropClasses) {
    if (c.code === 0) continue;
    const cnt = state.step2.clusters.filter((cid) => Number(state.step2.assignments[String(cid)] || 0) === Number(c.code)).length;
    if (cnt > 0) {
      protoOpts.push(`<option value="crop:${c.code}">★ Mean Prototype: ${c.name} (${cnt}c)</option>`);
    }
  }
  const clusterOpts = state.step2.clusters.map((cid) => {
    const code = Number(state.step2.assignments[String(cid)] || 0);
    const crop = code !== 0 ? ` [${getCropByCode(code).name}]` : "";
    return `<option value="${cid}">Cluster ${cid}${crop}</option>`;
  });

  const sSel = document.getElementById("s2SimRef");
  if (sSel) {
    const prev = sSel.value;
    sSel.innerHTML = ['<option value="">— Select Reference —</option>']
      .concat(protoOpts)
      .concat(clusterOpts)
      .join("");
    if (prev && [...sSel.options].some((o) => o.value === prev)) sSel.value = prev;
    else if (state.step2.simRef !== null) sSel.value = String(state.step2.simRef);
  }

  const tSel = document.getElementById("s2TwRef");
  if (tSel) {
    tSel.innerHTML = ['<option value="">— Select Reference —</option>'].concat(clusterOpts).join("");
    if (state.step2.twRef !== null) tSel.value = String(state.step2.twRef);
  }
}

function renderSummaryAndAreaChart() {
  const st = totalAssignedStats();
  document.getElementById("s2QuickStats").textContent =
    `${st.assigned} / ${st.total} Assigned · ${st.totalArea.toLocaleString(undefined, { maximumFractionDigits: 1 })} Ha`;

  const body = document.getElementById("s2StatsBody");
  let html = `<div class="stats-row"><span>Total Clusters</span><strong>${st.total}</strong></div>`;
  html += `<div class="stats-row"><span>Assigned</span><strong style="color:#34d399">${st.assigned}</strong></div>`;
  html += `<div class="stats-row" style="margin-bottom:6px;"><span>Remaining</span><strong style="color:#fbbf24">${st.remaining}</strong></div>`;

  const barLabels = [];
  const barVals = [];
  for (const c of state.cropClasses) {
    const info = st.byCrop[c.code];
    if (!info) continue;
    html += `<div class="stats-row"><span><span class="dot" style="background:${c.color}"></span>${c.name}</span><span>${info.count}c · ${info.area.toLocaleString(undefined, { maximumFractionDigits: 1 })} ha</span></div>`;
    if (c.code !== 0 && info.area > 0) {
      barLabels.push(c.name.split("(")[0].trim());
      barVals.push({ value: Number(info.area.toFixed(1)), itemStyle: { color: c.color } });
    }
  }
  body.innerHTML = html;

  const ch = getChart("chartAreaBar");
  const hint = document.getElementById("areaChartHint");
  if (ch) {
    if (!barLabels.length) {
      hint.textContent = "Showing unassigned total (assign crops above to compare)";
      const un = st.byCrop[0] || { area: 0 };
      ch.setOption({
        animation: false,
        tooltip: { trigger: "axis", backgroundColor: "#0b1222", textStyle: { color: "#e8eef7" } },
        grid: { left: 68, right: 16, top: 18, bottom: 32 },
        xAxis: { type: "category", data: ["Unassigned / Fallow"], axisLabel: { color: "#93a4c3", fontSize: 11 } },
        yAxis: { type: "value", axisLabel: { color: "#93a4c3", fontSize: 10 }, splitLine: { lineStyle: { color: "rgba(148,163,184,0.12)" } } },
        series: [{ type: "bar", data: [{ value: Number(un.area.toFixed(1)), itemStyle: { color: "#475569", borderRadius: [4, 4, 0, 0] } }], barMaxWidth: 56, label: { show: true, position: "top", color: "#cbd5e1", formatter: (p) => `${p.value.toLocaleString()} ha` } }],
      }, true);
    } else {
      hint.textContent = `${barLabels.length} crop class(es) assigned`;
      ch.setOption({
        animation: false,
        tooltip: { trigger: "axis", backgroundColor: "#0b1222", textStyle: { color: "#e8eef7" } },
        grid: { left: 62, right: 14, top: 20, bottom: 42 },
        xAxis: { type: "category", data: barLabels, axisLabel: { color: "#93a4c3", fontSize: 10, rotate: 18 } },
        yAxis: { type: "value", axisLabel: { color: "#93a4c3", fontSize: 10 }, splitLine: { lineStyle: { color: "rgba(148,163,184,0.12)" } } },
        series: [{ type: "bar", data: barVals.map((b) => ({ ...b, itemStyle: { ...b.itemStyle, borderRadius: [4, 4, 0, 0] } })), barMaxWidth: 44, label: { show: true, position: "top", color: "#e8eef7", fontSize: 10, formatter: (p) => `${p.value.toLocaleString()}` } }],
      }, true);
    }
  }
}

function getBatchClusters() {
  const start = state.step2.batchIdx * 10;
  return state.step2.clusters.slice(start, start + 10);
}

function renderBatchSelector() {
  const sel = document.getElementById("s2BatchSelect");
  const total = state.step2.clusters.length;
  const numBatches = Math.max(1, Math.ceil(total / 10));
  const opts = [];
  for (let i = 0; i < numBatches; i++) {
    const slice = state.step2.clusters.slice(i * 10, i * 10 + 10);
    if (!slice.length) continue;
    opts.push(`<option value="${i}">Batch ${i + 1}: C${slice[0]}–C${slice[slice.length - 1]}</option>`);
  }
  sel.innerHTML = opts.join("");
  state.step2.batchIdx = Math.min(state.step2.batchIdx, Math.max(0, numBatches - 1));
  sel.value = String(state.step2.batchIdx);
}

function renderManualTab() {
  const batch = getBatchClusters();
  const listEl = document.getElementById("s2BatchList");
  const anySelected = state.step2.selectedIds.size > 0;
  const selHint = document.getElementById("manualSelHint");
  selHint.textContent = anySelected
    ? `${state.step2.selectedIds.size} selected: ${[...state.step2.selectedIds].sort((a, b) => a - b).map((c) => "C" + c).join(", ")}`
    : "Click curve to select · Shift-click multi-select";

  listEl.innerHTML = batch.map((cid, idx) => {
    const code = Number(state.step2.assignments[String(cid)] || 0);
    const crop = getCropByCode(code);
    const isSel = state.step2.selectedIds.has(cid);
    const area = Number(state.step2.areas[String(cid)] || 0);
    return `
      <div class="cluster-item ${isSel ? "selected" : ""}" data-cid="${cid}">
        <span class="cluster-swatch" style="background:${state.batchPalette[idx % state.batchPalette.length]}"></span>
        <strong>C${cid}</strong>
        <span class="hint">${area.toFixed(1)} ha</span>
        <span class="cluster-tag ${code !== 0 ? "assigned" : ""}">${crop.name}</span>
      </div>`;
  }).join("");

  listEl.querySelectorAll(".cluster-item").forEach((el) => {
    el.addEventListener("click", () => {
      const cid = Number(el.dataset.cid);
      if (state.step2.selectedIds.has(cid)) state.step2.selectedIds.delete(cid);
      else state.step2.selectedIds.add(cid);
      renderManualTab();
      openSignatureInspector(cid);
    });
  });

  const bindManualClick = (ch) => {
    ch.off("click");
    ch.on("click", (params) => {
      const cid = parseClusterFromParams(params);
      if (cid === null) return;
      if (params.event?.event?.shiftKey) {
        if (state.step2.selectedIds.has(cid)) state.step2.selectedIds.delete(cid);
        else state.step2.selectedIds.add(cid);
      } else {
        if (state.step2.selectedIds.size === 1 && state.step2.selectedIds.has(cid)) {
          state.step2.selectedIds.clear();
        } else {
          state.step2.selectedIds = new Set([cid]);
        }
      }
      renderManualTab();
      openSignatureInspector(cid);
    });
  };

  const ndviSeries = batch.map((cid, idx) => {
    const isSel = state.step2.selectedIds.has(cid);
    const color = state.batchPalette[idx % state.batchPalette.length];
    return {
      name: `Cluster ${cid}`,
      type: "line",
      silent: false,
      triggerLineEvent: true,
      data: formatNdviVals(state.step2.ndviProfiles[String(cid)]),
      showSymbol: true,
      symbol: "circle",
      symbolSize: isSel ? 8 : 6,
      emphasis: { focus: "series", lineStyle: { width: 4, opacity: 1 }, itemStyle: { opacity: 1 } },
      lineStyle: { width: !anySelected ? 2.2 : isSel ? 4.0 : 1.1, opacity: !anySelected ? 1 : isSel ? 1 : 0.18, color },
      itemStyle: { color, opacity: !anySelected ? 1 : isSel ? 1 : 0.18 },
      z: isSel ? 10 : 2,
    };
  });

  const chN = getChart("chartManualNdvi");
  if (chN) {
    chN.setOption(baseChartOpts(state.step2.ndviBands, ndviSeries), true);
    bindManualClick(chN);
  }

  const hasVh = state.step2.vhBands.length > 0;
  document.getElementById("manualVhWrap").style.display = hasVh ? "block" : "none";
  if (hasVh) {
    const vhSeries = batch.map((cid, idx) => {
      const isSel = state.step2.selectedIds.has(cid);
      const color = state.batchPalette[idx % state.batchPalette.length];
      return {
        name: `Cluster ${cid}`,
        type: "line",
        silent: false,
        triggerLineEvent: true,
        data: state.step2.vhProfiles[String(cid)] || [],
        showSymbol: true,
        symbol: "circle",
        symbolSize: isSel ? 7 : 6,
        emphasis: { focus: "series", lineStyle: { width: 4, opacity: 1 }, itemStyle: { opacity: 1 } },
        lineStyle: { width: !anySelected ? 2 : isSel ? 3.8 : 1, opacity: !anySelected ? 1 : isSel ? 1 : 0.16, color },
        itemStyle: { color, opacity: !anySelected ? 1 : isSel ? 1 : 0.16 },
        z: isSel ? 10 : 2,
      };
    });
    const chV = getChart("chartManualVh");
    if (chV) {
      chV.setOption(baseChartOpts(state.step2.vhBands, vhSeries), true);
      bindManualClick(chV);
    }
  }
  document.getElementById("manualNdviTitle").textContent =
    batch.length ? `Phenology Signatures (NDVI) — C${batch[0]} to C${batch[batch.length - 1]}` : "Phenology Signatures (NDVI)";
}

// ── TAB 2: ADVANCED FILTER ────────────────────────────────────────────────────

function getEffectiveFilterMatches() {
  return state.step2.filterMatches.filter((c) => !filterExcluded.has(c));
}

function renderFilterMatchList() {
  const list = document.getElementById("s2FilterMatchList");
  if (!state.step2.filterMatches.length) {
    list.innerHTML = `<div class="hint" style="padding:8px;">No matches yet. Click a preset or Apply Filter.</div>`;
    return;
  }
  const eff = getEffectiveFilterMatches();
  const ha = eff.reduce((acc, cid) => acc + Number(state.step2.areas[String(cid)] || 0), 0);
  document.getElementById("s2FilterStatus").textContent = `Matches: ${eff.length} / ${state.step2.filterMatches.length} | Area: ${ha.toLocaleString(undefined, { maximumFractionDigits: 1 })} Ha`;

  list.innerHTML = state.step2.filterMatches.map((cid) => {
    const excl = filterExcluded.has(cid);
    const area = Number(state.step2.areas[String(cid)] || 0).toFixed(1);
    return `
      <div class="ranked-item ${excl ? "is-excluded" : "is-match"}" data-cid="${cid}">
        <input type="checkbox" ${excl ? "" : "checked"} />
        <strong>C${cid}</strong>
        <span class="hint">${area} ha</span>
      </div>`;
  }).join("");

  list.querySelectorAll(".ranked-item").forEach((el) => {
    el.addEventListener("click", (e) => {
      const cid = Number(el.dataset.cid);
      if (filterExcluded.has(cid)) filterExcluded.delete(cid);
      else filterExcluded.add(cid);
      renderFilterMatchList();
      renderFilterChart();
      openSignatureInspector(cid);
    });
  });
}

function renderFilterChart() {
  const activeSet = new Set(getEffectiveFilterMatches());
  const rawSet = new Set(state.step2.filterMatches);

  const onFilterClick = (params) => {
    const cid = parseClusterFromParams(params);
    if (cid === null) return;
    if (rawSet.has(cid)) {
      if (filterExcluded.has(cid)) filterExcluded.delete(cid);
      else filterExcluded.add(cid);
    } else {
      state.step2.filterMatches.push(cid);
      filterExcluded.delete(cid);
    }
    renderFilterMatchList();
    renderFilterChart();
    openSignatureInspector(cid);
  };

  const ndviSeries = state.step2.clusters.map((cid) => {
    const m = activeSet.has(cid);
    return {
      name: `Cluster ${cid}`,
      type: "line",
      silent: false,
      triggerLineEvent: true,
      data: formatNdviVals(state.step2.ndviProfiles[String(cid)]),
      showSymbol: true,
      symbolSize: m ? 5 : 7,
      emphasis: { focus: "series", lineStyle: { width: 3.5, opacity: 1, color: "#38bdf8" }, itemStyle: { opacity: 1, color: "#38bdf8" } },
      lineStyle: { width: m ? 2.3 : 1.0, color: m ? "#10b981" : "#64748b", opacity: m ? 0.92 : 0.16 },
      itemStyle: { color: m ? "#10b981" : "#64748b", opacity: m ? 0.9 : 0.08 },
      z: m ? 5 : 1,
    };
  });
  const chN = getChart("chartFilterNdvi");
  if (chN) {
    chN.off("click");
    chN.setOption(baseChartOpts(state.step2.ndviBands, ndviSeries), true);
    chN.on("click", onFilterClick);
  }

  const hasVh = state.step2.vhBands.length > 0;
  document.getElementById("filterVhWrap").style.display = hasVh ? "block" : "none";
  if (hasVh) {
    const vhSeries = state.step2.clusters.map((cid) => {
      const m = activeSet.has(cid);
      return {
        name: `Cluster ${cid}`,
        type: "line",
        silent: false,
        triggerLineEvent: true,
        data: state.step2.vhProfiles[String(cid)] || [],
        showSymbol: true,
        symbolSize: m ? 4 : 7,
        emphasis: { focus: "series", lineStyle: { width: 3.2, opacity: 1, color: "#38bdf8" }, itemStyle: { opacity: 1, color: "#38bdf8" } },
        lineStyle: { width: m ? 2 : 0.9, color: m ? "#10b981" : "#64748b", opacity: m ? 0.85 : 0.14 },
        itemStyle: { color: m ? "#10b981" : "#64748b", opacity: m ? 0.85 : 0.08 },
        z: m ? 5 : 1,
      };
    });
    const chV = getChart("chartFilterVh");
    if (chV) {
      chV.off("click");
      chV.setOption(baseChartOpts(state.step2.vhBands, vhSeries), true);
      chV.on("click", onFilterClick);
    }
  }
}

function renderRulesUI() {
  const list = document.getElementById("s2RulesList");
  const ndviOpts = state.step2.ndviBands.map((b) => `<option value="ndvi:${b}">${b}</option>`).join("");
  const vhOpts = state.step2.vhBands.map((b) => `<option value="vh:${b}">${b}</option>`).join("");
  const derOpts = ["Peak_NDVI", "Min_NDVI", "Amplitude", "Peak_Idx", "Early_Mean", "Late_Mean", "Slope_Last2"]
    .map((b) => `<option value="derived:${b}">${b}</option>`).join("");

  list.innerHTML = state.step2.rules.map((r, idx) => {
    const logicOpts = idx === 0
      ? `<option value="IF" selected>IF</option>`
      : ["AND", "OR", "AND NOT"].map((l) => `<option value="${l}" ${r.logic === l ? "selected" : ""}>${l}</option>`).join("");
    return `
      <div class="rule-row" data-idx="${idx}">
        <select class="r-logic">${logicOpts}</select>
        <select class="r-band">${ndviOpts}${vhOpts}${derOpts}</select>
        <select class="r-op">${["<", "<=", ">", ">=", "==", "!="].map((o) => `<option value="${o}" ${r.op === o ? "selected" : ""}>${o}</option>`).join("")}</select>
        <input type="number" step="0.01" class="r-val" value="${r.value}" />
        <button class="btn btn-xs btn-danger r-del">✕</button>
      </div>`;
  }).join("");

  list.querySelectorAll(".rule-row").forEach((row) => {
    const idx = Number(row.dataset.idx);
    const bandSel = row.querySelector(".r-band");
    const targetKey = `${state.step2.rules[idx].series || "ndvi"}:${state.step2.rules[idx].band}`;
    if ([...bandSel.options].some((o) => o.value === targetKey)) bandSel.value = targetKey;
    row.querySelector(".r-logic").addEventListener("change", (e) => { state.step2.rules[idx].logic = e.target.value; });
    bandSel.addEventListener("change", (e) => {
      const [series, ...rest] = e.target.value.split(":");
      state.step2.rules[idx].series = series;
      state.step2.rules[idx].band = rest.join(":");
    });
    row.querySelector(".r-op").addEventListener("change", (e) => { state.step2.rules[idx].op = e.target.value; });
    row.querySelector(".r-val").addEventListener("input", (e) => { state.step2.rules[idx].value = Number(e.target.value); });
    row.querySelector(".r-del").addEventListener("click", () => {
      state.step2.rules.splice(idx, 1);
      if (state.step2.rules.length) state.step2.rules[0].logic = "IF";
      renderRulesUI();
    });
  });
}

function renderRulePresets() {
  const wrap = document.getElementById("s2PresetBtns");
  wrap.innerHTML = state.rulePresets.map((p) =>
    `<button class="chip-btn" data-pid="${p.id}" title="${p.description}">${p.name}</button>`
  ).join("");
  wrap.querySelectorAll(".chip-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = state.rulePresets.find((x) => x.id === btn.dataset.pid);
      if (!p) return;
      const mapBand = (name) => {
        const hit = state.step2.ndviBands.find((b) => b.toLowerCase().startsWith(name.toLowerCase()));
        return hit || state.step2.ndviBands[0] || name;
      };
      state.step2.rules = p.rules.map((r) => ({ ...r, band: mapBand(r.band) }));
      if (p.target_code !== undefined) document.getElementById("s2FilterTarget").value = String(p.target_code);
      renderRulesUI();
      runFilter();
    });
  });
}

async function runFilter() {
  if (!state.step2.clusters.length || !state.step2.rules.length) return;
  try {
    const res = await apiJson("/api/step2/filter", {
      method: "POST",
      body: {
        clusters: state.step2.clusters,
        ndvi_bands: state.step2.ndviBands,
        ndvi_profiles: state.step2.ndviProfiles,
        vh_bands: state.step2.vhBands,
        vh_profiles: state.step2.vhProfiles,
        areas: state.step2.areas,
        rules: state.step2.rules,
        unscaled: state.step2.unscaled,
        is_scaled_data: !!(state.step2.schema && state.step2.schema.is_scaled_ndvi),
      },
    });
    filterExcluded.clear();
    state.step2.filterMatches = res.matches;
    renderFilterMatchList();
    renderFilterChart();
  } catch (err) {
    toast(err.message, "err");
  }
}

// ── TAB 3 & 4: SIMILARITY + TWDTW MATCHERS ────────────────────────────────────

function getEffectiveSimMatches() {
  const auto = new Set(state.step2.simMatches);
  simManualIncl.forEach((c) => auto.add(c));
  simExcluded.forEach((c) => auto.delete(c));
  return [...auto];
}

function renderSimRankedList() {
  const el = document.getElementById("s2SimRankedList");
  if (!simRanked.length) {
    el.innerHTML = `<div class="hint" style="padding:8px;">Select a reference cluster or Crop Mean Prototype to see closest matches.</div>`;
    return;
  }
  const eff = getEffectiveSimMatches();
  const effSet = new Set(eff);
  const ha = eff.reduce((acc, c) => acc + Number(state.step2.areas[String(c)] || 0), 0);
  document.getElementById("s2SimStatus").textContent = `Checked: ${eff.length} | Area: ${ha.toLocaleString(undefined, { maximumFractionDigits: 1 })} Ha`;

  el.innerHTML = simRanked.slice(0, 120).map((r) => {
    const cid = r.cluster_id;
    const checked = effSet.has(cid);
    const isExcl = r.matched && simExcluded.has(cid);
    const cls = r.is_ref ? "is-ref" : checked ? "is-match" : isExcl ? "is-excluded" : "";
    return `
      <div class="ranked-item ${cls}" data-cid="${cid}">
        <input type="checkbox" ${checked ? "checked" : ""} />
        <strong>C${cid}</strong>
        <span class="hint">${r.area_ha.toFixed(0)} ha</span>
        <span class="ranked-score">${r.distance.toFixed(4)}</span>
      </div>`;
  }).join("");

  el.querySelectorAll(".ranked-item").forEach((row) => {
    const cid = Number(row.dataset.cid);
    row.addEventListener("mouseenter", () => {
      simHoveredCid = cid;
      renderSimCharts();
    });
    row.addEventListener("mouseleave", () => {
      simHoveredCid = null;
      renderSimCharts();
    });
    row.addEventListener("click", (e) => {
      const autoMatch = state.step2.simMatches.includes(cid);
      if (autoMatch) {
        if (simExcluded.has(cid)) simExcluded.delete(cid);
        else simExcluded.add(cid);
      } else {
        if (simManualIncl.has(cid)) simManualIncl.delete(cid);
        else simManualIncl.add(cid);
      }
      renderSimRankedList();
      renderSimCharts();
      openSignatureInspector(cid);
    });
  });
}

function getSimRefPayload() {
  const raw = document.getElementById("s2SimRef")?.value || "";
  if (raw.startsWith("crop:")) {
    const code = Number(raw.split(":")[1]);
    return {
      isPrototype: true,
      cropCode: code,
      label: `Mean ${getCropByCode(code).name}`,
      ref_id: null,
      ref_ndvi_profile: computeCropMeanProfile(code, false),
      ref_vh_profile: computeCropMeanProfile(code, true),
    };
  }
  const cid = raw !== "" ? Number(raw) : state.step2.simRef;
  if (cid === null || cid === undefined || Number.isNaN(cid)) return null;
  return { isPrototype: false, ref_id: cid, label: `Cluster ${cid}`, ref_ndvi_profile: null, ref_vh_profile: null };
}

function renderSimCharts() {
  const refInfo = getSimRefPayload();
  const matchSet = new Set(getEffectiveSimMatches());
  const lock = document.getElementById("s2SimLock").checked;

  const visible = state.step2.clusters.filter((cid) => {
    if (!lock || (refInfo && !refInfo.isPrototype && cid === refInfo.ref_id)) return true;
    return Number(state.step2.assignments[String(cid)] || 0) === 0;
  });

  const makeSeries = (useVh) => {
    const series = visible.map((cid) => {
      const isRef = refInfo && !refInfo.isPrototype && cid === refInfo.ref_id;
      const isHover = simHoveredCid === cid;
      const isMatch = matchSet.has(cid) && !isRef;
      const color = isRef ? "#ef4444" : isHover ? "#38bdf8" : isMatch ? "#10b981" : "#64748b";
      const data = useVh ? (state.step2.vhProfiles[String(cid)] || []) : formatNdviVals(state.step2.ndviProfiles[String(cid)]);
      return {
        name: `Cluster ${cid}`,
        type: "line",
        silent: false,
        triggerLineEvent: true,
        data,
        showSymbol: true,
        symbolSize: isRef || isHover ? 7 : isMatch ? 4.5 : 7,
        emphasis: { focus: "series", lineStyle: { width: 3.6, opacity: 1, color: "#38bdf8" }, itemStyle: { opacity: 1, color: "#38bdf8" } },
        lineStyle: { width: isRef || isHover ? 3.5 : isMatch ? 2.1 : 1.0, color, opacity: isRef || isHover ? 1 : isMatch ? 0.88 : 0.15 },
        itemStyle: { color, opacity: isRef || isHover ? 1 : isMatch ? 0.85 : 0.08 },
        z: isRef ? 12 : isHover ? 11 : isMatch ? 5 : 1,
      };
    });
    if (refInfo && refInfo.isPrototype) {
      const pData = useVh ? refInfo.ref_vh_profile : formatNdviVals(refInfo.ref_ndvi_profile);
      if (pData) {
        series.push({
          name: `★ ${refInfo.label}`,
          type: "line",
          data: pData,
          symbol: "diamond",
          symbolSize: 8,
          lineStyle: { width: 4, color: "#ef4444", type: "dashed" },
          itemStyle: { color: "#ef4444" },
          z: 15,
        });
      }
    }
    return series;
  };

  const onPick = (params) => {
    const cid = parseClusterFromParams(params);
    if (cid === null) return;
    if (params.event?.event?.shiftKey) {
      const code = Number(document.getElementById("s2SimTarget").value);
      if (!state.step2.simQueue.some((q) => q.ref_id === cid)) {
        state.step2.simQueue.push({ ref_id: cid, target_code: code, label: `C${cid}` });
        renderQueue("s2SimQueue", state.step2.simQueue);
        toast(`Added C${cid} → ${getCropByCode(code).name} to queue`, "ok");
      }
      openSignatureInspector(cid);
      return;
    }
    setSimRef(cid);
    openSignatureInspector(cid);
  };

  const chN = getChart("chartSimNdvi");
  if (chN) {
    chN.off("click");
    chN.setOption(baseChartOpts(state.step2.ndviBands, makeSeries(false)), true);
    chN.on("click", onPick);
  }
  const hasVh = state.step2.vhBands.length > 0;
  document.getElementById("simVhWrap").style.display = hasVh ? "block" : "none";
  if (hasVh) {
    const chV = getChart("chartSimVh");
    if (chV) {
      chV.off("click");
      chV.setOption(baseChartOpts(state.step2.vhBands, makeSeries(true)), true);
      chV.on("click", onPick);
    }
  }
}

let simTimer = null;
function scheduleSimilarity() {
  clearTimeout(simTimer);
  simTimer = setTimeout(runSimilarity, 65);
}

async function runSimilarity() {
  if (!state.step2.clusters.length) return;
  const refInfo = getSimRefPayload();
  if (!refInfo) {
    state.step2.simMatches = [];
    simRanked = [];
    renderSimRankedList();
    renderSimCharts();
    return;
  }
  const thresh = Number(document.getElementById("s2SimThresh").value);
  const mode = document.getElementById("s2SimModeSel").value || "both";
  const metric = document.getElementById("s2SimMetric").value || "hybrid";
  const lock = document.getElementById("s2SimLock").checked;
  try {
    const res = await apiJson("/api/step2/similarity", {
      method: "POST",
      body: {
        clusters: state.step2.clusters,
        ndvi_profiles: state.step2.ndviProfiles,
        vh_profiles: state.step2.vhProfiles,
        ref_id: refInfo.ref_id,
        ref_ndvi_profile: refInfo.ref_ndvi_profile,
        ref_vh_profile: refInfo.ref_vh_profile,
        threshold: thresh,
        mode,
        metric,
        weights: state.step2.simWeights.length === state.step2.ndviBands.length ? state.step2.simWeights : null,
        assignments: state.step2.assignments,
        lock_assigned: lock,
        areas: state.step2.areas,
        unscaled: state.step2.unscaled,
        is_scaled_data: !!(state.step2.schema && state.step2.schema.is_scaled_ndvi),
      },
    });
    state.step2.simMatches = res.matches;
    simRanked = res.ranked || [];
    renderSimRankedList();
    renderSimCharts();
  } catch (err) {
    toast(err.message, "err");
  }
}

function setSimRef(cid) {
  simExcluded.clear();
  simManualIncl.clear();
  state.step2.simRef = cid;
  document.getElementById("s2SimRef").value = String(cid);
  runSimilarity();
}

function renderTwRankedList() {
  const el = document.getElementById("s2TwRankedList");
  if (!twRanked.length) {
    el.innerHTML = `<div class="hint" style="padding:8px;">Click any curve or select a reference to rank TWDTW matches.</div>`;
    return;
  }
  el.innerHTML = twRanked.slice(0, 80).map((r) => `
    <div class="ranked-item ${r.is_ref ? "is-ref" : r.matched ? "is-match" : ""}" data-cid="${r.cid}">
      <strong>C${r.cid}</strong>
      <span class="hint">${Number(state.step2.areas[String(r.cid)] || 0).toFixed(0)} ha</span>
      <span class="ranked-score">${r.dist.toFixed(4)}</span>
    </div>`).join("");
  el.querySelectorAll(".ranked-item").forEach((row) => {
    row.addEventListener("click", () => {
      const cid = Number(row.dataset.cid);
      setTwRef(cid);
      openSignatureInspector(cid);
    });
  });
}

function renderMatchChart(chartNdviId, chartVhId, vhWrapId, refId, matches, matchColor, onPickRef) {
  const matchSet = new Set(matches);
  const lock = document.getElementById("s2TwLock").checked;

  const visible = state.step2.clusters.filter((cid) => {
    if (!lock || cid === refId) return true;
    return Number(state.step2.assignments[String(cid)] || 0) === 0;
  });

  const bindPick = (ch) => {
    ch.off("click");
    ch.on("click", (params) => {
      const cid = parseClusterFromParams(params);
      if (cid === null) return;
      if (params.event?.event?.shiftKey) {
        const code = Number(document.getElementById("s2TwTarget").value);
        if (!state.step2.twQueue.some((q) => q.ref_id === cid)) {
          state.step2.twQueue.push({ ref_id: cid, target_code: code, label: `C${cid}` });
          renderQueue("s2TwQueue", state.step2.twQueue);
          toast(`Added C${cid} → ${getCropByCode(code).name} to TWDTW queue`, "ok");
        }
        openSignatureInspector(cid);
        return;
      }
      if (onPickRef) onPickRef(cid);
      openSignatureInspector(cid);
    });
  };

  const ndviSeries = visible.map((cid) => {
    const isRef = cid === refId;
    const isMatch = matchSet.has(cid) && !isRef;
    const color = isRef ? "#ef4444" : isMatch ? matchColor : "#64748b";
    return {
      name: `Cluster ${cid}`,
      type: "line",
      silent: false,
      triggerLineEvent: true,
      data: formatNdviVals(state.step2.ndviProfiles[String(cid)]),
      showSymbol: true,
      symbolSize: isRef ? 7 : isMatch ? 4.5 : 7,
      emphasis: { focus: "series", lineStyle: { width: 3.6, opacity: 1, color: "#38bdf8" }, itemStyle: { opacity: 1, color: "#38bdf8" } },
      lineStyle: { width: isRef ? 3.5 : isMatch ? 2.0 : 1.0, color, opacity: isRef ? 1 : isMatch ? 0.88 : 0.16 },
      itemStyle: { color, opacity: isRef ? 1 : isMatch ? 0.85 : 0.08 },
      z: isRef ? 10 : isMatch ? 5 : 1,
    };
  });

  const chN = getChart(chartNdviId);
  if (chN) {
    chN.setOption(baseChartOpts(state.step2.ndviBands, ndviSeries), true);
    bindPick(chN);
  }

  const hasVh = state.step2.vhBands.length > 0;
  document.getElementById(vhWrapId).style.display = hasVh ? "block" : "none";
  if (hasVh) {
    const vhSeries = visible.map((cid) => {
      const isRef = cid === refId;
      const isMatch = matchSet.has(cid) && !isRef;
      const color = isRef ? "#ef4444" : isMatch ? matchColor : "#64748b";
      return {
        name: `Cluster ${cid}`,
        type: "line",
        silent: false,
        triggerLineEvent: true,
        data: state.step2.vhProfiles[String(cid)] || [],
        showSymbol: true,
        symbolSize: isRef ? 6 : 7,
        emphasis: { focus: "series", lineStyle: { width: 3.4, opacity: 1, color: "#38bdf8" }, itemStyle: { opacity: 1, color: "#38bdf8" } },
        lineStyle: { width: isRef ? 3 : isMatch ? 1.8 : 0.9, color, opacity: isRef ? 1 : isMatch ? 0.8 : 0.14 },
        itemStyle: { color, opacity: isRef ? 1 : isMatch ? 0.8 : 0.08 },
        z: isRef ? 10 : isMatch ? 5 : 1,
      };
    });
    const chV = getChart(chartVhId);
    if (chV) {
      chV.setOption(baseChartOpts(state.step2.vhBands, vhSeries), true);
      bindPick(chV);
    }
  }
}

let twTimer = null;
function scheduleTwdtw() {
  clearTimeout(twTimer);
  twTimer = setTimeout(runTwdtw, 120);
}

async function runTwdtw() {
  if (!state.step2.clusters.length) return;
  const refId = state.step2.twRef;
  if (refId === null || refId === undefined) {
    state.step2.twMatches = [];
    twRanked = [];
    document.getElementById("s2TwStatus").textContent = "Matches: 0 | Area: 0.00 Ha";
    renderTwRankedList();
    renderMatchChart("chartTwNdvi", "chartTwVh", "twVhWrap", null, [], "#f59e0b", setTwRef);
    return;
  }
  const thresh = Number(document.getElementById("s2TwThresh").value);
  const alpha = Number(document.getElementById("s2TwAlpha").value);
  const beta = Number(document.getElementById("s2TwBeta").value);
  const mode = document.querySelector('input[name="twMode"]:checked')?.value || "ndvi";
  const lock = document.getElementById("s2TwLock").checked;
  try {
    const res = await apiJson("/api/step2/twdtw", {
      method: "POST",
      body: {
        clusters: state.step2.clusters,
        ndvi_profiles: state.step2.ndviProfiles,
        vh_profiles: state.step2.vhProfiles,
        ref_id: refId,
        threshold: thresh,
        alpha,
        beta,
        mode,
        assignments: state.step2.assignments,
        lock_assigned: lock,
        areas: state.step2.areas,
        unscaled: state.step2.unscaled,
        is_scaled_data: !!(state.step2.schema && state.step2.schema.is_scaled_ndvi),
      },
    });
    state.step2.twMatches = res.matches;
    const matchSet = new Set(res.matches);
    twRanked = Object.entries(res.distances || {}).map(([cid, dist]) => ({
      cid: Number(cid),
      dist: Number(dist),
      is_ref: Number(cid) === refId,
      matched: matchSet.has(Number(cid)),
    })).sort((a, b) => (a.is_ref ? -1 : b.is_ref ? 1 : a.dist - b.dist));
    document.getElementById("s2TwStatus").textContent = `Matches: ${res.count} | Area: ${res.area_ha.toLocaleString()} Ha`;
    renderTwRankedList();
    renderMatchChart("chartTwNdvi", "chartTwVh", "twVhWrap", refId, res.matches, "#f59e0b", setTwRef);
  } catch (err) {
    toast(err.message, "err");
  }
}

function setTwRef(cid) {
  state.step2.twRef = cid;
  document.getElementById("s2TwRef").value = String(cid);
  runTwdtw();
}

// ── TAB 5: LOGIC SYNTHESIZER SPECTRAL PREVIEW ────────────────────────────────

function renderSynthSpectralPreview() {
  if (!state.step2.clusters.length) return;
  const preds = state.step2.synthResult?.predictions || {};

  const infoEl = document.getElementById("synthSelInfo");
  const overSel = document.getElementById("s2SynthOverrideTarget");
  const overBtn = document.getElementById("btnSynthOverride");

  if (synthSelectedCid !== null) {
    const cur = Number(state.step2.assignments[String(synthSelectedCid)] || 0);
    const pred = preds[String(synthSelectedCid)];
    infoEl.textContent = `C${synthSelectedCid}: Current = ${getCropByCode(cur).name}${pred !== undefined ? ` → Predicted = ${getCropByCode(pred).name}` : ""}`;
    overSel.style.display = "inline-block";
    overBtn.style.display = "inline-block";
    overSel.value = String(pred !== undefined ? pred : cur);
  } else {
    infoEl.textContent = "Click any curve to highlight & inspect prediction";
    overSel.style.display = "none";
    overBtn.style.display = "none";
  }

  const bindSynthClick = (ch) => {
    ch.off("click");
    ch.on("click", (params) => {
      const cid = parseClusterFromParams(params);
      if (cid === null) return;
      synthSelectedCid = synthSelectedCid === cid ? null : cid;
      renderSynthSpectralPreview();
      openSignatureInspector(cid);
    });
  };

  const makeSeries = (useVh) => state.step2.clusters.map((cid) => {
    const key = String(cid);
    const assigned = Number(state.step2.assignments[key] || 0);
    const effective = assigned !== 0 ? assigned : (preds[key] !== undefined ? Number(preds[key]) : 0);
    const crop = getCropByCode(effective);
    const isSel = synthSelectedCid === cid;
    const anySel = synthSelectedCid !== null;
    const data = useVh ? (state.step2.vhProfiles[key] || []) : formatNdviVals(state.step2.ndviProfiles[key]);
    return {
      name: `Cluster ${cid}`,
      type: "line",
      silent: false,
      triggerLineEvent: true,
      data,
      showSymbol: true,
      symbolSize: isSel ? 8 : 7,
      emphasis: { focus: "series", lineStyle: { width: 3.5, opacity: 1 }, itemStyle: { opacity: 1 } },
      lineStyle: {
        width: isSel ? 4.0 : assigned === 0 && preds[key] !== undefined ? 1.8 : 1.1,
        type: assigned === 0 && preds[key] !== undefined ? "dashed" : "solid",
        color: crop.color,
        opacity: !anySel ? (effective === 0 ? 0.22 : 0.72) : isSel ? 1 : 0.12,
      },
      itemStyle: { color: crop.color, opacity: !anySel ? (effective === 0 ? 0.12 : 0.6) : isSel ? 1 : 0.08 },
      z: isSel ? 15 : assigned === 0 && preds[key] !== undefined ? 4 : 2,
    };
  });

  const chN = getChart("chartSynthNdvi");
  if (chN) {
    chN.setOption(baseChartOpts(state.step2.ndviBands, makeSeries(false)), true);
    bindSynthClick(chN);
  }
  const hasVh = state.step2.vhBands.length > 0;
  document.getElementById("synthVhWrap").style.display = hasVh ? "block" : "none";
  if (hasVh) {
    const chV = getChart("chartSynthVh");
    if (chV) {
      chV.setOption(baseChartOpts(state.step2.vhBands, makeSeries(true)), true);
      bindSynthClick(chV);
    }
  }
}

function renderQueue(containerId, queue) {
  const el = document.getElementById(containerId);
  if (!queue.length) {
    el.innerHTML = `<div class="hint" style="padding:5px;">Empty (Shift-click curves or click + Queue Ref)</div>`;
    return;
  }
  el.innerHTML = queue.map((q, i) => `
    <div class="queue-item">
      <span><strong>${q.label || "C" + q.ref_id}</strong> → ${getCropByCode(q.target_code).name}</span>
      <button class="btn btn-xs btn-danger" data-qidx="${i}">✕</button>
    </div>`).join("");
  el.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      queue.splice(Number(btn.dataset.qidx), 1);
      renderQueue(containerId, queue);
    });
  });
}

function refreshAllViews() {
  syncAllCropDropdowns();
  syncRefDropdowns();
  renderSummaryAndAreaChart();
  renderBatchSelector();
  renderManualTab();
  renderFilterMatchList();
  renderFilterChart();
  renderRulesUI();
  renderQueue("s2SimQueue", state.step2.simQueue);
  renderQueue("s2TwQueue", state.step2.twQueue);
  renderSynthSpectralPreview();
  runSimilarity();
  runTwdtw();
}

function applyLoadedDataset(data) {
  state.step2.filePath = data.file_path;
  state.step2.filename = data.filename;
  state.step2.schema = data.schema;
  state.step2.clusters = data.clusters;
  state.step2.ndviBands = data.ndvi_bands;
  state.step2.vhBands = data.vh_bands || [];
  state.step2.ndviProfiles = data.ndvi_profiles;
  state.step2.vhProfiles = data.vh_profiles || {};
  state.step2.areas = data.areas;
  state.step2.batchIdx = 0;
  state.step2.selectedIds = new Set();
  state.step2.filterMatches = [];
  filterExcluded.clear();
  simExcluded.clear();
  simManualIncl.clear();
  simHoveredCid = null;
  synthSelectedCid = null;
  state.step2.simRef = data.clusters[0] ?? null;
  state.step2.twRef = data.clusters[0] ?? null;
  state.step2.simWeights = data.ndvi_bands.map(() => 1.0);
  state.step2.simQueue = [];
  state.step2.twQueue = [];
  state.step2.synthResult = null;

  state.step2.assignments = {};
  state.step2.methods = {};
  for (const cid of data.clusters) {
    const key = String(cid);
    const existing = data.existing_assignments?.[key];
    if (existing && existing.code !== null && existing.code !== undefined) {
      state.step2.assignments[key] = Number(existing.code);
      state.step2.methods[key] = "imported";
    } else {
      state.step2.assignments[key] = 0;
    }
  }

  if (state.step2.ndviBands.length) {
    state.step2.rules = [{ logic: "IF", series: "ndvi", band: state.step2.ndviBands[state.step2.ndviBands.length - 1], op: ">=", value: 0.50 }];
  }

  ["btnSchemaModal", "btnSaveSession", "btnExportCSV", "btnExportXLSX", "btnSendToStep3"].forEach((id) => {
    document.getElementById(id).disabled = false;
  });
  document.getElementById("s2FileChip").textContent =
    `${data.filename} (${data.clusters.length}c · ${data.ndvi_bands.length} NDVI${state.step2.vhBands.length ? ` + ${state.step2.vhBands.length} VH` : ""})`;

  refreshAllViews();
  renderRulePresets();
  setTimeout(resizeStep2Charts, 60);
}

export async function loadStep2FromPath(filePath) {
  try {
    const data = await apiJson("/api/step2/load-path", { method: "POST", body: { file_path: filePath } });
    applyLoadedDataset(data);
    toast(`Loaded ${data.clusters.length} clusters (${data.total_area_ha.toLocaleString()} ha)`, "ok");
  } catch (err) {
    toast(`Failed to load: ${err.message}`, "err");
  }
}

export function initStep2({ onSendMappingToStep3 }) {
  syncAllCropDropdowns();
  initSignatureInspector();

  // Subtab switching
  document.querySelectorAll("#s2Subtabs .subtab").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeSubtab = btn.dataset.tab;
      document.querySelectorAll("#s2Subtabs .subtab").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".subpanel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(activeSubtab).classList.add("active");
      setTimeout(resizeStep2Charts, 30);
    });
  });

  // Keyboard shortcuts: Esc closes popups/modals; Arrows fine-tune Similarity & TWDTW thresholds
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const schemaModal = document.getElementById("schemaModal");
      const weightsModal = document.getElementById("weightsModal");
      const inspector = document.getElementById("sigInspector");
      if (schemaModal && schemaModal.style.display !== "none") {
        schemaModal.style.display = "none";
        return;
      }
      if (weightsModal && weightsModal.style.display !== "none") {
        weightsModal.style.display = "none";
        return;
      }
      if (inspector && inspector.style.display !== "none") {
        inspector.style.display = "none";
        inspectedCid = null;
        return;
      }
      return;
    }
    if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
    if (activeSubtab === "tabSim") {
      e.preventDefault();
      const s = document.getElementById("s2SimThresh");
      const delta = e.key === "ArrowUp" ? 0.02 : e.key === "ArrowDown" ? -0.02 : e.key === "ArrowRight" ? 0.005 : -0.005;
      const v = Math.max(Number(s.min), Math.min(Number(s.max), Number(s.value) + delta));
      s.value = String(v);
      document.getElementById("s2SimThreshLbl").textContent = v.toFixed(3);
      scheduleSimilarity();
    } else if (activeSubtab === "tabTwdtw") {
      e.preventDefault();
      const s = document.getElementById("s2TwThresh");
      const delta = e.key === "ArrowUp" ? 0.02 : e.key === "ArrowDown" ? -0.02 : e.key === "ArrowRight" ? 0.005 : -0.005;
      const v = Math.max(Number(s.min), Math.min(Number(s.max), Number(s.value) + delta));
      s.value = String(v);
      document.getElementById("s2TwThreshLbl").textContent = v.toFixed(3);
      scheduleTwdtw();
    }
  });

  // File upload
  document.getElementById("s2FileInput").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const data = await apiUpload("/api/step2/upload", file);
      applyLoadedDataset(data);
      toast(`Loaded ${data.filename}: ${data.clusters.length} clusters!`, "ok");
    } catch (err) {
      toast(err.message, "err");
    }
    e.target.value = "";
  });

  // Unscaled toggle
  document.getElementById("s2Unscaled").addEventListener("change", (e) => {
    state.step2.unscaled = e.target.checked;
    const isScaled = !!(state.step2.schema && state.step2.schema.is_scaled_ndvi);
    const simSlider = document.getElementById("s2SimThresh");
    const twSlider = document.getElementById("s2TwThresh");
    if (!e.target.checked && isScaled) {
      simSlider.max = "50"; simSlider.step = "0.5"; simSlider.value = "5";
      twSlider.max = "50"; twSlider.step = "0.5"; twSlider.value = "10";
    } else {
      simSlider.max = "1"; simSlider.step = "0.005"; simSlider.value = "0.10";
      twSlider.max = "1"; twSlider.step = "0.005"; twSlider.value = "0.12";
    }
    document.getElementById("s2SimThreshLbl").textContent = Number(simSlider.value).toFixed(3);
    document.getElementById("s2TwThreshLbl").textContent = Number(twSlider.value).toFixed(3);
    refreshAllViews();
  });

  // Batch navigation
  const jumpBatch = (idx) => {
    const maxIdx = Math.max(0, Math.ceil(state.step2.clusters.length / 10) - 1);
    state.step2.batchIdx = Math.max(0, Math.min(maxIdx, idx));
    state.step2.selectedIds.clear();
    document.getElementById("s2BatchSelect").value = String(state.step2.batchIdx);
    renderManualTab();
  };
  document.getElementById("btnBatchFirst").addEventListener("click", () => jumpBatch(0));
  document.getElementById("btnBatchPrev").addEventListener("click", () => jumpBatch(state.step2.batchIdx - 1));
  document.getElementById("btnBatchNext").addEventListener("click", () => jumpBatch(state.step2.batchIdx + 1));
  document.getElementById("btnBatchLast").addEventListener("click", () => jumpBatch(9999));
  document.getElementById("s2BatchSelect").addEventListener("change", (e) => jumpBatch(Number(e.target.value)));
  document.getElementById("btnSelectAllBatch").addEventListener("click", () => {
    getBatchClusters().forEach((cid) => state.step2.selectedIds.add(cid));
    renderManualTab();
  });
  document.getElementById("btnClearBatch").addEventListener("click", () => {
    state.step2.selectedIds.clear();
    renderManualTab();
  });

  // Custom crop creation (synced across ALL 5 tabs!)
  document.getElementById("btnAddCrop").addEventListener("click", () => {
    const name = document.getElementById("s2NewCropName").value.trim();
    const color = document.getElementById("s2NewCropColor").value;
    if (!name) return toast("Enter a crop name first.", "warn");
    const nextCode = Math.max(...state.cropClasses.map((c) => c.code), 0) + 1;
    state.cropClasses.push({ code: nextCode, name, color });
    document.getElementById("s2NewCropName").value = "";
    syncAllCropDropdowns();
    document.getElementById("s2ManualTarget").value = String(nextCode);
    renderSummaryAndAreaChart();
    toast(`Added class ${nextCode}: ${name}`, "ok");
  });

  // Manual assign & auto-advance
  document.getElementById("btnAssignBatch").addEventListener("click", () => {
    if (!state.step2.selectedIds.size) return toast("Select at least one cluster first.", "warn");
    const code = Number(document.getElementById("s2ManualTarget").value);
    state.step2.selectedIds.forEach((cid) => {
      state.step2.assignments[String(cid)] = code;
      state.step2.methods[String(cid)] = "manual";
    });
    const count = state.step2.selectedIds.size;
    state.step2.selectedIds.clear();
    toast(`Assigned ${count} cluster(s) → ${getCropByCode(code).name}`, "ok");
    const maxIdx = Math.max(0, Math.ceil(state.step2.clusters.length / 10) - 1);
    if (state.step2.batchIdx < maxIdx) state.step2.batchIdx += 1;
    refreshAllViews();
  });

  // Filter controls
  document.getElementById("btnAddRule").addEventListener("click", () => {
    if (!state.step2.ndviBands.length) return toast("Load a CSV/Excel file first.", "warn");
    state.step2.rules.push({ logic: state.step2.rules.length ? "AND" : "IF", series: "ndvi", band: state.step2.ndviBands[0], op: ">=", value: 0.40 });
    renderRulesUI();
  });
  document.getElementById("btnClearRules").addEventListener("click", () => {
    state.step2.rules = [];
    state.step2.filterMatches = [];
    filterExcluded.clear();
    document.getElementById("s2FilterStatus").textContent = "Matches: 0 | Area: 0.00 Ha";
    renderRulesUI();
    renderFilterMatchList();
    renderFilterChart();
  });
  document.getElementById("btnApplyFilter").addEventListener("click", runFilter);
  document.getElementById("btnAssignFilter").addEventListener("click", () => {
    const eff = getEffectiveFilterMatches();
    if (!eff.length) return toast("No filtered matches to assign.", "warn");
    const code = Number(document.getElementById("s2FilterTarget").value);
    eff.forEach((cid) => {
      state.step2.assignments[String(cid)] = code;
      state.step2.methods[String(cid)] = "filter";
    });
    toast(`Assigned ${eff.length} filtered cluster(s) → ${getCropByCode(code).name}`, "ok");
    refreshAllViews();
  });

  // Similarity controls
  document.getElementById("s2SimRef").addEventListener("change", (e) => {
    simExcluded.clear();
    simManualIncl.clear();
    const val = e.target.value;
    state.step2.simRef = val && !val.startsWith("crop:") ? Number(val) : null;
    runSimilarity();
  });
  document.getElementById("s2SimMetric").addEventListener("change", runSimilarity);
  document.getElementById("s2SimModeSel").addEventListener("change", runSimilarity);
  document.getElementById("s2SimThresh").addEventListener("input", (e) => {
    document.getElementById("s2SimThreshLbl").textContent = Number(e.target.value).toFixed(3);
    scheduleSimilarity();
  });
  document.getElementById("s2SimLock").addEventListener("change", runSimilarity);
  document.getElementById("btnSimClearExcl").addEventListener("click", () => {
    simExcluded.clear();
    simManualIncl.clear();
    renderSimRankedList();
    renderSimCharts();
  });
  document.getElementById("btnSimAddQueue").addEventListener("click", () => {
    const refInfo = getSimRefPayload();
    if (!refInfo) return toast("Select a reference cluster or Crop Mean first.", "warn");
    const code = Number(document.getElementById("s2SimTarget").value);
    if (state.step2.simQueue.some((q) => q.label === refInfo.label)) return toast("Reference already in queue.", "warn");
    state.step2.simQueue.push({
      ref_id: refInfo.ref_id,
      ref_ndvi_profile: refInfo.ref_ndvi_profile,
      ref_vh_profile: refInfo.ref_vh_profile,
      label: refInfo.label,
      target_code: code,
    });
    renderQueue("s2SimQueue", state.step2.simQueue);
  });
  document.getElementById("btnSimAssignSingle").addEventListener("click", () => {
    const eff = getEffectiveSimMatches();
    if (!eff.length) return toast("No checked matches to assign.", "warn");
    const code = Number(document.getElementById("s2SimTarget").value);
    eff.forEach((cid) => {
      state.step2.assignments[String(cid)] = code;
      state.step2.methods[String(cid)] = "similarity";
    });
    simExcluded.clear();
    simManualIncl.clear();
    toast(`Assigned ${eff.length} similar cluster(s) → ${getCropByCode(code).name}`, "ok");
    refreshAllViews();
  });
  document.getElementById("btnSimRunMulti").addEventListener("click", async () => {
    if (!state.step2.simQueue.length) return toast("Add at least one reference to queue.", "warn");
    try {
      const res = await apiJson("/api/step2/similarity-multi", {
        method: "POST",
        body: {
          clusters: state.step2.clusters,
          ndvi_profiles: state.step2.ndviProfiles,
          vh_profiles: state.step2.vhProfiles,
          refs: state.step2.simQueue,
          threshold: Number(document.getElementById("s2SimThresh").value),
          mode: document.getElementById("s2SimModeSel").value || "both",
          metric: document.getElementById("s2SimMetric").value || "hybrid",
          weights: state.step2.simWeights.length === state.step2.ndviBands.length ? state.step2.simWeights : null,
          assignments: state.step2.assignments,
          lock_assigned: document.getElementById("s2SimLock").checked,
          unscaled: state.step2.unscaled,
          is_scaled_data: !!(state.step2.schema && state.step2.schema.is_scaled_ndvi),
        },
      });
      for (const [k, v] of Object.entries(res.updates)) {
        state.step2.assignments[k] = Number(v);
        state.step2.methods[k] = "sim_multi";
      }
      toast(`Multi-Match assigned ${res.assigned_count} cluster(s)!`, "ok");
      refreshAllViews();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  // TWDTW controls
  document.getElementById("s2TwRef").addEventListener("change", (e) => {
    state.step2.twRef = e.target.value ? Number(e.target.value) : null;
    runTwdtw();
  });
  document.getElementById("s2TwThresh").addEventListener("input", (e) => {
    document.getElementById("s2TwThreshLbl").textContent = Number(e.target.value).toFixed(3);
    scheduleTwdtw();
  });
  document.getElementById("s2TwAlpha").addEventListener("input", (e) => {
    document.getElementById("s2TwAlphaLbl").textContent = Number(e.target.value).toFixed(1);
    scheduleTwdtw();
  });
  document.getElementById("s2TwBeta").addEventListener("input", (e) => {
    document.getElementById("s2TwBetaLbl").textContent = Number(e.target.value).toFixed(2);
    scheduleTwdtw();
  });
  document.querySelectorAll('input[name="twMode"]').forEach((r) => r.addEventListener("change", runTwdtw));
  document.getElementById("s2TwLock").addEventListener("change", runTwdtw);
  document.getElementById("btnTwAddQueue").addEventListener("click", () => {
    if (state.step2.twRef === null) return toast("Select a reference cluster first.", "warn");
    const code = Number(document.getElementById("s2TwTarget").value);
    if (state.step2.twQueue.some((q) => q.ref_id === state.step2.twRef)) return toast("Reference already in queue.", "warn");
    state.step2.twQueue.push({ ref_id: state.step2.twRef, target_code: code, label: `C${state.step2.twRef}` });
    renderQueue("s2TwQueue", state.step2.twQueue);
  });
  document.getElementById("btnTwAssignSingle").addEventListener("click", () => {
    if (!state.step2.twMatches.length) return toast("No TWDTW matches to assign.", "warn");
    const code = Number(document.getElementById("s2TwTarget").value);
    state.step2.twMatches.forEach((cid) => {
      state.step2.assignments[String(cid)] = code;
      state.step2.methods[String(cid)] = "twdtw";
    });
    toast(`Assigned ${state.step2.twMatches.length} TWDTW match(es) → ${getCropByCode(code).name}`, "ok");
    refreshAllViews();
  });
  document.getElementById("btnTwRunMulti").addEventListener("click", async () => {
    if (!state.step2.twQueue.length) return toast("Add at least one reference to TWDTW queue.", "warn");
    try {
      const res = await apiJson("/api/step2/twdtw-multi", {
        method: "POST",
        body: {
          clusters: state.step2.clusters,
          ndvi_profiles: state.step2.ndviProfiles,
          vh_profiles: state.step2.vhProfiles,
          refs: state.step2.twQueue,
          threshold: Number(document.getElementById("s2TwThresh").value),
          alpha: Number(document.getElementById("s2TwAlpha").value),
          beta: Number(document.getElementById("s2TwBeta").value),
          mode: document.querySelector('input[name="twMode"]:checked')?.value || "ndvi",
          assignments: state.step2.assignments,
          lock_assigned: document.getElementById("s2TwLock").checked,
          unscaled: state.step2.unscaled,
          is_scaled_data: !!(state.step2.schema && state.step2.schema.is_scaled_ndvi),
        },
      });
      for (const [k, v] of Object.entries(res.updates)) {
        state.step2.assignments[k] = Number(v);
        state.step2.methods[k] = "twdtw_multi";
      }
      toast(`TWDTW Multi-Match assigned ${res.assigned_count} cluster(s)!`, "ok");
      refreshAllViews();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  // Logic Synthesizer (DT)
  document.getElementById("btnSynthesize").addEventListener("click", async () => {
    try {
      const res = await apiJson("/api/step2/synthesize", {
        method: "POST",
        body: {
          clusters: state.step2.clusters,
          ndvi_bands: state.step2.ndviBands,
          ndvi_profiles: state.step2.ndviProfiles,
          vh_bands: state.step2.vhBands,
          vh_profiles: state.step2.vhProfiles,
          assignments: state.step2.assignments,
          crop_classes: state.cropClasses,
          max_depth: Number(document.getElementById("s2SynthDepth").value || 4),
          include_vh: document.getElementById("s2SynthIncludeVh").checked,
          unscaled: state.step2.unscaled,
          is_scaled_data: !!(state.step2.schema && state.step2.schema.is_scaled_ndvi),
        },
      });
      state.step2.synthResult = res;
      document.getElementById("s2SynthCode").textContent = res.python_code;
      document.getElementById("s2SynthMeta").textContent =
        `Trained on ${res.train_samples} clusters (${res.unique_classes} crops) · Train Acc: ${(res.train_accuracy * 100).toFixed(1)}% · ${res.unassigned_predicted_count} unassigned ready`;
      document.getElementById("btnDownloadPy").disabled = false;
      document.getElementById("btnSynthAutoAssign").disabled = res.unassigned_predicted_count === 0;

      const ch = getChart("chartSynthImp");
      if (ch) {
        const imps = res.feature_importances.slice(0, 12).reverse();
        ch.setOption({
          animation: false,
          grid: { left: 110, right: 20, top: 10, bottom: 25 },
          xAxis: { type: "value", axisLabel: { color: "#93a4c3", fontSize: 10 } },
          yAxis: { type: "category", data: imps.map((i) => i.feature), axisLabel: { color: "#e8eef7", fontSize: 11 } },
          series: [{ type: "bar", data: imps.map((i) => i.importance), itemStyle: { color: "#3b82f6", borderRadius: [0, 4, 4, 0] } }],
        }, true);
      }
      renderSynthSpectralPreview();
      toast("Decision tree rules synthesized!", "ok");
    } catch (err) {
      toast(err.message, "err");
    }
  });

  document.getElementById("btnSynthOverride").addEventListener("click", () => {
    if (synthSelectedCid === null) return;
    const code = Number(document.getElementById("s2SynthOverrideTarget").value);
    state.step2.assignments[String(synthSelectedCid)] = code;
    state.step2.methods[String(synthSelectedCid)] = "manual_override";
    toast(`Overrode C${synthSelectedCid} → ${getCropByCode(code).name}`, "ok");
    refreshAllViews();
  });

  document.getElementById("btnDownloadPy").addEventListener("click", () => {
    const code = state.step2.synthResult?.python_code;
    if (!code) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([code], { type: "text/x-python" }));
    a.download = "crop_identification_rules.py";
    a.click();
  });
  document.getElementById("btnSynthAutoAssign").addEventListener("click", () => {
    const preds = state.step2.synthResult?.predictions || {};
    let cnt = 0;
    for (const [k, v] of Object.entries(preds)) {
      state.step2.assignments[k] = Number(v);
      state.step2.methods[k] = "decision_tree";
      cnt++;
    }
    toast(`Auto-assigned ${cnt} unassigned cluster(s) via Decision Tree!`, "ok");
    refreshAllViews();
  });

  // Weights modal
  const wModal = document.getElementById("weightsModal");
  document.getElementById("btnSimWeights").addEventListener("click", () => {
    if (!state.step2.ndviBands.length) return toast("Load data first.", "warn");
    const list = document.getElementById("weightsList");
    list.innerHTML = state.step2.ndviBands.map((b, i) => {
      const w = state.step2.simWeights[i] ?? 1.0;
      return `<div class="weight-row"><span>${b}</span><input type="range" min="0" max="3" step="0.1" value="${w}" data-wi="${i}" /><strong id="wlbl_${i}">${w.toFixed(1)}x</strong></div>`;
    }).join("");
    list.querySelectorAll("input").forEach((inp) => {
      inp.addEventListener("input", () => {
        document.getElementById(`wlbl_${inp.dataset.wi}`).textContent = `${Number(inp.value).toFixed(1)}x`;
      });
    });
    wModal.style.display = "flex";
  });
  document.getElementById("closeWeightsModal").addEventListener("click", () => { wModal.style.display = "none"; });
  document.querySelectorAll("[data-wpreset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const preset = btn.dataset.wpreset;
      const inputs = document.querySelectorAll("#weightsList input");
      inputs.forEach((inp, i) => {
        const v = preset === "equal" ? 1.0 : preset === "early" ? (i < Math.ceil(inputs.length / 3) ? 2.5 : 0.6) : (i >= Math.floor(inputs.length * 2 / 3) ? 2.5 : 0.6);
        inp.value = String(v);
        document.getElementById(`wlbl_${i}`).textContent = `${v.toFixed(1)}x`;
      });
    });
  });
  document.getElementById("btnApplyWeights").addEventListener("click", () => {
    state.step2.simWeights = [...document.querySelectorAll("#weightsList input")].map((i) => Number(i.value));
    wModal.style.display = "none";
    runSimilarity();
    toast("Phenological weights updated.", "ok");
  });

  // Schema Mapper modal
  const sModal = document.getElementById("schemaModal");
  document.getElementById("btnSchemaModal").addEventListener("click", () => {
    const sc = state.step2.schema;
    if (!sc) return;
    document.getElementById("mapIdCol").innerHTML = sc.all_columns.map((c) => `<option value="${c}" ${c === sc.id_col ? "selected" : ""}>${c}</option>`).join("");
    document.getElementById("mapAreaCol").innerHTML = ['<option value="">(None)</option>']
      .concat(sc.all_columns.map((c) => `<option value="${c}" ${c === sc.area_col ? "selected" : ""}>${c}</option>`)).join("");
    const ndviSet = new Set(sc.ndvi_cols || []);
    const vhSet = new Set(sc.vh_cols || []);
    document.getElementById("mapNdviCols").innerHTML = sc.all_columns.map((c) =>
      `<label class="check-inline compact"><input type="checkbox" value="${c}" ${ndviSet.has(c) ? "checked" : ""}/> ${c}</label>`).join("");
    document.getElementById("mapVhCols").innerHTML = sc.all_columns.map((c) =>
      `<label class="check-inline compact"><input type="checkbox" value="${c}" ${vhSet.has(c) ? "checked" : ""}/> ${c}</label>`).join("");
    sModal.style.display = "flex";
  });
  document.getElementById("closeSchemaModal").addEventListener("click", () => { sModal.style.display = "none"; });
  document.getElementById("btnApplySchema").addEventListener("click", async () => {
    try {
      const data = await apiJson("/api/step2/load-path", {
        method: "POST",
        body: {
          file_path: state.step2.filePath,
          id_col: document.getElementById("mapIdCol").value,
          area_col: document.getElementById("mapAreaCol").value,
          ndvi_cols: [...document.querySelectorAll("#mapNdviCols input:checked")].map((i) => i.value),
          vh_cols: [...document.querySelectorAll("#mapVhCols input:checked")].map((i) => i.value),
        },
      });
      sModal.style.display = "none";
      applyLoadedDataset(data);
      toast("Column mapping updated!", "ok");
    } catch (err) {
      toast(err.message, "err");
    }
  });

  // Save / Load session JSON
  document.getElementById("btnSaveSession").addEventListener("click", () => {
    const sess = {
      cropClasses: state.cropClasses,
      filePath: state.step2.filePath,
      filename: state.step2.filename,
      assignments: state.step2.assignments,
      methods: state.step2.methods,
      rules: state.step2.rules,
      simQueue: state.step2.simQueue,
      twQueue: state.step2.twQueue,
    };
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(sess, null, 2)], { type: "application/json" }));
    a.download = "crop_analysis_session.json";
    a.click();
    toast("Session saved.", "ok");
  });
  document.getElementById("s2SessionInput").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const sess = JSON.parse(await file.text());
      if (sess.cropClasses) state.cropClasses = sess.cropClasses;
      if (sess.filePath && !state.step2.clusters.length) await loadStep2FromPath(sess.filePath);
      if (sess.assignments) state.step2.assignments = sess.assignments;
      if (sess.methods) state.step2.methods = sess.methods;
      if (sess.rules) state.step2.rules = sess.rules;
      if (sess.simQueue) state.step2.simQueue = sess.simQueue;
      if (sess.twQueue) state.step2.twQueue = sess.twQueue;
      refreshAllViews();
      toast("Session restored!", "ok");
    } catch (err) {
      toast(`Invalid session file: ${err.message}`, "err");
    }
    e.target.value = "";
  });

  // Exports + Handoff to Step 3
  const exportPayload = (format) => ({
    format,
    filename_prefix: (state.step2.filename || "crop_mapping").replace(/\.(csv|xlsx|xls)$/i, "") + "_labeled",
    clusters: state.step2.clusters,
    assignments: state.step2.assignments,
    crop_classes: state.cropClasses,
    ndvi_bands: state.step2.ndviBands,
    ndvi_profiles: state.step2.ndviProfiles,
    vh_bands: state.step2.vhBands,
    vh_profiles: state.step2.vhProfiles,
    areas: state.step2.areas,
    methods: state.step2.methods,
  });

  document.getElementById("btnExportCSV").addEventListener("click", async () => {
    try {
      const dl = await apiDownloadPost("/api/step2/export", exportPayload("csv"), "final_crop_mapping.csv");
      toast(`Exported ${dl.name}`, "ok");
    } catch (err) { toast(err.message, "err"); }
  });
  document.getElementById("btnExportXLSX").addEventListener("click", async () => {
    try {
      const dl = await apiDownloadPost("/api/step2/export", exportPayload("xlsx"), "final_crop_mapping.xlsx");
      toast(`Exported multi-sheet ${dl.name}`, "ok");
    } catch (err) { toast(err.message, "err"); }
  });
  document.getElementById("btnSendToStep3").addEventListener("click", async () => {
    try {
      const res = await apiJson("/api/step2/save-for-step3", { method: "POST", body: exportPayload("csv") });
      onSendMappingToStep3(res.csv_path);
      toast("Final mapping sent to Step 3!", "ok");
    } catch (err) { toast(err.message, "err"); }
  });

  // Expand / collapse chart button
  document.querySelectorAll("[data-popout]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = document.getElementById(btn.dataset.popout);
      if (!target) return;
      const expanded = target.classList.toggle("expanded");
      target.style.height = expanded ? "580px" : "355px";
      btn.textContent = expanded ? "🗗 Collapse" : "⛶ Expand";
      setTimeout(resizeStep2Charts, 40);
    });
  });

  window.addEventListener("resize", resizeStep2Charts);
}
