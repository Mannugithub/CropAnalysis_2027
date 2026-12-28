/**
 * Pure Client-Side Analytics, Excel/CSV, CART Decision Tree,
 * 150-Cluster Demo Generator & Kaggle GPU Notebook Exporter.
 * Runs 100% in the browser on GitHub Pages (zero backend required!).
 */

export const DEFAULT_CROP_CLASSES = [
  { code: 0, name: "Unassigned Fallow", color: "#5f6c7b" },
  { code: 1, name: "Wheat (Late high peak)", color: "#2ecc71" },
  { code: 2, name: "Mustard (Early peak)", color: "#f1c40f" },
  { code: 3, name: "Gram / Chickpea", color: "#e67e22" },
  { code: 4, name: "Other Rabi Crop", color: "#3498db" },
  { code: 5, name: "Non-Agricultural / Waste", color: "#95a5a6" },
];

export const BATCH_PALETTE = [
  "#ff5c77", "#38d39f", "#ffd166", "#5c9dff", "#ff9f43",
  "#c084fc", "#22d3ee", "#f472b6", "#a3e635", "#fda4af",
];

export const RULE_PRESETS = [
  {
    id: "gee_early_mustard_dec2",
    name: "GEE Dec2: Early Mustard",
    description: "Nov1 >= 0.35 AND Dec1 >= 0.50",
    target_code: 2,
    rules: [
      { logic: "IF", series: "ndvi", band: "Nov1", op: ">=", value: 0.35 },
      { logic: "AND", series: "ndvi", band: "Dec1", op: ">=", value: 0.50 },
    ],
  },
  {
    id: "gee_late_mustard_dec2",
    name: "GEE Dec2: Late Mustard",
    description: "Nov1 < 0.35 AND Dec2 >= 0.55",
    target_code: 2,
    rules: [
      { logic: "IF", series: "ndvi", band: "Nov1", op: "<", value: 0.35 },
      { logic: "AND", series: "ndvi", band: "Dec2", op: ">=", value: 0.55 },
    ],
  },
  {
    id: "gee_wheat_climb_dec2",
    name: "GEE Dec2: Wheat Climb",
    description: "Dec2 >= 0.35 AND Dec1 < 0.50",
    target_code: 1,
    rules: [
      { logic: "IF", series: "ndvi", band: "Dec2", op: ">=", value: 0.35 },
      { logic: "AND", series: "ndvi", band: "Dec1", op: "<", value: 0.50 },
    ],
  },
  {
    id: "gee_low_or_late_dec2",
    name: "GEE Dec2: Low / Late / Fallow",
    description: "Dec1 < 0.30 AND Dec2 < 0.30",
    target_code: 0,
    rules: [
      { logic: "IF", series: "ndvi", band: "Dec1", op: "<", value: 0.30 },
      { logic: "AND", series: "ndvi", band: "Dec2", op: "<", value: 0.30 },
    ],
  },
  {
    id: "full_rabi_wheat_peak",
    name: "Full Rabi: Wheat High Feb Peak",
    description: "Feb1 >= 0.65 AND Feb2 >= 0.60 AND Dec1 < 0.45",
    target_code: 1,
    rules: [
      { logic: "IF", series: "ndvi", band: "Feb1", op: ">=", value: 0.65 },
      { logic: "AND", series: "ndvi", band: "Feb2", op: ">=", value: 0.60 },
      { logic: "AND", series: "ndvi", band: "Dec1", op: "<", value: 0.45 },
    ],
  },
];

// Cache uploaded raw table rows in memory so Schema Mapper can re-map without re-uploading!
let _lastRawTable = { rows: [], cols: [], filename: "dataset.csv" };

const ID_CANDS = ["cluster_id", "cluster", "class_id", "class", "cid", "id", "label_id"];
const AREA_CANDS = ["area_ha", "area", "hectares", "ha", "area_sqm", "pixel_count", "count", "pixels"];
const ASSIGN_CANDS = ["assigned_category", "crop_category", "crop_name", "category", "crop", "label"];
const CODE_CANDS = ["crop_code", "class_code", "code"];
const IGNORE_EXACT = new Set(["sr", "sr.no", "sr_no", "sno", "index", "unnamed: 0", "color_hex", "color", "source", "method", "notes"]);

function parseClusterId(val, fallback) {
  if (val === null || val === undefined || val === "") return fallback;
  if (typeof val === "number" && Number.isFinite(val)) return Math.round(val);
  const m = String(val).match(/-?\d+/g);
  return m ? parseInt(m[m.length - 1], 10) : fallback;
}

function isVhCol(col) {
  return /(^|[_\-\s])vh([_\-\s\d]|$)/i.test(String(col));
}

function isNumericCol(rows, col) {
  if (!rows.length) return false;
  let ok = 0;
  const lim = Math.min(rows.length, 200);
  for (let i = 0; i < lim; i++) {
    const v = rows[i][col];
    if (v !== null && v !== undefined && v !== "" && !Number.isNaN(Number(v))) ok++;
  }
  return ok >= Math.max(1, Math.floor(0.7 * lim));
}

function detectSchemaFromRows(rows, cols) {
  const lmap = {};
  cols.forEach((c) => { lmap[c.toLowerCase().trim()] = c; });

  let id_col = ID_CANDS.map((k) => lmap[k]).find(Boolean)
    || cols.find((c) => /cluster|class/i.test(c))
    || cols[0]
    || null;
  let area_col = AREA_CANDS.map((k) => lmap[k]).find(Boolean)
    || cols.find((c) => /area|hectare/i.test(c))
    || null;
  const assign_col = ASSIGN_CANDS.map((k) => lmap[k]).find(Boolean) || null;
  const code_col = CODE_CANDS.map((k) => lmap[k]).find(Boolean) || null;

  const reserved = new Set([id_col, area_col, assign_col, code_col].filter(Boolean));
  const sigCols = cols.filter((c) => !reserved.has(c) && !IGNORE_EXACT.has(c.toLowerCase().trim()) && isNumericCol(rows, c));
  const vh_cols = sigCols.filter(isVhCol);
  const ndvi_cols = sigCols.filter((c) => !vh_cols.includes(c));

  const vals = [];
  for (const r of rows) {
    for (const c of ndvi_cols) {
      const n = Number(r[c]);
      if (Number.isFinite(n)) vals.push(n);
    }
  }
  vals.sort((a, b) => a - b);
  const p95 = vals.length ? vals[Math.floor(vals.length * 0.95)] : 0;
  return {
    all_columns: cols,
    row_count: rows.length,
    id_col,
    area_col,
    assign_col,
    code_col,
    ndvi_cols,
    vh_cols,
    is_scaled_ndvi: p95 > 1.5,
  };
}

export function buildDatasetFromRows(rows, cols, filename, overrides = {}) {
  _lastRawTable = { rows, cols, filename };
  const auto = detectSchemaFromRows(rows, cols);
  const id_col = overrides.id_col || auto.id_col;
  const area_col = overrides.area_col !== undefined ? (overrides.area_col || null) : auto.area_col;
  const ndvi_cols = overrides.ndvi_cols || auto.ndvi_cols;
  const vh_cols = overrides.vh_cols || auto.vh_cols;
  const assign_col = auto.assign_col;
  const code_col = auto.code_col;
  const isSqm = !!(area_col && /sqm/i.test(area_col));

  const vals = [];
  rows.forEach((r) => ndvi_cols.forEach((c) => { const n = Number(r[c]); if (Number.isFinite(n)) vals.push(n); }));
  vals.sort((a, b) => a - b);
  const is_scaled_ndvi = vals.length ? vals[Math.floor(vals.length * 0.95)] > 1.5 : false;

  const seen = new Set();
  const clusters = [];
  const ndvi_profiles = {};
  const vh_profiles = {};
  const areas = {};
  const existing_assignments = {};

  rows.forEach((r, i) => {
    const cid = parseClusterId(r[id_col], i);
    if (seen.has(cid)) return;
    seen.add(cid);
    const key = String(cid);
    clusters.push(cid);

    ndvi_profiles[key] = ndvi_cols.map((c) => {
      const n = Number(r[c]);
      return r[c] === "" || r[c] === null || r[c] === undefined || Number.isNaN(n) ? null : Number(n.toFixed(5));
    });
    if (vh_cols.length) {
      vh_profiles[key] = vh_cols.map((c) => {
        const n = Number(r[c]);
        return r[c] === "" || r[c] === null || r[c] === undefined || Number.isNaN(n) ? null : Number(n.toFixed(4));
      });
    }
    if (area_col) {
      const av = Number(r[area_col]);
      const ha = Number.isFinite(av) ? (isSqm ? av / 10000 : av) : 0;
      areas[key] = Number(ha.toFixed(3));
    } else {
      areas[key] = 0;
    }
    if (assign_col && r[assign_col] !== undefined && r[assign_col] !== null && String(r[assign_col]).trim()) {
      const cv = code_col ? Number(r[code_col]) : NaN;
      existing_assignments[key] = {
        label: String(r[assign_col]).trim(),
        code: Number.isFinite(cv) ? Math.round(cv) : null,
      };
    }
  });

  clusters.sort((a, b) => a - b);
  const total_area_ha = Number(Object.values(areas).reduce((a, b) => a + b, 0).toFixed(2));
  return {
    file_path: filename,
    filename,
    schema: { ...auto, id_col, area_col, ndvi_cols, vh_cols, is_scaled_ndvi },
    clusters,
    ndvi_bands: ndvi_cols,
    vh_bands: vh_cols,
    ndvi_profiles,
    vh_profiles,
    areas,
    total_area_ha,
    existing_assignments,
  };
}

export function reloadLastTable(overrides = {}) {
  return buildDatasetFromRows(_lastRawTable.rows, _lastRawTable.cols, _lastRawTable.filename, overrides);
}

export async function parseUploadedFile(file) {
  const buf = await file.arrayBuffer();
  if (typeof XLSX === "undefined") {
    throw new Error("SheetJS library failed to load. Check internet connection and refresh.");
  }
  const wb = XLSX.read(buf, { type: "array" });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { defval: null });
  if (!rows.length) throw new Error("Uploaded file contains no data rows.");
  const cols = Object.keys(rows[0]);
  return buildDatasetFromRows(rows, cols, file.name);
}

export function generateDemoDataset(nClusters = 150) {
  // Deterministic seeded PRNG (mulberry32) so demo looks consistent every time
  let seed = 42;
  const rand = () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const randn = () => {
    const u = Math.max(1e-7, rand()), v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };

  const labels = ["Oct1", "Oct2", "Nov1", "Nov2", "Dec1", "Dec2", "Jan1", "Jan2", "Feb1", "Feb2", "Mar1", "Mar2", "Apr1", "Apr2"];
  const protoN = {
    wheat:    [0.18, 0.20, 0.26, 0.36, 0.48, 0.62, 0.72, 0.78, 0.80, 0.76, 0.64, 0.45, 0.28, 0.20],
    mustard:  [0.20, 0.28, 0.44, 0.58, 0.68, 0.66, 0.58, 0.46, 0.34, 0.25, 0.20, 0.18, 0.17, 0.16],
    chickpea: [0.19, 0.22, 0.30, 0.40, 0.49, 0.54, 0.56, 0.52, 0.44, 0.34, 0.24, 0.19, 0.17, 0.16],
    other:    [0.28, 0.30, 0.34, 0.38, 0.42, 0.46, 0.48, 0.50, 0.52, 0.48, 0.44, 0.40, 0.36, 0.34],
    fallow:   [0.16, 0.16, 0.17, 0.17, 0.18, 0.18, 0.17, 0.17, 0.16, 0.16, 0.15, 0.15, 0.15, 0.15],
  };
  const protoV = {
    wheat:    [-18.5, -18.0, -17.0, -15.5, -14.2, -13.1, -12.4, -12.0, -12.2, -12.8, -14.0, -15.8, -17.6, -18.4],
    mustard:  [-18.2, -16.8, -14.8, -13.2, -12.2, -12.0, -12.6, -13.8, -15.2, -16.8, -17.9, -18.5, -18.8, -18.9],
    chickpea: [-18.4, -17.8, -16.6, -15.2, -14.4, -14.0, -13.8, -14.2, -15.0, -16.2, -17.5, -18.2, -18.6, -18.8],
    other:    [-16.2, -16.0, -15.6, -15.2, -14.8, -14.4, -14.2, -14.0, -13.9, -14.2, -14.6, -15.0, -15.4, -15.8],
    fallow:   [-19.2, -19.1, -19.3, -19.0, -19.2, -19.1, -19.3, -19.2, -19.1, -19.0, -19.3, -19.2, -19.1, -19.2],
  };
  const groups = [
    ...Array(55).fill("wheat"),
    ...Array(35).fill("mustard"),
    ...Array(25).fill("chickpea"),
    ...Array(15).fill("other"),
    ...Array(20).fill("fallow"),
  ];

  const rows = [];
  for (let cid = 0; cid < nClusters; cid++) {
    const grp = groups[cid % groups.length];
    const shift = [-1, 0, 0, 1][Math.floor(rand() * 4)];
    const rec = { Cluster: cid };
    labels.forEach((lbl, i) => {
      const si = (i - shift + labels.length) % labels.length;
      rec[`${lbl}_mean`] = Number(Math.min(0.92, Math.max(0.08, protoN[grp][si] + randn() * 0.025)).toFixed(4));
    });
    labels.forEach((lbl, i) => {
      const si = (i - shift + labels.length) % labels.length;
      rec[`VH_${lbl}_mean`] = Number(Math.min(-8, Math.max(-23, protoV[grp][si] + randn() * 0.35)).toFixed(3));
    });
    rec.Area_ha = Number((180 + rand() * 2400).toFixed(2));
    rows.push(rec);
  }
  return buildDatasetFromRows(rows, Object.keys(rows[0]), "demo_150_rabi_clusters.xlsx");
}

// ── Numeric helpers ───────────────────────────────────────────────────────────

function scaleVal(v, unscaled, isScaledData) {
  if (v === null || v === undefined || Number.isNaN(v)) return NaN;
  const n = Number(v);
  return unscaled && isScaledData ? (n / 100) - 1 : n;
}

function buildMatrix(clusters, profiles, unscaled, isScaledData, isNdvi = true) {
  if (!profiles) return [];
  const mat = clusters.map((cid) => (profiles[String(cid)] || []).map((v) => isNdvi ? scaleVal(v, unscaled, isScaledData) : (v === null || v === undefined ? NaN : Number(v))));
  const m = mat[0]?.length || 0;
  if (!m) return mat;
  for (let j = 0; j < m; j++) {
    const col = mat.map((r) => r[j]).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    const med = col.length ? col[Math.floor(col.length / 2)] : 0;
    for (let i = 0; i < mat.length; i++) if (!Number.isFinite(mat[i][j])) mat[i][j] = med;
  }
  return mat;
}

function derivedMetrics(arr) {
  if (!arr.length) return { Peak_NDVI: 0, Min_NDVI: 0, Amplitude: 0, Peak_Idx: 0, Early_Mean: 0, Late_Mean: 0, Slope_Last2: 0 };
  let mx = -Infinity, mn = Infinity, mxIdx = 0;
  arr.forEach((v, i) => { if (v > mx) { mx = v; mxIdx = i; } if (v < mn) mn = v; });
  const third = Math.max(1, Math.floor(arr.length / 3));
  const avg = (s) => s.reduce((a, b) => a + b, 0) / Math.max(1, s.length);
  return {
    Peak_NDVI: mx,
    Min_NDVI: mn,
    Amplitude: mx - mn,
    Peak_Idx: mxIdx,
    Early_Mean: avg(arr.slice(0, third)),
    Late_Mean: avg(arr.slice(-third)),
    Slope_Last2: arr.length >= 2 ? arr[arr.length - 1] - arr[arr.length - 2] : 0,
  };
}

function minMaxBounds(mat) {
  let mn = Infinity, mx = -Infinity;
  for (const r of mat) for (const v of r) { if (v < mn) mn = v; if (v > mx) mx = v; }
  const span = mx - mn > 1e-8 ? mx - mn : 1;
  return { mn: Number.isFinite(mn) ? mn : 0, span };
}

function vecDist(a, b, metric = "hybrid", weights = null, span = 1) {
  const n = a.length;
  if (!n) return 0;
  const wSum = weights && weights.length === n ? weights.reduce((s, x) => s + Math.max(0, x), 0) : 0;
  const w = wSum > 0 ? weights.map((x) => Math.max(0, x) / wSum) : null;

  if (metric === "rmse") {
    let s = 0;
    for (let i = 0; i < n; i++) s += (a[i] - b[i]) ** 2 * (w ? w[i] : 1 / n);
    return Math.sqrt(Math.max(0, s));
  }
  if (metric === "cosine" || metric === "shape" || metric === "pearson") {
    let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { const wi = w ? w[i] : 1 / n; ma += a[i] * wi; mb += b[i] * wi; }
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < n; i++) {
      const wi = w ? w[i] : 1 / n;
      const xa = a[i] - ma, xb = b[i] - mb;
      num += xa * xb * wi; da += xa * xa * wi; db += xb * xb * wi;
    }
    const den = Math.sqrt(da * db);
    const r = den > 1e-10 ? num / den : 0;
    return Math.max(0, Math.min(1, (1 - r) * 0.5));
  }
  let mae = 0;
  for (let i = 0; i < n; i++) mae += Math.abs(a[i] - b[i]) * (w ? w[i] : 1 / n);
  if (metric === "hybrid") {
    const maeN = span > 1 ? mae / span : mae;
    const sd = vecDist(a, b, "cosine", weights, span);
    return 0.55 * maeN + 0.45 * sd;
  }
  return mae;
}

// ── 1) Rule Filter ────────────────────────────────────────────────────────────

const OPS = {
  "<": (a, b) => a < b, "<=": (a, b) => a <= b,
  ">": (a, b) => a > b, ">=": (a, b) => a >= b,
  "==": (a, b) => a === b, "!=": (a, b) => a !== b,
};

export function applyRuleFilter(req) {
  const { clusters, ndvi_bands, ndvi_profiles, vh_bands = [], vh_profiles, areas = {}, rules = [], unscaled = true, is_scaled_data = false } = req;
  if (!rules.length) return { matches: [], count: 0, area_ha: 0 };
  const nMat = buildMatrix(clusters, ndvi_profiles, unscaled, is_scaled_data, true);
  const vMat = vh_bands.length ? buildMatrix(clusters, vh_profiles, unscaled, is_scaled_data, false) : [];
  const nIdx = Object.fromEntries(ndvi_bands.map((b, i) => [b.toLowerCase(), i]));
  const vIdx = Object.fromEntries(vh_bands.map((b, i) => [b.toLowerCase(), i]));

  const matches = [];
  clusters.forEach((cid, i) => {
    const der = derivedMetrics(nMat[i]);
    let res = false, valid = true;
    rules.forEach((r, ri) => {
      const logic = String(r.logic || (ri === 0 ? "IF" : "AND")).toUpperCase();
      const opFn = OPS[r.op];
      const thr = Number(r.value);
      if (!opFn || Number.isNaN(thr)) { valid = false; return; }
      const bl = String(r.band || "").toLowerCase();
      let actual = null;
      if (r.series === "derived" || r.band in der) actual = der[r.band];
      else if (r.series === "vh" && bl in vIdx) actual = vMat[i]?.[vIdx[bl]];
      else if (bl in nIdx) actual = nMat[i]?.[nIdx[bl]];
      else if (bl in vIdx) actual = vMat[i]?.[vIdx[bl]];
      if (actual === null || actual === undefined || !Number.isFinite(actual)) { valid = false; return; }
      const cond = opFn(actual, thr);
      res = ri === 0 || logic === "IF" ? cond : logic === "AND" ? (res && cond) : logic === "OR" ? (res || cond) : (res && !cond);
    });
    if (valid && res) matches.push(Number(cid));
  });
  const area_ha = Number(matches.reduce((s, c) => s + Number(areas[String(c)] || 0), 0).toFixed(2));
  return { matches, count: matches.length, area_ha };
}

// ── 2) Unified Similarity Matcher ─────────────────────────────────────────────

function computeSimDistances(req, nMat, vMat, refId, refNVec, refVVec) {
  const mode = (req.mode || "both").toLowerCase();
  const metric = (req.metric || "hybrid").toLowerCase();
  const hasN = (nMat[0]?.length || 0) > 0;
  const hasV = (vMat[0]?.length || 0) > 0;
  const idxMap = new Map(req.clusters.map((c, i) => [Number(c), i]));
  const rIdx = refId !== null && refId !== undefined ? idxMap.get(Number(refId)) : undefined;

  const rN = refNVec || (rIdx !== undefined && hasN ? nMat[rIdx] : null);
  const rV = refVVec || (rIdx !== undefined && hasV ? vMat[rIdx] : null);

  if (mode === "both" && hasN && hasV && rN && rV) {
    const nb = minMaxBounds(nMat), vb = minMaxBounds(vMat);
    const nNorm = nMat.map((r) => r.map((x) => (x - nb.mn) / nb.span));
    const vNorm = vMat.map((r) => r.map((x) => (x - vb.mn) / vb.span));
    const nrN = rN.map((x) => (x - nb.mn) / nb.span);
    const vrN = rV.map((x) => (x - vb.mn) / vb.span);
    const dists = req.clusters.map((_, i) => 0.5 * (vecDist(nNorm[i], nrN, metric, req.weights, 1) + vecDist(vNorm[i], vrN, metric, null, 1)));
    const eff = req.unscaled || req.threshold <= 1 ? req.threshold : req.threshold / 100;
    return { dists, eff };
  }
  if (mode === "vh" && hasV && rV) {
    const vb = minMaxBounds(vMat);
    return { dists: vMat.map((r) => vecDist(r, rV, metric, null, vb.span)), eff: req.threshold };
  }
  const nb = minMaxBounds(nMat);
  return { dists: nMat.map((r) => vecDist(r, rN, metric, req.weights, nb.span)), eff: req.threshold };
}

export function computeSimilarityMatch(req) {
  const { clusters, ndvi_profiles, vh_profiles, ref_id, assignments = {}, lock_assigned = true, areas = {}, unscaled = true, is_scaled_data = false } = req;
  const nMat = buildMatrix(clusters, ndvi_profiles, unscaled, is_scaled_data, true);
  const vMat = buildMatrix(clusters, vh_profiles, unscaled, is_scaled_data, false);
  const refN = req.ref_ndvi_profile ? req.ref_ndvi_profile.map((v) => scaleVal(v, unscaled, is_scaled_data)) : null;
  const refV = req.ref_vh_profile ? req.ref_vh_profile.map((v) => Number(v)) : null;

  const { dists, eff } = computeSimDistances(req, nMat, vMat, ref_id, refN, refV);
  const matches = [], ranked = [], distances = {};

  clusters.forEach((cid, i) => {
    const isRef = ref_id !== null && ref_id !== undefined && !refN && Number(cid) === Number(ref_id);
    const locked = lock_assigned && !isRef && Number(assignments[String(cid)] || 0) !== 0;
    if (locked) return;
    const d = dists[i];
    distances[String(cid)] = Number(d.toFixed(5));
    const matched = isRef || d <= eff;
    ranked.push({ cluster_id: Number(cid), distance: Number(d.toFixed(5)), area_ha: Number(Number(areas[String(cid)] || 0).toFixed(2)), matched, is_ref: isRef, current_code: Number(assignments[String(cid)] || 0) });
    if (matched) matches.push(Number(cid));
  });
  ranked.sort((a, b) => (a.is_ref ? -1 : b.is_ref ? 1 : a.distance - b.distance));
  const area_ha = Number(matches.reduce((s, c) => s + Number(areas[String(c)] || 0), 0).toFixed(2));
  return { reference_id: ref_id, effective_threshold: eff, matches, count: matches.length, area_ha, distances, ranked };
}

export function computeSimilarityMultiMatch(req) {
  const { clusters, ndvi_profiles, vh_profiles, refs = [], assignments = {}, lock_assigned = true, unscaled = true, is_scaled_data = false } = req;
  if (!refs.length) return { updates: {}, assigned_count: 0 };
  const nMat = buildMatrix(clusters, ndvi_profiles, unscaled, is_scaled_data, true);
  const vMat = buildMatrix(clusters, vh_profiles, unscaled, is_scaled_data, false);
  const refRuns = refs.map((ref) => {
    const refN = ref.ref_ndvi_profile ? ref.ref_ndvi_profile.map((v) => scaleVal(v, unscaled, is_scaled_data)) : null;
    const refV = ref.ref_vh_profile ? ref.ref_vh_profile.map((v) => Number(v)) : null;
    return { tcode: Number(ref.target_code), ...computeSimDistances(req, nMat, vMat, ref.ref_id, refN, refV) };
  });
  const updates = {};
  clusters.forEach((cid, i) => {
    const key = String(cid);
    if (lock_assigned && Number(assignments[key] || 0) !== 0) return;
    let bestD = Infinity, bestCode = null;
    for (const rr of refRuns) {
      if (rr.dists[i] <= rr.eff && rr.dists[i] < bestD) { bestD = rr.dists[i]; bestCode = rr.tcode; }
    }
    if (bestCode !== null) updates[key] = bestCode;
  });
  return { updates, assigned_count: Object.keys(updates).length };
}

// ── 3) Fast TWDTW Matcher ─────────────────────────────────────────────────────

function twdtwDist(a, b, alpha, beta) {
  const n = a.length, m = b.length;
  const D = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(Infinity));
  D[0][0] = 0;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const td = Math.abs((i - 1) - (j - 1));
      const w = 1 + 1 / (1 + Math.exp(-alpha * (td - beta)));
      const cost = Math.abs(a[i - 1] - b[j - 1]) * w;
      D[i][j] = cost + Math.min(D[i - 1][j], D[i][j - 1], D[i - 1][j - 1]);
    }
  }
  return D[n][m] / Math.max(1, (n + m) / 2);
}

export function computeTwdtwMatch(req) {
  const { clusters, ndvi_profiles, vh_profiles, ref_id, threshold = 0.12, alpha = 1.5, beta = 1.0, mode = "ndvi", assignments = {}, lock_assigned = true, areas = {}, unscaled = true, is_scaled_data = false } = req;
  const nMat = buildMatrix(clusters, ndvi_profiles, unscaled, is_scaled_data, true);
  const vMat = buildMatrix(clusters, vh_profiles, unscaled, is_scaled_data, false);
  const idxMap = new Map(clusters.map((c, i) => [Number(c), i]));
  const rIdx = idxMap.get(Number(ref_id));
  if (rIdx === undefined) throw new Error(`Reference cluster ${ref_id} not found.`);
  const hasN = (nMat[0]?.length || 0) > 0, hasV = (vMat[0]?.length || 0) > 0;
  const nb = mode === "both" && hasN && hasV ? minMaxBounds(nMat) : null;
  const vb = mode === "both" && hasN && hasV ? minMaxBounds(vMat) : null;
  const nNorm = nb ? nMat.map((r) => r.map((x) => (x - nb.mn) / nb.span)) : nMat;
  const vNorm = vb ? vMat.map((r) => r.map((x) => (x - vb.mn) / vb.span)) : vMat;
  const eff = mode === "both" && !unscaled && threshold > 1 ? threshold / 100 : threshold;

  const matches = [], distances = {};
  clusters.forEach((cid, i) => {
    const isRef = Number(cid) === Number(ref_id);
    if (lock_assigned && !isRef && Number(assignments[String(cid)] || 0) !== 0) return;
    let d;
    if (mode === "both" && hasN && hasV) d = 0.5 * (twdtwDist(nNorm[rIdx], nNorm[i], alpha, beta) + twdtwDist(vNorm[rIdx], vNorm[i], alpha, beta));
    else if (mode === "vh" && hasV) d = twdtwDist(vMat[rIdx], vMat[i], alpha, beta);
    else d = twdtwDist(nMat[rIdx], nMat[i], alpha, beta);
    distances[String(cid)] = Number(d.toFixed(5));
    if (isRef || d <= eff) matches.push(Number(cid));
  });
  const area_ha = Number(matches.reduce((s, c) => s + Number(areas[String(c)] || 0), 0).toFixed(2));
  return { reference_id: ref_id, effective_threshold: eff, matches, count: matches.length, area_ha, distances, warping_paths: {} };
}

export function computeTwdtwMultiMatch(req) {
  const { refs = [], assignments = {}, lock_assigned = true } = req;
  if (!refs.length) return { updates: {}, assigned_count: 0 };
  const best = {};
  for (const ref of refs) {
    const res = computeTwdtwMatch({ ...req, ref_id: ref.ref_id });
    for (const cid of res.matches) {
      const key = String(cid);
      if (lock_assigned && Number(assignments[key] || 0) !== 0) continue;
      const d = res.distances[key] ?? Infinity;
      if (!best[key] || d < best[key].d) best[key] = { d, code: Number(ref.target_code) };
    }
  }
  const updates = {};
  for (const [k, v] of Object.entries(best)) updates[k] = v.code;
  return { updates, assigned_count: Object.keys(updates).length };
}

// ── 4) Pure JS CART Decision Tree Synthesizer ─────────────────────────────────

function gini(ys) {
  if (!ys.length) return 0;
  const cnt = {};
  for (const y of ys) cnt[y] = (cnt[y] || 0) + 1;
  let g = 1;
  for (const c of Object.values(cnt)) { const p = c / ys.length; g -= p * p; }
  return g;
}

function majority(ys) {
  const cnt = {};
  let best = ys[0], bestC = -1;
  for (const y of ys) { cnt[y] = (cnt[y] || 0) + 1; if (cnt[y] > bestC) { bestC = cnt[y]; best = y; } }
  return Number(best);
}

export function synthesizeDecisionTree(req) {
  const { clusters, ndvi_bands, ndvi_profiles, vh_bands = [], vh_profiles, assignments = {}, crop_classes = [], max_depth = 4, include_vh = true, unscaled = true, is_scaled_data = false } = req;
  const nMat = buildMatrix(clusters, ndvi_profiles, unscaled, is_scaled_data, true);
  const useVh = include_vh && vh_bands.length > 0 && vh_profiles && Object.keys(vh_profiles).length > 0;
  const vMat = useVh ? buildMatrix(clusters, vh_profiles, unscaled, is_scaled_data, false) : [];
  const featNames = [...ndvi_bands, ...(useVh ? vh_bands : []), "Peak_NDVI", "Min_NDVI", "Amplitude", "Peak_Idx", "Early_Mean", "Late_Mean", "Slope_Last2"];

  const featurize = (i) => {
    const der = derivedMetrics(nMat[i]);
    return [...nMat[i], ...(useVh ? vMat[i] : []), der.Peak_NDVI, der.Min_NDVI, der.Amplitude, der.Peak_Idx, der.Early_Mean, der.Late_Mean, der.Slope_Last2];
  };

  const X = [], y = [];
  clusters.forEach((cid, i) => {
    const code = Number(assignments[String(cid)] || 0);
    if (code !== 0) { X.push(featurize(i)); y.push(code); }
  });
  if (X.length < 2) throw new Error("Assign at least 2 clusters (across 2+ crops) before synthesizing rules.");

  const imps = new Float64Array(featNames.length);
  const nTotal = X.length;
  const classNames = Object.fromEntries(crop_classes.map((c) => [Number(c.code), c.name]));

  function fit(idxs, depth) {
    const ys = idxs.map((i) => y[i]);
    const gParent = gini(ys);
    if (depth >= max_depth || gParent === 0 || idxs.length < 4) {
      return { leaf: true, cls: majority(ys) };
    }
    let bestGain = 1e-6, bestF = -1, bestThr = 0, bestL = null, bestR = null;
    for (let f = 0; f < featNames.length; f++) {
      const vals = [...new Set(idxs.map((i) => X[i][f]))].sort((a, b) => a - b);
      for (let t = 0; t < vals.length - 1; t++) {
        const thr = 0.5 * (vals[t] + vals[t + 1]);
        const L = [], R = [];
        for (const i of idxs) (X[i][f] <= thr ? L : R).push(i);
        if (!L.length || !R.length) continue;
        const gain = gParent - (L.length / idxs.length) * gini(L.map((i) => y[i])) - (R.length / idxs.length) * gini(R.map((i) => y[i]));
        if (gain > bestGain) { bestGain = gain; bestF = f; bestThr = thr; bestL = L; bestR = R; }
      }
    }
    if (bestF === -1) return { leaf: true, cls: majority(ys) };
    imps[bestF] += (idxs.length / nTotal) * bestGain;
    return { leaf: false, f: bestF, thr: bestThr, left: fit(bestL, depth + 1), right: fit(bestR, depth + 1) };
  }

  const root = fit(X.map((_, i) => i), 0);
  const predictOne = (node, row) => node.leaf ? node.cls : (row[node.f] <= node.thr ? predictOne(node.left, row) : predictOne(node.right, row));

  let correct = 0;
  X.forEach((row, i) => { if (predictOne(root, row) === y[i]) correct++; });

  const lines = ["def identify_crop(features):", '    """Auto-synthesized decision tree rule function."""'];
  const emit = (node, d) => {
    const pad = "    ".repeat(d);
    if (node.leaf) { lines.push(`${pad}return ${node.cls}, ${JSON.stringify(classNames[node.cls] || "Class " + node.cls)}`); return; }
    lines.push(`${pad}if features['${featNames[node.f]}'] <= ${node.thr.toFixed(4)}:`);
    emit(node.left, d + 1);
    lines.push(`${pad}else:  # ${featNames[node.f]} > ${node.thr.toFixed(4)}`);
    emit(node.right, d + 1);
  };
  emit(root, 1);

  const predictions = {};
  clusters.forEach((cid, i) => {
    const key = String(cid);
    if (Number(assignments[key] || 0) === 0) predictions[key] = predictOne(root, featurize(i));
  });

  const impSum = Array.from(imps).reduce((a, b) => a + b, 0) || 1;
  const feature_importances = featNames.map((feature, i) => ({ feature, importance: Number((imps[i] / impSum).toFixed(4)) }))
    .filter((x) => x.importance > 0.001)
    .sort((a, b) => b.importance - a.importance);

  return {
    train_samples: X.length,
    unique_classes: new Set(y).size,
    train_accuracy: Number((correct / X.length).toFixed(4)),
    python_code: lines.join("\n"),
    predictions,
    unassigned_predicted_count: Object.keys(predictions).length,
    feature_importances,
  };
}

// ── 5) CSV / Multi-Sheet Excel Export via SheetJS ─────────────────────────────

export function exportMappingFile(req) {
  const { format = "csv", filename_prefix = "final_crop_mapping", clusters, assignments, crop_classes, ndvi_bands, ndvi_profiles, vh_bands = [], vh_profiles = {}, areas = {}, methods = {} } = req;
  const cMap = Object.fromEntries(crop_classes.map((c) => [Number(c.code), c]));
  const fullRows = [], mapRows = [], agg = {};
  let totalHa = 0;

  clusters.slice().sort((a, b) => a - b).forEach((cid) => {
    const key = String(cid);
    const code = Number(assignments[key] || 0);
    const c = cMap[code] || { code, name: `Class ${code}`, color: "#888888" };
    const area = Number(areas[key] || 0);
    totalHa += area;
    if (!agg[code]) agg[code] = { Crop_Code: code, Crop_Category: c.name, Color_Hex: c.color, Cluster_Count: 0, Area_ha: 0 };
    agg[code].Cluster_Count += 1;
    agg[code].Area_ha += area;

    const base = { Cluster_ID: cid, Crop_Code: code, Crop_Category: c.name, Assigned_Category: `${code}: ${c.name}`, Color_Hex: c.color, Area_ha: Number(area.toFixed(3)), Method: methods[key] || "manual" };
    mapRows.push(base);
    const full = { ...base };
    ndvi_bands.forEach((b, i) => { full[b] = ndvi_profiles[key]?.[i] ?? null; });
    vh_bands.forEach((b, i) => { full[b] = vh_profiles[key]?.[i] ?? null; });
    fullRows.push(full);
  });

  const summaryRows = Object.values(agg).sort((a, b) => a.Crop_Code - b.Crop_Code).map((r) => ({
    ...r,
    Area_ha: Number(r.Area_ha.toFixed(2)),
    Percent: totalHa > 0 ? Number(((r.Area_ha / totalHa) * 100).toFixed(2)) : 0,
  }));

  const safe = String(filename_prefix).replace(/[^A-Za-z0-9_-]+/g, "_");
  if (format === "xlsx") {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows), "Crop_Area_Summary");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(mapRows), "Cluster_Mapping");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(fullRows), "Signatures_Labeled");
    XLSX.writeFile(wb, `${safe}.xlsx`);
    return { name: `${safe}.xlsx` };
  }
  const ws = XLSX.utils.json_to_sheet(fullRows);
  const csv = XLSX.utils.sheet_to_csv(ws);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = `${safe}.csv`;
  a.click();
  return { name: `${safe}.csv` };
}

export function generateKaggleNotebookDownload(req) {
  const { state = "HARYANA", districts = "Bhiwani, Rohtak, Charki Dadri", year = 2026, season = "rabi_dec", n_clusters = 150, cloud_cover = 35, resolution_m = 10 } = req;
  const nb = {
    nbformat: 4, nbformat_minor: 5,
    metadata: {
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
      kaggle: { accelerator: "nvidiaTeslaT4", isGpuEnabled: true, isInternetEnabled: true },
    },
    cells: [
      { cell_type: "markdown", metadata: {}, source: [`# Unsupervised Crop Clustering (${n_clusters} Clusters) — Kaggle T4 GPU\n`, "Run on Kaggle GPU, then load the output CSV/Excel directly into **Crop Spectral Studio** (GitHub Pages)."] },
      { cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: ["!pip install -q rasterio geopandas boto3 pystac-client planetary-computer xgboost scikit-learn openpyxl\n", "!nvidia-smi --query-gpu=name,memory.total --format=csv\n"] },
      { cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: [`STATE = ${JSON.stringify(state)}\n`, `DISTRICT = ${JSON.stringify(districts)}\n`, `YEAR = ${year}\n`, `SEASON = ${JSON.stringify(season)}\n`, `N_CLUSTERS = ${n_clusters}\n`, `CLOUD_COVER = ${cloud_cover}\n`, `RES_M = ${resolution_m}\n`, "print(f'Configured: {STATE} | {DISTRICT} | {N_CLUSTERS} clusters @ {RES_M}m')\n"] },
    ],
  };
  const fname = `kaggle_unsup_${n_clusters}c_${season}_${year}.ipynb`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(nb, null, 2)], { type: "application/x-ipynb+json" }));
  a.download = fname;
  a.click();
  return { name: fname };
}
