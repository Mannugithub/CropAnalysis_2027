export const state = {
  // Presets loaded from backend
  cropClasses: [
    { code: 0, name: "Unassigned Fallow", color: "#5f6c7b" },
    { code: 1, name: "Wheat (Late high peak)", color: "#2ecc71" },
    { code: 2, name: "Mustard (Early peak)", color: "#f1c40f" },
    { code: 3, name: "Gram / Chickpea", color: "#e67e22" },
    { code: 4, name: "Other Rabi Crop", color: "#3498db" },
    { code: 5, name: "Non-Agricultural / Waste", color: "#95a5a6" },
  ],
  batchPalette: [
    "#ff5c77", "#38d39f", "#ffd166", "#5c9dff", "#ff9f43",
    "#c084fc", "#22d3ee", "#f472b6", "#a3e635", "#fda4af",
  ],
  rulePresets: [],

  // Step 1
  step1: {
    aoiPath: null,
    maskPath: null,
    lastResult: null,
  },

  // Step 2 (completely standalone)
  step2: {
    filePath: null,
    filename: null,
    schema: null,
    clusters: [],
    ndviBands: [],
    vhBands: [],
    ndviProfiles: {},
    vhProfiles: {},
    areas: {},
    assignments: {}, // { "0": 1, "1": 0, ... }
    methods: {},     // { "0": "manual" | "filter" | "sim" | "twdtw" | "dt" }
    unscaled: true,
    batchIdx: 0,
    selectedIds: new Set(),
    filterMatches: [],
    rules: [],
    simRef: null,
    simMatches: [],
    simWeights: [],
    simQueue: [],
    twRef: null,
    twMatches: [],
    twQueue: [],
    synthResult: null,
  },

  // Step 3 (completely standalone)
  step3: {
    tifPath: null,
    mappingPath: null,
    lastResult: null,
  },
};

export function getCropByCode(code) {
  return state.cropClasses.find((c) => Number(c.code) === Number(code)) || {
    code: Number(code),
    name: `Class ${code}`,
    color: "#888888",
  };
}

export function formatNdviVals(rawVals) {
  const isScaled = !!(state.step2.schema && state.step2.schema.is_scaled_ndvi);
  return (rawVals || []).map((v) => {
    if (v === null || v === undefined || Number.isNaN(v)) return null;
    return state.step2.unscaled && isScaled ? Number(((v / 100) - 1).toFixed(4)) : Number(v);
  });
}

export function totalAssignedStats() {
  const clusters = state.step2.clusters;
  let assignedCount = 0;
  let totalArea = 0;
  const byCrop = {};
  for (const cid of clusters) {
    const code = Number(state.step2.assignments[String(cid)] || 0);
    const area = Number(state.step2.areas[String(cid)] || 0);
    totalArea += area;
    if (code !== 0) assignedCount++;
    if (!byCrop[code]) byCrop[code] = { count: 0, area: 0 };
    byCrop[code].count += 1;
    byCrop[code].area += area;
  }
  return {
    total: clusters.length,
    assigned: assignedCount,
    remaining: clusters.length - assignedCount,
    totalArea,
    byCrop,
  };
}
