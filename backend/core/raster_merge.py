"""
Step 3: Fast, standalone integration of final Crop CSV/Excel mapping back into
an unsupervised classified GeoTIFF (from Step 1, GEE, ERDAS, or ENVI).

Fixes CropAnalysis.py limitations:
- No 256-ID ceiling (dynamic LUT supports uint8, uint16, int32 cluster IDs)
- Low-RAM BLOCK=512 windowed streaming (safe on 100M+ px district mosaics)
- Pre-flight validation showing % matched, unmapped cluster IDs, duplicate IDs, and nodata
- Embeds GeoTIFF colormap + tags + exports QGIS .qml style + legend JSON/CSV + raster-verified area CSV
- Generates fast downsampled PNG preview for immediate browser visualization
"""
from __future__ import annotations

import json
import os
import re
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

from backend.core.compute import BLOCK, ProgressTracker
from backend.core.signatures import _read_table_fast, parse_cluster_id


def _hex_to_rgba(hex_color: str, alpha: int = 255) -> Tuple[int, int, int, int]:
    h = str(hex_color or "#888888").strip().lstrip("#")
    if len(h) == 3:
        h = "".join(ch * 2 for ch in h)
    if len(h) != 6:
        return (136, 136, 136, alpha)
    try:
        return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), alpha)
    except ValueError:
        return (136, 136, 136, alpha)


def _pixel_area_ha(transform, crs) -> float:
    """Compute approximate pixel area in hectares (handles projected metric CRS cleanly)."""
    dx = abs(float(transform.a))
    dy = abs(float(transform.e))
    if crs and getattr(crs, "is_geographic", False):
        # Rough mid-latitude conversion if raster is in degrees (e.g., EPSG:4326)
        lat_rad = np.radians(float(transform.f))
        m_per_deg_lat = 111132.0
        m_per_deg_lon = 111320.0 * max(0.1, float(np.cos(lat_rad)))
        return (dx * m_per_deg_lon * dy * m_per_deg_lat) / 10000.0
    return (dx * dy) / 10000.0


def inspect_cluster_raster(tif_path: str, max_sample_ids: int = 500) -> Dict[str, Any]:
    """Stream-scan a classified GeoTIFF in BLOCK=512 strips to collect metadata & cluster histogram."""
    import rasterio
    from rasterio.windows import Window

    if not os.path.exists(tif_path):
        raise FileNotFoundError(f"Raster not found: {tif_path}")

    with rasterio.open(tif_path) as src:
        nodata = src.nodata
        counts: Dict[int, int] = {}
        for r0 in range(0, src.height, BLOCK):
            r1 = min(r0 + BLOCK, src.height)
            win = Window(0, r0, src.width, r1 - r0)
            arr = src.read(1, window=win)
            if nodata is not None:
                if np.isnan(nodata):
                    valid = np.isfinite(arr)
                else:
                    valid = arr != nodata
                vals = arr[valid]
            else:
                vals = arr.ravel()
            if vals.size == 0:
                continue
            uniq, cnt = np.unique(vals.astype(np.int64), return_counts=True)
            for u, c in zip(uniq, cnt):
                ui = int(u)
                counts[ui] = counts.get(ui, 0) + int(c)

        px_ha = _pixel_area_ha(src.transform, src.crs)
        total_px = sum(counts.values())
        ids_sorted = sorted(counts.keys())
        return {
            "path": tif_path,
            "filename": os.path.basename(tif_path),
            "width": int(src.width),
            "height": int(src.height),
            "crs": str(src.crs),
            "dtype": str(src.dtypes[0]),
            "nodata": None if nodata is None else (None if (isinstance(nodata, float) and np.isnan(nodata)) else float(nodata)),
            "pixel_area_ha": round(px_ha, 6),
            "total_valid_pixels": int(total_px),
            "total_valid_area_ha": round(total_px * px_ha, 2),
            "unique_cluster_count": len(ids_sorted),
            "min_cluster_id": ids_sorted[0] if ids_sorted else None,
            "max_cluster_id": ids_sorted[-1] if ids_sorted else None,
            "cluster_ids": ids_sorted[:max_sample_ids],
            "cluster_counts": {str(k): int(v) for k, v in counts.items()},
        }


def load_mapping_table(
    csv_or_xlsx_path: str,
    cluster_col: Optional[str] = None,
    code_col: Optional[str] = None,
    label_col: Optional[str] = None,
    color_col: Optional[str] = None,
) -> Dict[str, Any]:
    """Parse final Step 2 CSV/Excel mapping table with auto-detection & duplicate checks."""
    df = _read_table_fast(csv_or_xlsx_path)
    cols = list(df.columns)
    lmap = {c.lower().strip(): c for c in cols}

    cluster_col = cluster_col or next(
        (lmap[k] for k in ("cluster_id", "cluster", "class_id", "class", "cid", "id") if k in lmap),
        cols[0] if cols else None,
    )
    code_col = code_col or next(
        (lmap[k] for k in ("crop_code", "class_code", "code") if k in lmap), None
    )
    label_col = label_col or next(
        (lmap[k] for k in ("crop_category", "assigned_category", "crop_name", "category", "crop", "label") if k in lmap),
        None,
    )
    color_col = color_col or next(
        (lmap[k] for k in ("color_hex", "color", "hex") if k in lmap), None
    )

    if not cluster_col:
        raise ValueError("Mapping file needs a Cluster/Class ID column.")
    if not code_col and not label_col:
        raise ValueError("Mapping file needs a Crop_Code or Crop_Category column.")

    default_palette = ["#5f6c7b", "#2ecc71", "#f1c40f", "#e67e22", "#3498db", "#95a5a6", "#9b59b6", "#1abc9c", "#e74c3c", "#f39c12"]
    mapping_dict: Dict[int, int] = {}
    legend: Dict[int, Dict[str, str]] = {}
    duplicates: List[int] = []
    label_to_code: Dict[str, int] = {}

    for i in range(len(df)):
        raw_cid = df.iloc[i][cluster_col]
        cid = parse_cluster_id(raw_cid, fallback=-999999)
        if cid == -999999:
            continue

        raw_label = str(df.iloc[i][label_col]).strip() if (label_col and pd.notna(df.iloc[i][label_col])) else ""
        # Strip leading "1: Wheat" prefix if present
        clean_label = raw_label.split(":", 1)[1].strip() if ":" in raw_label and re.match(r"^\d+\s*:", raw_label) else raw_label

        if code_col and pd.notna(df.iloc[i][code_col]):
            code = int(pd.to_numeric(df.iloc[i][code_col], errors="coerce"))
        elif raw_label and re.match(r"^\d+\s*:", raw_label):
            code = int(raw_label.split(":", 1)[0].strip())
        else:
            if clean_label not in label_to_code:
                label_to_code[clean_label] = len(label_to_code) + 1
            code = label_to_code[clean_label]

        if not clean_label:
            clean_label = f"Crop {code}"

        color = (
            str(df.iloc[i][color_col]).strip()
            if (color_col and pd.notna(df.iloc[i][color_col]))
            else default_palette[code % len(default_palette)]
        )
        if not color.startswith("#"):
            color = default_palette[code % len(default_palette)]

        if cid in mapping_dict:
            duplicates.append(cid)
        mapping_dict[cid] = code
        legend[code] = {"name": clean_label, "color": color}

    return {
        "columns": cols,
        "detected": {
            "cluster_col": cluster_col,
            "code_col": code_col,
            "label_col": label_col,
            "color_col": color_col,
        },
        "row_count": int(len(df)),
        "mapped_clusters": len(mapping_dict),
        "duplicate_ids": sorted(set(duplicates)),
        "mapping": mapping_dict,
        "legend": legend,
    }


def validate_integration(tif_path: str, csv_or_xlsx_path: str, **col_kwargs: Any) -> Dict[str, Any]:
    """Pre-flight check comparing raster clusters vs final CSV/Excel mapping."""
    raster_info = inspect_cluster_raster(tif_path)
    map_info = load_mapping_table(csv_or_xlsx_path, **col_kwargs)

    raster_ids = set(int(k) for k in raster_info["cluster_counts"].keys())
    map_ids = set(map_info["mapping"].keys())
    matched_ids = sorted(raster_ids & map_ids)
    unmapped_ids = sorted(raster_ids - map_ids)
    extra_csv_ids = sorted(map_ids - raster_ids)

    counts = raster_info["cluster_counts"]
    px_ha = raster_info["pixel_area_ha"]
    total_px = max(raster_info["total_valid_pixels"], 1)
    matched_px = sum(counts.get(str(cid), 0) for cid in matched_ids)
    unmapped_px = sum(counts.get(str(cid), 0) for cid in unmapped_ids)

    return {
        "raster": {k: v for k, v in raster_info.items() if k != "cluster_counts"},
        "mapping": {
            "columns": map_info["columns"],
            "detected": map_info["detected"],
            "mapped_clusters": map_info["mapped_clusters"],
            "duplicate_ids": map_info["duplicate_ids"],
            "legend": [{"code": int(k), **v} for k, v in sorted(map_info["legend"].items())],
        },
        "coverage": {
            "matched_clusters": len(matched_ids),
            "unmapped_clusters": len(unmapped_ids),
            "unmapped_ids_sample": unmapped_ids[:50],
            "extra_csv_ids_count": len(extra_csv_ids),
            "matched_percent": round(matched_px / total_px * 100.0, 2),
            "matched_area_ha": round(matched_px * px_ha, 2),
            "unmapped_area_ha": round(unmapped_px * px_ha, 2),
        },
    }


def _write_qgis_qml(qml_path: str, legend: Dict[int, Dict[str, str]]) -> None:
    """Write a QGIS-ready paletted raster style file (.qml)."""
    entries = []
    for code in sorted(legend.keys()):
        info = legend[code]
        name = str(info["name"]).replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;")
        color = info["color"]
        entries.append(f'        <paletteEntry value="{code}" color="{color}" alpha="255" label="{code}: {name}"/>')
    xml = "\n".join(
        [
            '<!DOCTYPE qgis PUBLIC "http://mrcc.com/qgis.dtd" "SYSTEM">',
            '<qgis version="3.34" styleCategories="Symbology">',
            "  <pipe>",
            '    <rasterrenderer opacity="1" type="paletted" band="1">',
            "      <colorPalette>",
            *entries,
            "      </colorPalette>",
            "    </rasterrenderer>",
            "  </pipe>",
            "</qgis>",
        ]
    )
    with open(qml_path, "w", encoding="utf-8") as f:
        f.write(xml)


def integrate_mapping_to_raster(
    tif_path: str,
    csv_or_xlsx_path: str,
    out_dir: str,
    out_prefix: str = "Final_Crop_Map",
    fallback_code: int = 255,
    cluster_col: Optional[str] = None,
    code_col: Optional[str] = None,
    label_col: Optional[str] = None,
    color_col: Optional[str] = None,
    tracker: Optional[ProgressTracker] = None,
) -> Dict[str, Any]:
    """
    Stream-remap an unsupervised classified GeoTIFF using a dynamic NumPy LUT (BLOCK=512).
    Outputs: categorized GeoTIFF (with colormap), QGIS .qml, legend JSON/CSV, area CSV, PNG preview.
    """
    import rasterio
    from rasterio.windows import Window
    from PIL import Image

    os.makedirs(out_dir, exist_ok=True)
    if tracker:
        tracker.start("load", "Reading mapping table & raster headers")
    map_info = load_mapping_table(
        csv_or_xlsx_path,
        cluster_col=cluster_col,
        code_col=code_col,
        label_col=label_col,
        color_col=color_col,
    )
    mapping = map_info["mapping"]
    legend = map_info["legend"]
    if not mapping:
        raise ValueError("Mapping table contains zero valid cluster-to-crop entries.")

    out_tif = os.path.join(out_dir, f"{out_prefix}.tif")
    out_qml = os.path.join(out_dir, f"{out_prefix}.qml")
    out_csv = os.path.join(out_dir, f"{out_prefix}_area_summary.csv")
    out_legend = os.path.join(out_dir, f"{out_prefix}_legend.json")
    out_png = os.path.join(out_dir, f"{out_prefix}_preview.png")

    nodata_out = 255
    max_code = max([max(legend.keys(), default=0), int(fallback_code)])
    out_dtype = "uint8" if max_code <= 255 else "uint16"
    nodata_val = 255 if out_dtype == "uint8" else 65535

    # Dynamic LUT covering negative offset? Handle non-negative cluster IDs directly (fast O(1))
    min_key = min(mapping.keys())
    max_key = max(mapping.keys())
    offset = max(0, -min_key)
    lut_size = max_key + offset + 1
    if lut_size > 20_000_000:
        raise ValueError(f"Cluster ID span too large for dense LUT ({min_key}..{max_key}).")
    lut = np.full(lut_size, int(fallback_code), dtype=out_dtype)
    for cid, code in mapping.items():
        lut[cid + offset] = int(code)

    class_counts: Dict[int, int] = {}

    with rasterio.open(tif_path) as src:
        nodata_in = src.nodata
        px_ha = _pixel_area_ha(src.transform, src.crs)
        W, H = src.width, src.height

        prof = src.profile.copy()
        prof.update(
            driver="GTiff",
            count=1,
            dtype=out_dtype,
            nodata=nodata_val,
            tiled=True,
            blockxsize=BLOCK,
            blockysize=BLOCK,
            compress="deflate",
            BIGTIFF="IF_SAFER",
        )

        # Downsampled preview buffer (max ~1000 px on long edge)
        step = max(1, max(W, H) // 1000)
        prev_h = max(1, (H + step - 1) // step)
        prev_w = max(1, (W + step - 1) // step)
        preview_idx = np.full((prev_h, prev_w), nodata_val, dtype=out_dtype)

        if tracker:
            tracker.start("remap", f"Remapping {W}x{H} px in {BLOCK}-row strips")

        with rasterio.open(out_tif, "w", **prof) as dst:
            for r0 in range(0, H, BLOCK):
                r1 = min(r0 + BLOCK, H)
                win = Window(0, r0, W, r1 - r0)
                arr = src.read(1, window=win)

                if nodata_in is not None:
                    valid = np.isfinite(arr) if (isinstance(nodata_in, float) and np.isnan(nodata_in)) else (arr != nodata_in)
                else:
                    valid = np.ones(arr.shape, dtype=bool)

                out_block = np.full(arr.shape, nodata_val, dtype=out_dtype)
                if valid.any():
                    vals = arr[valid].astype(np.int64) + offset
                    in_range = (vals >= 0) & (vals < lut_size)
                    mapped = np.full(vals.shape, int(fallback_code), dtype=out_dtype)
                    if in_range.any():
                        mapped[in_range] = lut[vals[in_range]]
                    out_block[valid] = mapped

                    uniq, cnt = np.unique(mapped, return_counts=True)
                    for u, c in zip(uniq, cnt):
                        ui = int(u)
                        if ui != nodata_val:
                            class_counts[ui] = class_counts.get(ui, 0) + int(c)

                dst.write(out_block, 1, window=win)

                # Fill preview slice
                pr0 = r0 // step
                sub = out_block[::step, ::step]
                preview_idx[pr0 : pr0 + sub.shape[0], : sub.shape[1]] = sub[: prev_h - pr0, : prev_w]

                if tracker:
                    tracker.update(r1 / H, f"rows {r1}/{H}")

            # Embed colormap & class tags for uint8 rasters (QGIS auto-colors it!)
            if out_dtype == "uint8":
                cmap = {i: (0, 0, 0, 0) for i in range(256)}
                for code, info in legend.items():
                    if 0 <= code < 255:
                        cmap[code] = _hex_to_rgba(info["color"], 255)
                dst.write_colormap(1, cmap)
            tags = "; ".join(f"{k}={v['name']}" for k, v in sorted(legend.items()))
            dst.update_tags(1, classes=tags, nodata=str(nodata_val))

    if tracker:
        tracker.start("export", "Writing QGIS .qml, legend, preview & area summary")

    # Save QGIS .qml style
    _write_qgis_qml(out_qml, legend)

    # Save RGBA preview PNG
    rgba = np.zeros((preview_idx.shape[0], preview_idx.shape[1], 4), dtype=np.uint8)
    for code, info in legend.items():
        m = preview_idx == code
        if m.any():
            rgba[m] = _hex_to_rgba(info["color"], 255)
    # Show fallback (if not nodata) as dark muted slate
    if fallback_code != nodata_val and fallback_code not in legend:
        m = preview_idx == fallback_code
        if m.any():
            rgba[m] = (80, 90, 105, 190)
    Image.fromarray(rgba, mode="RGBA").save(out_png)

    # Area summary CSV + JSON legend
    total_px = max(sum(class_counts.values()), 1)
    summary_rows = []
    for code in sorted(class_counts.keys()):
        cnt = class_counts[code]
        info = legend.get(code, {"name": "Unmapped / Fallback" if code == fallback_code else f"Class {code}", "color": "#5f6c7b"})
        summary_rows.append(
            {
                "Crop_Code": int(code),
                "Crop_Category": info["name"],
                "Color_Hex": info["color"],
                "Pixels": int(cnt),
                "Area_ha": round(cnt * px_ha, 2),
                "Percent": round(cnt / total_px * 100.0, 2),
            }
        )
    summary_df = pd.DataFrame(summary_rows)
    summary_df.to_csv(out_csv, index=False)

    with open(out_legend, "w", encoding="utf-8") as f:
        json.dump(summary_rows, f, indent=2)

    return {
        "output_tif": out_tif,
        "output_qml": out_qml,
        "output_csv": out_csv,
        "output_legend": out_legend,
        "preview_png": out_png,
        "total_area_ha": round(sum(r["Area_ha"] for r in summary_rows), 2),
        "out_dtype": out_dtype,
        "summary": summary_rows,
    }
