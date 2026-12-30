/**
 * Client-Side Step 3 GeoTIFF Reader, Coverage Validator, LUT Remapper,
 * Georeferenced Paletted GeoTIFF Writer, QGIS .qml Generator & PNG Previewer.
 *
 * Runs 100% inside the browser on GitHub Pages & Android (zero backend required!).
 * Preserves exact CRS GeoKeys, ModelPixelScale, ModelTiepoint, GDAL_NODATA, and
 * embeds a standard TIFF ColorMap palette so QGIS/ERDAS auto-colors every crop class.
 */

const DEFAULT_PALETTE = [
  "#5f6c7b", "#2ecc71", "#f1c40f", "#e67e22", "#3498db",
  "#95a5a6", "#9b59b6", "#1abc9c", "#e74c3c", "#f39c12",
];

let _cachedRaster = null; // { filename, width, height, data, nodata, pxHa, crsLabel, counts, fd, totalPx }
let _cachedMapping = null; // { filename, columns, detected, mapping, legend, duplicateIds, rowCount }

function hexToRgb(hex) {
  let h = String(hex || "#888888").trim().replace(/^#/, "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return [136, 136, 136];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function parseClusterId(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number" && Number.isFinite(val)) return Math.round(val);
  const m = String(val).match(/-?\d+/g);
  return m ? parseInt(m[m.length - 1], 10) : null;
}

function detectEpsgFromGeoKeys(geoKeys) {
  if (!geoKeys) return { epsg: "Unknown CRS", isGeo: false };
  if (geoKeys.ProjectedCSTypeGeoKey && geoKeys.ProjectedCSTypeGeoKey !== 32767) {
    return { epsg: `EPSG:${geoKeys.ProjectedCSTypeGeoKey}`, isGeo: false };
  }
  if (geoKeys.GeographicTypeGeoKey && geoKeys.GeographicTypeGeoKey !== 32767) {
    return { epsg: `EPSG:${geoKeys.GeographicTypeGeoKey}`, isGeo: true };
  }
  return { epsg: "Custom CRS", isGeo: false };
}

function computePixelAreaHa(fd, isGeo) {
  const scale = fd.ModelPixelScale;
  const tie = fd.ModelTiepoint;
  let dx = 10, dy = 10, lat = 28.5;
  if (scale && scale.length >= 2) {
    dx = Math.abs(Number(scale[0])) || 10;
    dy = Math.abs(Number(scale[1])) || 10;
  } else if (fd.ModelTransformation && fd.ModelTransformation.length >= 6) {
    dx = Math.abs(Number(fd.ModelTransformation[0])) || 10;
    dy = Math.abs(Number(fd.ModelTransformation[5])) || 10;
  }
  if (tie && tie.length >= 5) lat = Number(tie[4]) || 28.5;
  if (isGeo || (dx < 0.05 && dy < 0.05)) {
    const mLat = 111132.0;
    const mLon = 111320.0 * Math.max(0.1, Math.cos((lat * Math.PI) / 180));
    return (dx * mLon * dy * mLat) / 10000.0;
  }
  return (dx * dy) / 10000.0;
}

export async function inspectRasterBrowser(file, onStatus) {
  if (typeof GeoTIFF === "undefined") {
    throw new Error("GeoTIFF library failed to load. Check internet connection and refresh.");
  }
  if (file.size > 250 * 1024 * 1024) {
    throw new Error(`File is ${(file.size / 1048576).toFixed(0)} MB (>250 MB browser limit). Run local Python backend (start_app.bat) for very large district rasters.`);
  }
  if (onStatus) onStatus(`Reading TIFF header (${(file.size / 1048576).toFixed(1)} MB)…`);
  await new Promise((r) => setTimeout(r, 0));

  // fromBlob avoids copying the entire file upfront when reading headers
  const tiff = GeoTIFF.fromBlob ? await GeoTIFF.fromBlob(file) : await GeoTIFF.fromArrayBuffer(await file.arrayBuffer());
  const image = await tiff.getImage();
  const width = image.getWidth();
  const height = image.getHeight();
  const fd = image.fileDirectory || {};
  const geoKeys = image.getGeoKeys ? image.getGeoKeys() : null;
  const { epsg, isGeo } = detectEpsgFromGeoKeys(geoKeys);
  const pxHa = computePixelAreaHa(fd, isGeo);

  let nodata = null;
  if (fd.GDAL_NODATA !== undefined && fd.GDAL_NODATA !== null) {
    const nd = Number(String(fd.GDAL_NODATA).replace(/\0/g, "").trim());
    if (Number.isFinite(nd)) nodata = nd;
  }

  if (onStatus) onStatus(`Decoding ${width}×${height} pixels…`);
  await new Promise((r) => setTimeout(r, 0));
  const rasters = await image.readRasters({ interleave: false });
  const data = rasters[0];

  if (onStatus) onStatus(`Counting clusters across ${(data.length / 1e6).toFixed(1)}M pixels…`);
  await new Promise((r) => setTimeout(r, 0));

  const counts = new Map();
  let totalPx = 0;

  // Fast typed-array histogram (1000x faster than Map.get/set for uint8/uint16!)
  if (data instanceof Uint8Array || data instanceof Uint16Array) {
    const hist = new Uint32Array(data instanceof Uint8Array ? 256 : 65536);
    const hasNd = nodata !== null && nodata >= 0 && nodata < hist.length;
    const ndInt = hasNd ? (nodata | 0) : -1;
    const len = data.length;
    for (let i = 0; i < len; i++) {
      const v = data[i];
      if (v === ndInt) continue;
      hist[v]++;
      totalPx++;
    }
    for (let v = 0; v < hist.length; v++) {
      if (hist[v] > 0) counts.set(v, hist[v]);
    }
  } else {
    const len = data.length;
    for (let i = 0; i < len; i++) {
      const v = data[i];
      if (!Number.isFinite(v)) continue;
      if (nodata !== null && v === nodata) continue;
      const iv = Math.round(v);
      counts.set(iv, (counts.get(iv) || 0) + 1);
      totalPx++;
    }
  }

  const ids = [...counts.keys()].sort((a, b) => a - b);
  _cachedRaster = {
    filename: file.name,
    width,
    height,
    data,
    nodata,
    pxHa,
    crsLabel: epsg,
    counts,
    totalPx,
    fd,
  };

  return {
    path: file.name,
    filename: file.name,
    width,
    height,
    crs: epsg,
    dtype: data.constructor.name,
    nodata,
    pixel_area_ha: Number(pxHa.toFixed(6)),
    total_valid_pixels: totalPx,
    total_valid_area_ha: Number((totalPx * pxHa).toFixed(2)),
    unique_cluster_count: ids.length,
    min_cluster_id: ids[0] ?? null,
    max_cluster_id: ids[ids.length - 1] ?? null,
    cluster_ids: ids.slice(0, 500),
  };
}

function parseMappingRows(rows, cols, filename) {
  const lmap = {};
  cols.forEach((c) => { lmap[c.toLowerCase().trim()] = c; });
  const clusterCol = ["cluster_id", "cluster", "class_id", "class", "cid", "id"].map((k) => lmap[k]).find(Boolean) || cols[0];
  const codeCol = ["crop_code", "class_code", "code"].map((k) => lmap[k]).find(Boolean) || null;
  const labelCol = ["crop_category", "assigned_category", "crop_name", "category", "crop", "label"].map((k) => lmap[k]).find(Boolean) || null;
  const colorCol = ["color_hex", "color", "hex"].map((k) => lmap[k]).find(Boolean) || null;

  if (!codeCol && !labelCol) {
    throw new Error("Mapping file needs a Crop_Code or Crop_Category / Assigned_Category column.");
  }

  const mapping = new Map();
  const legend = new Map();
  const duplicates = new Set();
  const labelToCode = new Map();

  for (const r of rows) {
    const cid = parseClusterId(r[clusterCol]);
    if (cid === null) continue;
    const rawLbl = labelCol && r[labelCol] !== null && r[labelCol] !== undefined ? String(r[labelCol]).trim() : "";
    const leadMatch = rawLbl.match(/^(\d+)\s*:\s*(.*)$/);
    const cleanLbl = leadMatch ? leadMatch[2].trim() : rawLbl;

    let code;
    if (codeCol && r[codeCol] !== null && r[codeCol] !== undefined && r[codeCol] !== "" && Number.isFinite(Number(r[codeCol]))) {
      code = Math.round(Number(r[codeCol]));
    } else if (leadMatch) {
      code = parseInt(leadMatch[1], 10);
    } else {
      const lk = cleanLbl || "Unassigned";
      if (!labelToCode.has(lk)) labelToCode.set(lk, labelToCode.size + 1);
      code = labelToCode.get(lk);
    }
    const name = cleanLbl || `Crop ${code}`;
    let color = colorCol && r[colorCol] ? String(r[colorCol]).trim() : DEFAULT_PALETTE[Math.abs(code) % DEFAULT_PALETTE.length];
    if (!color.startsWith("#")) color = DEFAULT_PALETTE[Math.abs(code) % DEFAULT_PALETTE.length];

    if (mapping.has(cid)) duplicates.add(cid);
    mapping.set(cid, code);
    legend.set(code, { name, color });
  }

  _cachedMapping = {
    filename,
    columns: cols,
    detected: { cluster_col: clusterCol, code_col: codeCol, label_col: labelCol, color_col: colorCol },
    rowCount: rows.length,
    mapping,
    legend,
    duplicateIds: [...duplicates].sort((a, b) => a - b),
  };
  return { mapping_path: filename, filename, mapped_clusters: mapping.size };
}

export async function loadMappingBrowser(file) {
  if (typeof XLSX === "undefined") {
    throw new Error("SheetJS library failed to load. Check internet connection and refresh.");
  }
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: "array" });
  const ws = wb.Sheets[wb.SheetNames.includes("Cluster_Mapping") ? "Cluster_Mapping" : wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { defval: null });
  if (!rows.length) throw new Error("Mapping file contains no rows.");
  return parseMappingRows(rows, Object.keys(rows[0]), file.name);
}

export function setMappingFromStep2State({ clusters, assignments, cropClasses, filename = "step2_mapping.csv" }) {
  const cMap = Object.fromEntries(cropClasses.map((c) => [Number(c.code), c]));
  const rows = clusters.map((cid) => {
    const code = Number(assignments[String(cid)] || 0);
    const info = cMap[code] || { name: `Class ${code}`, color: DEFAULT_PALETTE[code % DEFAULT_PALETTE.length] };
    return { Cluster_ID: cid, Crop_Code: code, Crop_Category: info.name, Color_Hex: info.color };
  });
  return parseMappingRows(rows, ["Cluster_ID", "Crop_Code", "Crop_Category", "Color_Hex"], filename);
}

export function validateBrowserIntegration() {
  if (!_cachedRaster) throw new Error("Please upload a classified GeoTIFF (.tif) first.");
  if (!_cachedMapping) throw new Error("Please upload a CSV/Excel mapping file (or click Send to Step 3 from Step 2).");

  let matchedClusters = 0, unmappedClusters = 0, matchedPx = 0, unmappedPx = 0;
  const unmappedSample = [];
  for (const [cid, cnt] of _cachedRaster.counts.entries()) {
    if (_cachedMapping.mapping.has(cid)) {
      matchedClusters++;
      matchedPx += cnt;
    } else {
      unmappedClusters++;
      unmappedPx += cnt;
      if (unmappedSample.length < 50) unmappedSample.push(cid);
    }
  }
  const totalPx = Math.max(_cachedRaster.totalPx, 1);
  return {
    raster: {
      filename: _cachedRaster.filename,
      width: _cachedRaster.width,
      height: _cachedRaster.height,
      crs: _cachedRaster.crsLabel,
      total_valid_area_ha: Number((_cachedRaster.totalPx * _cachedRaster.pxHa).toFixed(2)),
    },
    mapping: {
      columns: _cachedMapping.columns,
      detected: _cachedMapping.detected,
      mapped_clusters: _cachedMapping.mapping.size,
      duplicate_ids: _cachedMapping.duplicateIds,
      legend: [..._cachedMapping.legend.entries()].sort((a, b) => a[0] - b[0]).map(([code, v]) => ({ code, ...v })),
    },
    coverage: {
      matched_clusters: matchedClusters,
      unmapped_clusters: unmappedClusters,
      unmapped_ids_sample: unmappedSample,
      matched_percent: Number(((matchedPx / totalPx) * 100).toFixed(2)),
      matched_area_ha: Number((matchedPx * _cachedRaster.pxHa).toFixed(2)),
      unmapped_area_ha: Number((unmappedPx * _cachedRaster.pxHa).toFixed(2)),
    },
  };
}

function buildQml(legendMap) {
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const entries = [...legendMap.entries()].sort((a, b) => a[0] - b[0]).map(
    ([code, info]) => `        <paletteEntry value="${code}" color="${info.color}" alpha="255" label="${code}: ${esc(info.name)}"/>`
  );
  return [
    '<!DOCTYPE qgis PUBLIC "http://mrcc.com/qgis.dtd" "SYSTEM">',
    '<qgis version="3.34" styleCategories="Symbology">',
    "  <pipe>",
    '    <rasterrenderer opacity="1" type="paletted" band="1">',
    "      <colorPalette>",
    ...entries,
    "      </colorPalette>",
    "    </rasterrenderer>",
    "  </pipe>",
    "</qgis>",
  ].join("\n");
}

/**
 * Pure-JS single-band paletted uint8 GeoTIFF encoder preserving CRS & geotransform.
 */
function encodeGeoTIFFUint8(width, height, pixels, legendMap, srcFd, nodataVal = 255) {
  // Build TIFF ColorMap (3 * 256 uint16 values: all R, all G, all B in 0..65535)
  const cmap = new Uint16Array(256 * 3);
  for (const [code, info] of legendMap.entries()) {
    if (code >= 0 && code < 256) {
      const [r, g, b] = hexToRgb(info.color);
      cmap[code] = r * 257;
      cmap[256 + code] = g * 257;
      cmap[512 + code] = b * 257;
    }
  }

  const tags = [];
  const pushTag = (id, type, count, payloadBytes, inlineVal = null) => {
    tags.push({ id, type, count, payloadBytes, inlineVal });
  };
  const strBytes = (s) => new TextEncoder().encode(s + "\0");
  const dblBytes = (arr) => { const f = new Float64Array(arr); return new Uint8Array(f.buffer); };
  const u16Bytes = (arr) => { const u = new Uint16Array(arr); return new Uint8Array(u.buffer); };

  // Core TIFF tags (sorted ascending by tag ID later!)
  pushTag(256, 4, 1, null, width);                   // ImageWidth (LONG)
  pushTag(257, 4, 1, null, height);                  // ImageLength (LONG)
  pushTag(258, 3, 1, null, 8);                       // BitsPerSample = 8 (SHORT)
  pushTag(259, 3, 1, null, 1);                       // Compression = None
  pushTag(262, 3, 1, null, 3);                       // Photometric = Palette
  pushTag(273, 4, 1, null, 0);                       // StripOffsets (patched below!)
  pushTag(277, 3, 1, null, 1);                       // SamplesPerPixel = 1
  pushTag(278, 4, 1, null, height);                  // RowsPerStrip
  pushTag(279, 4, 1, null, pixels.byteLength);       // StripByteCounts
  pushTag(284, 3, 1, null, 1);                       // PlanarConfig = Chunky
  pushTag(320, 3, cmap.length, u16Bytes(cmap));      // ColorMap

  // Copy GeoTIFF spatial metadata tags from source raster
  if (srcFd.ModelPixelScale && srcFd.ModelPixelScale.length >= 3) {
    pushTag(33550, 12, srcFd.ModelPixelScale.length, dblBytes(srcFd.ModelPixelScale));
  }
  if (srcFd.ModelTiepoint && srcFd.ModelTiepoint.length >= 6) {
    pushTag(33922, 12, srcFd.ModelTiepoint.length, dblBytes(srcFd.ModelTiepoint));
  }
  if (srcFd.ModelTransformation && srcFd.ModelTransformation.length >= 16) {
    pushTag(34264, 12, srcFd.ModelTransformation.length, dblBytes(srcFd.ModelTransformation));
  }
  if (srcFd.GeoKeyDirectory && srcFd.GeoKeyDirectory.length >= 4) {
    pushTag(34735, 3, srcFd.GeoKeyDirectory.length, u16Bytes(srcFd.GeoKeyDirectory));
  }
  if (srcFd.GeoDoubleParams && srcFd.GeoDoubleParams.length > 0) {
    pushTag(34736, 12, srcFd.GeoDoubleParams.length, dblBytes(srcFd.GeoDoubleParams));
  }
  if (srcFd.GeoAsciiParams) {
    const clean = String(srcFd.GeoAsciiParams).replace(/\0+$/, "");
    const b = strBytes(clean);
    pushTag(34737, 2, b.length, b);
  }
  const ndStr = strBytes(String(nodataVal));
  pushTag(42113, 2, ndStr.length, ndStr);            // GDAL_NODATA

  tags.sort((a, b) => a.id - b.id);

  // Layout: 8-byte header | IFD (2 + 12*N + 4) | extra tag data | pixel strip data
  const headerSize = 8;
  const ifdOffset = headerSize;
  const ifdSize = 2 + tags.length * 12 + 4;
  let dataCursor = ifdOffset + ifdSize;
  if (dataCursor % 2) dataCursor++;

  const tagOffsets = new Map();
  for (const t of tags) {
    if (t.payloadBytes && t.payloadBytes.byteLength > 4) {
      if (dataCursor % 2) dataCursor++;
      tagOffsets.set(t.id, dataCursor);
      dataCursor += t.payloadBytes.byteLength;
    }
  }
  if (dataCursor % 4) dataCursor += 4 - (dataCursor % 4);
  const stripOffset = dataCursor;
  const totalSize = stripOffset + pixels.byteLength;

  const buf = new ArrayBuffer(totalSize);
  const dv = new DataView(buf);
  const out = new Uint8Array(buf);

  // Little-endian TIFF header
  out[0] = 0x49; out[1] = 0x49; // 'II'
  dv.setUint16(2, 42, true);
  dv.setUint32(4, ifdOffset, true);

  // IFD entries
  dv.setUint16(ifdOffset, tags.length, true);
  let pos = ifdOffset + 2;
  for (const t of tags) {
    dv.setUint16(pos, t.id, true);
    dv.setUint16(pos + 2, t.type, true);
    dv.setUint32(pos + 4, t.count, true);
    if (t.id === 273) {
      dv.setUint32(pos + 8, stripOffset, true);
    } else if (t.payloadBytes) {
      if (t.payloadBytes.byteLength <= 4) {
        out.set(t.payloadBytes, pos + 8);
      } else {
        const off = tagOffsets.get(t.id);
        dv.setUint32(pos + 8, off, true);
        out.set(t.payloadBytes, off);
      }
    } else {
      if (t.type === 3) dv.setUint16(pos + 8, t.inlineVal, true);
      else dv.setUint32(pos + 8, t.inlineVal, true);
    }
    pos += 12;
  }
  dv.setUint32(pos, 0, true); // next IFD = 0
  out.set(pixels, stripOffset);
  return new Blob([buf], { type: "image/tiff" });
}

export async function integrateBrowserRaster({ outPrefix = "Final_Crop_Map", fallbackCode = 255, onProgress }) {
  if (!_cachedRaster || !_cachedMapping) {
    throw new Error("Select both a classified GeoTIFF and a CSV/Excel mapping first.");
  }
  const { width, height, data, nodata, pxHa, fd } = _cachedRaster;
  const { mapping, legend } = _cachedMapping;
  const fb = Math.max(0, Math.min(255, Math.round(Number(fallbackCode) || 255)));

  if (onProgress) onProgress(20, "remap", "Building LUT & remapping pixels…");
  const outPixels = new Uint8Array(width * height);
  const classCounts = new Map();

  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (!Number.isFinite(v) || (nodata !== null && v === nodata)) {
      outPixels[i] = 255;
      continue;
    }
    const cid = Math.round(v);
    const code = mapping.has(cid) ? Math.max(0, Math.min(254, mapping.get(cid))) : fb;
    outPixels[i] = code;
    if (code !== 255) classCounts.set(code, (classCounts.get(code) || 0) + 1);
  }

  if (onProgress) onProgress(65, "preview", "Rendering preview PNG & GeoTIFF…");
  // Downsampled preview PNG via offscreen Canvas
  const step = Math.max(1, Math.floor(Math.max(width, height) / 900));
  const pw = Math.max(1, Math.ceil(width / step));
  const ph = Math.max(1, Math.ceil(height / step));
  const canvas = document.createElement("canvas");
  canvas.width = pw;
  canvas.height = ph;
  const ctx = canvas.getContext("2d");
  const imgData = ctx.createImageData(pw, ph);
  const rgbCache = new Map();
  for (const [c, info] of legend.entries()) rgbCache.set(c, hexToRgb(info.color));

  for (let py = 0; py < ph; py++) {
    const sy = Math.min(height - 1, py * step);
    for (let px = 0; px < pw; px++) {
      const sx = Math.min(width - 1, px * step);
      const code = outPixels[sy * width + sx];
      const off = (py * pw + px) * 4;
      if (code === 255) {
        imgData.data[off + 3] = 0;
      } else {
        const rgb = rgbCache.get(code) || [95, 108, 123];
        imgData.data[off] = rgb[0];
        imgData.data[off + 1] = rgb[1];
        imgData.data[off + 2] = rgb[2];
        imgData.data[off + 3] = 255;
      }
    }
  }
  ctx.putImageData(imgData, 0, 0);
  const previewUrl = canvas.toDataURL("image/png");

  // Summary rows
  let totalValid = 0;
  for (const c of classCounts.values()) totalValid += c;
  const totalDen = Math.max(totalValid, 1);
  const summary = [...classCounts.entries()].sort((a, b) => a[0] - b[0]).map(([code, cnt]) => {
    const info = legend.get(code) || { name: code === fb ? "Unmapped / Fallback" : `Class ${code}`, color: "#5f6c7b" };
    return {
      Crop_Code: code,
      Crop_Category: info.name,
      Color_Hex: info.color,
      Pixels: cnt,
      Area_ha: Number((cnt * pxHa).toFixed(2)),
      Percent: Number(((cnt / totalDen) * 100).toFixed(2)),
    };
  });

  // Build downloadable Blob URLs
  const safe = String(outPrefix || "Final_Crop_Map").replace(/[^A-Za-z0-9_-]+/g, "_");
  const tifBlob = encodeGeoTIFFUint8(width, height, outPixels, legend, fd, 255);
  const qmlBlob = new Blob([buildQml(legend)], { type: "application/xml" });
  const csvLines = ["Crop_Code,Crop_Category,Color_Hex,Pixels,Area_ha,Percent"]
    .concat(summary.map((r) => `${r.Crop_Code},"${r.Crop_Category.replace(/"/g, '""')}",${r.Color_Hex},${r.Pixels},${r.Area_ha},${r.Percent}`));
  const csvBlob = new Blob([csvLines.join("\n")], { type: "text/csv;charset=utf-8" });
  const jsonBlob = new Blob([JSON.stringify(summary, null, 2)], { type: "application/json" });

  if (onProgress) onProgress(100, "done", "Completed in browser!");
  return {
    output_tif: URL.createObjectURL(tifBlob),
    output_qml: URL.createObjectURL(qmlBlob),
    output_csv: URL.createObjectURL(csvBlob),
    output_legend: URL.createObjectURL(jsonBlob),
    tif_name: `${safe}.tif`,
    qml_name: `${safe}.qml`,
    csv_name: `${safe}_area_summary.csv`,
    legend_name: `${safe}_legend.json`,
    preview_url: previewUrl,
    total_area_ha: Number(summary.reduce((s, r) => s + r.Area_ha, 0).toFixed(2)),
    out_dtype: "uint8 (paletted)",
    summary,
    is_blob: true,
  };
}
