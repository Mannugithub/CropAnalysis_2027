/**
 * Pure Client-Side DES District Crop Area Explorer & Live vs DES Comparator.
 * Ports des_dashboard.py cleanly to JavaScript + SheetJS so it runs 100%
 * identically on Local FastAPI, GitHub Pages, and Android PWA / APK!
 */

export const AGGREGATE_CROPS = new Set([
  "All Crops",
  "Total Food Grains",
  "Cereals",
  "Nutri/Coarse Cereals",
  "Shree Anna /Nutri Cereals",
  "Total Pulses",
  "Total Oil Seeds",
  "Jute & Mesta",
]);

export const DES_YEARS = ["2023-24", "2024-25", "2025-26"];

export function cleanDesRecords(rawRows, strictSeasonal = true) {
  let lastState = "", lastDist = "", lastCrop = "";
  const out = [];
  for (const r of rawRows) {
    const sRaw = r[0] !== null && r[0] !== undefined ? String(r[0]).trim() : "";
    const dRaw = r[1] !== null && r[1] !== undefined ? String(r[1]).trim() : "";
    const cRaw = r[2] !== null && r[2] !== undefined ? String(r[2]).trim() : "";
    const sea = r[3] !== null && r[3] !== undefined ? String(r[3]).trim() : "";
    if (sRaw === "State") continue;
    if (sRaw) lastState = sRaw;
    if (dRaw) lastDist = dRaw;
    if (cRaw) lastCrop = cRaw;
    if (!lastState && !lastDist && !lastCrop) continue;

    const toNum = (v) => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(String(v).replace(/,/g, ""));
      return Number.isFinite(n) ? n : null;
    };

    const rec = {
      State: lastState,
      District: lastDist,
      Crop: lastCrop,
      Season: sea,
      "2023-24": toNum(r[4]),
      "2024-25": toNum(r[5]),
      "2025-26": toNum(r[6]),
    };

    if (strictSeasonal) {
      if (rec.District === "State Total") continue;
      if (AGGREGATE_CROPS.has(rec.Crop)) continue;
      if (!["Kharif", "Rabi", "Summer"].includes(rec.Season)) continue;
    }
    out.push(rec);
  }
  return out;
}

export async function parseDesExcelFile(file, strictSeasonal = true) {
  const buf = await file.arrayBuffer();
  if (typeof XLSX === "undefined") {
    throw new Error("SheetJS library not loaded. Refresh or check internet connection.");
  }
  const wb = XLSX.read(buf, { type: "array" });
  const sheetName = wb.SheetNames.includes("Data Sheet") ? "Data Sheet" : wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });

  let headerIdx = -1;
  for (let i = 0; i < Math.min(aoa.length, 60); i++) {
    const vals = (aoa[i] || []).map((v) => String(v ?? "").trim());
    if (vals.includes("State") && vals.includes("District") && vals.includes("Crop")) {
      headerIdx = i;
      break;
    }
  }

  let rows;
  if (headerIdx >= 0) {
    rows = aoa.slice(headerIdx + 1).filter((r) => r && r.slice(0, 7).some((v) => v !== null && String(v).trim() !== ""));
  } else {
    // Fallback for already-cleaned CSV/Excel with headers on row 0
    rows = aoa.slice(1).filter((r) => r && r.some((v) => v !== null && String(v).trim() !== ""));
  }

  const records = cleanDesRecords(rows, strictSeasonal);
  return {
    filename: file.name,
    sheet_name: sheetName,
    row_count: records.length,
    raw_rows: rows, // cache for instant strict toggle
    records,
  };
}

export function generateDemoDesDataset() {
  // Realistic Haryana Rabi + Kharif DES District dataset for instant exploration
  const raw = [
    ["Haryana", "Bhiwani", "Wheat", "Rabi", 128400, 134200, 131800],
    ["Haryana", "Bhiwani", "Rapeseed & Mustard", "Rabi", 112500, 118900, 121400],
    ["Haryana", "Bhiwani", "Gram", "Rabi", 18200, 16900, 17500],
    ["Haryana", "Bhiwani", "Cotton", "Kharif", 98400, 91200, 88600],
    ["Haryana", "Bhiwani", "Bajra", "Kharif", 86500, 84100, 85900],
    ["Haryana", "Rohtak", "Wheat", "Rabi", 98600, 102400, 101200],
    ["Haryana", "Rohtak", "Rapeseed & Mustard", "Rabi", 26400, 29800, 31200],
    ["Haryana", "Rohtak", "Gram", "Rabi", 4200, 3900, 4100],
    ["Haryana", "Rohtak", "Rice", "Kharif", 52100, 56800, 58400],
    ["Haryana", "Rohtak", "Bajra", "Kharif", 14200, 13500, 13800],
    ["Haryana", "Charkhi Dadri", "Wheat", "Rabi", 54200, 57100, 56300],
    ["Haryana", "Charkhi Dadri", "Rapeseed & Mustard", "Rabi", 68400, 72600, 74800],
    ["Haryana", "Charkhi Dadri", "Gram", "Rabi", 6800, 6200, 6500],
    ["Haryana", "Charkhi Dadri", "Cotton", "Kharif", 24800, 22400, 21900],
    ["Haryana", "Charkhi Dadri", "Bajra", "Kharif", 38900, 37600, 39100],
    ["Haryana", "Hisar", "Wheat", "Rabi", 184200, 191600, 189400],
    ["Haryana", "Hisar", "Rapeseed & Mustard", "Rabi", 82300, 87500, 90200],
    ["Haryana", "Hisar", "Gram", "Rabi", 9400, 8700, 9100],
    ["Haryana", "Hisar", "Cotton", "Kharif", 136800, 128500, 125200],
    ["Haryana", "Hisar", "Rice", "Kharif", 74500, 79200, 81600],
    ["Haryana", "Karnal", "Wheat", "Rabi", 168500, 171200, 170100],
    ["Haryana", "Karnal", "Rapeseed & Mustard", "Rabi", 4800, 5200, 5400],
    ["Haryana", "Karnal", "Rice", "Kharif", 174200, 178600, 179800],
    ["Rajasthan", "Alwar", "Wheat", "Rabi", 186400, 194100, 192300],
    ["Rajasthan", "Alwar", "Rapeseed & Mustard", "Rabi", 248500, 261200, 268400],
    ["Rajasthan", "Alwar", "Gram", "Rabi", 19800, 21400, 22100],
    ["Rajasthan", "Alwar", "Bajra", "Kharif", 156000, 152400, 154800],
  ];
  return {
    filename: "Demo_DES_Haryana_Rajasthan_2023_26.xlsx",
    sheet_name: "Data Sheet",
    row_count: raw.length,
    raw_rows: raw,
    records: cleanDesRecords(raw, true),
  };
}

export function filterDesRecords(records, opts = {}) {
  const { state = "ALL", districts = new Set(), crop = "ALL", season = "ALL", search = "" } = opts;
  const q = String(search || "").trim().toLowerCase();
  return records.filter((r) => {
    if (state && state !== "ALL" && r.State !== state) return false;
    if (districts && districts.size > 0 && !districts.has(r.District)) return false;
    if (crop && crop !== "ALL" && r.Crop !== crop) return false;
    if (season && season !== "ALL" && r.Season !== season) return false;
    if (q) {
      const hay = `${r.State} ${r.District} ${r.Crop} ${r.Season}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function computeDesKpis(records) {
  let a23 = 0, a24 = 0, a25 = 0;
  const distSet = new Set();
  for (const r of records) {
    a23 += Number(r["2023-24"] || 0);
    a24 += Number(r["2024-25"] || 0);
    a25 += Number(r["2025-26"] || 0);
    distSet.add(`${r.State}|${r.District}`);
  }
  const yoy = a23 > 0 ? ((a24 - a23) / a23) * 100 : null;
  return { a23, a24, a25, yoy, rowCount: records.length, districtCount: distSet.size };
}

export function fmtHa(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return "N/A";
  if (Math.abs(val) >= 1e6) return `${(val / 1e6).toFixed(2)}M Ha`;
  return `${Number(val).toLocaleString(undefined, { maximumFractionDigits: 1 })} Ha`;
}

/**
 * Compare Live per-district raster areas vs Official DES district areas.
 * codeToDesCrop: { "1": "Wheat", "2": "Rapeseed & Mustard", ... }
 */
export function compareLiveVsDes({ liveResult, desRecords, year = "2024-25", season = "Rabi", codeToDesCrop = {} }) {
  if (!liveResult?.rows?.length || !desRecords?.length) return [];
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  // Aggregate DES area by (normalized District, normalized Crop)
  const desMap = {};
  const desDisplay = {};
  for (const r of desRecords) {
    if (season && season !== "ALL" && r.Season !== season) continue;
    const dk = norm(r.District), ck = norm(r.Crop);
    const val = Number(r[year] || 0);
    desMap[`${dk}|${ck}`] = (desMap[`${dk}|${ck}`] || 0) + val;
    desDisplay[ck] = r.Crop;
  }

  // Unit multiplier back to Hectares if live table is in another unit
  const u = String(liveResult.unit || "ha").toLowerCase();
  const toHa = u.includes("km") ? 100 : u.includes("ac") ? 0.404686 : u.includes("m²") || u === "m2" ? 0.0001 : 1.0;

  const out = [];
  for (const row of liveResult.rows) {
    const codeKey = String(row.code);
    const mappedCrop = codeToDesCrop[codeKey];
    if (!mappedCrop || mappedCrop === "__SKIP__") continue;
    const ck = norm(mappedCrop);

    for (const dname of liveResult.districts) {
      const liveHa = Number(row.districts[dname] || 0) * toHa;
      const dk = norm(dname);
      // Fuzzy fallback match for e.g. "Charki Dadri" vs "Charkhi Dadri"
      let desHa = desMap[`${dk}|${ck}`];
      if (desHa === undefined) {
        const hitKey = Object.keys(desMap).find((k) => {
          const [kd, kc] = k.split("|");
          return kc === ck && (kd.includes(dk.slice(0, 5)) || dk.includes(kd.slice(0, 5)));
        });
        desHa = hitKey ? desMap[hitKey] : 0;
      }
      const diffHa = liveHa - desHa;
      const ratioPct = desHa > 0 ? (liveHa / desHa) * 100 : null;
      const absErr = ratioPct !== null ? Math.abs(ratioPct - 100) : null;
      const status = absErr === null ? "No DES" : absErr <= 15 ? "Match" : absErr <= 30 ? "Watch" : "Gap";
      out.push({
        district: dname,
        code: row.code,
        crop: desDisplay[ck] || mappedCrop,
        live_ha: Number(liveHa.toFixed(1)),
        des_ha: Number(desHa.toFixed(1)),
        diff_ha: Number(diffHa.toFixed(1)),
        ratio_pct: ratioPct !== null ? Number(ratioPct.toFixed(1)) : null,
        status,
      });
    }
  }
  return out;
}

export function downloadRecordsAsCsv(records, filename) {
  if (!records.length) return;
  const cols = Object.keys(records[0]);
  const lines = [cols.join(",")];
  for (const r of records) {
    lines.push(cols.map((c) => {
      const s = r[c] === null || r[c] === undefined ? "" : String(r[c]);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }).join(","));
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" }));
  a.download = filename;
  a.click();
}
