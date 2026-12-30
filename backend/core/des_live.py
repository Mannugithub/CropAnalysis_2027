"""
Step 4 Engine:
1. Official DA&FW DES District Crop Area Excel parser (2023-24 to 2025-26)
   - Uses direct openpyxl reader so it works on openpyxl 3.0.9+ without pandas version errors
   - Locates 'State / District / Crop' header row, forward-fills merged cells, removes State Total / aggregate rows
2. Live ERDAS IMAGINE (.img) / GeoTIFF (.tif) Per-District Area Monitor
   - Reads GDAL Raster Attribute Table (RAT / VAT) columns and builds recode `code` LUT
   - Exact projected pixel area (abs(a) * abs(e)) with Center or All Touched (ERDAS/AOI) pixel rule
   - Supports ha / km² / ac / m² units and live delta (Δ) tracking on file edits
3. Live Raster vs DES Benchmark Comparator
   - Side-by-side per-district area comparison, difference (ha), % ratio, and match status
"""
from __future__ import annotations

import os
import time
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

AGGREGATE_CROPS = {
    "All Crops",
    "Total Food Grains",
    "Cereals",
    "Nutri/Coarse Cereals",
    "Shree Anna /Nutri Cereals",
    "Total Pulses",
    "Total Oil Seeds",
    "Jute & Mesta",
}

DES_YEARS = ["2023-24", "2024-25", "2025-26"]

UNIT_DIVISORS = {
    "ha": (10_000.0, "ha"),
    "km2": (1_000_000.0, "km²"),
    "ac": (4046.8564224, "ac"),
    "m2": (1.0, "m²"),
}


def load_and_clean_des_excel(filepath: str, strict_seasonal_indiv: bool = True) -> Dict[str, Any]:
    """Parse DA&FW DES District Data Excel sheet (uses openpyxl directly for speed & compatibility)."""
    import openpyxl

    ext = os.path.splitext(filepath)[1].lower()
    if ext == ".csv":
        df = pd.read_csv(filepath)
        # Normalize expected columns if already cleaned CSV
        cols_l = {c.lower().strip(): c for c in df.columns}
        rename_map = {}
        for expected in ("State", "District", "Crop", "Season") + tuple(DES_YEARS):
            if expected.lower() in cols_l:
                rename_map[cols_l[expected.lower()]] = expected
        df = df.rename(columns=rename_map)
        for col in ["State", "District", "Crop", "Season"]:
            if col not in df.columns:
                df[col] = ""
            df[col] = df[col].ffill().astype(str).str.strip()
        for yr in DES_YEARS:
            if yr not in df.columns:
                df[yr] = np.nan
            df[yr] = pd.to_numeric(df[yr], errors="coerce")
        if strict_seasonal_indiv:
            df = df[
                (df["District"] != "State Total")
                & (~df["Crop"].isin(AGGREGATE_CROPS))
                & (df["Season"].isin(["Kharif", "Rabi", "Summer"]))
            ].copy()
        records = df[["State", "District", "Crop", "Season"] + DES_YEARS].replace({np.nan: None}).to_dict(orient="records")
        return {
            "filename": os.path.basename(filepath),
            "row_count": len(records),
            "years": DES_YEARS,
            "strict_seasonal_indiv": strict_seasonal_indiv,
            "records": records,
        }

    wb = openpyxl.load_workbook(filepath, read_only=True, data_only=True)
    try:
        sheet_name = "Data Sheet" if "Data Sheet" in wb.sheetnames else wb.sheetnames[0]
        ws = wb[sheet_name]
        rows = list(ws.iter_rows(values_only=True))
    finally:
        wb.close()

    header_idx = None
    for idx, row in enumerate(rows[:60]):
        vals = [str(v).strip() for v in row if v is not None]
        if "State" in vals and "District" in vals and "Crop" in vals:
            header_idx = idx
            break

    if header_idx is None:
        raise ValueError(f"Could not locate 'State / District / Crop' header row in sheet '{sheet_name}'.")

    # Detect year columns from header row if present, else use default DES_YEARS
    hdr = [str(v).strip() if v is not None else "" for v in rows[header_idx]]
    data_rows = []
    for r in rows[header_idx + 1 :]:
        if r is None or all(v is None or str(v).strip() == "" for v in r[:7]):
            continue
        row7 = list(r[:7]) + [None] * max(0, 7 - len(r))
        if str(row7[0] or "").strip() == "State":
            continue
        data_rows.append(row7)

    df = pd.DataFrame(data_rows, columns=["State", "District", "Crop", "Season"] + DES_YEARS)
    for col in ["State", "District", "Crop"]:
        df[col] = df[col].replace("", np.nan).ffill()
    for col in ["State", "District", "Crop", "Season"]:
        df[col] = df[col].fillna("").astype(str).str.strip()
    for yr in DES_YEARS:
        df[yr] = pd.to_numeric(df[yr], errors="coerce")

    if strict_seasonal_indiv:
        df = df[
            (df["District"] != "State Total")
            & (~df["Crop"].isin(AGGREGATE_CROPS))
            & (df["Season"].isin(["Kharif", "Rabi", "Summer"]))
        ].copy()

    df = df.reset_index(drop=True)
    # Replace NaN with None for strict JSON serialization
    records = df.where(pd.notna(df), None).to_dict(orient="records")
    return {
        "filename": os.path.basename(filepath),
        "sheet_name": sheet_name,
        "detected_header_cols": hdr[:7],
        "row_count": len(records),
        "years": DES_YEARS,
        "strict_seasonal_indiv": strict_seasonal_indiv,
        "records": records,
    }


# ── Live ERDAS / GeoTIFF LULC Area Monitor ────────────────────────────────────

def read_raster_vat_columns(raster_path: str) -> Tuple[Dict[str, List[Any]], int]:
    """Read ERDAS IMAGINE (.img) / GDAL Raster Attribute Table (RAT) columns."""
    cols_data: Dict[str, List[Any]] = {}
    row_count = 0
    try:
        from osgeo import gdal  # type: ignore

        ds = gdal.Open(raster_path, gdal.GA_ReadOnly)
        if ds is not None:
            band = ds.GetRasterBand(1)
            rat = band.GetDefaultRAT()
            if rat is not None and rat.GetColumnCount() > 0:
                row_count = rat.GetRowCount()
                for c_idx in range(rat.GetColumnCount()):
                    col_name = rat.GetNameOfCol(c_idx) or f"Col_{c_idx}"
                    col_type = rat.GetTypeOfCol(c_idx)
                    vals: List[Any] = []
                    for r_idx in range(row_count):
                        if col_type == gdal.GFT_Integer:
                            vals.append(int(rat.GetValueAsInt(r_idx, c_idx)))
                        elif col_type == gdal.GFT_Real:
                            vals.append(float(rat.GetValueAsDouble(r_idx, c_idx)))
                        else:
                            vals.append(str(rat.GetValueAsString(r_idx, c_idx)))
                    final_name = col_name
                    suffix = 2
                    while final_name in cols_data:
                        final_name = f"{col_name}_{suffix}"
                        suffix += 1
                    cols_data[final_name] = vals
    except Exception:
        pass
    return cols_data, row_count


def _build_recode_lut(vat_cols: Dict[str, List[Any]], code_col: Optional[str]) -> Optional[np.ndarray]:
    if not code_col or code_col == "<Raster Pixel Value>" or code_col not in vat_cols:
        return None
    code_vals = vat_cols[code_col]
    val_col = next((k for k in vat_cols if k.lower() in ("value", "pixel_value", "row_id")), None)
    if val_col:
        pixel_keys = vat_cols[val_col]
        int_keys = [int(k) for k in pixel_keys if str(k).lstrip("-").isdigit()]
        max_idx = max(int_keys + [len(code_vals) - 1])
        lut = np.arange(max_idx + 1, dtype=np.int64)
        for k, c in zip(pixel_keys, code_vals):
            try:
                ki = int(k)
                ci = int(float(c)) if str(c).strip() != "" else ki
                if 0 <= ki <= max_idx:
                    lut[ki] = ci
            except Exception:
                pass
        return lut
    lut = np.arange(len(code_vals), dtype=np.int64)
    for idx, c in enumerate(code_vals):
        try:
            lut[idx] = int(float(c))
        except Exception:
            lut[idx] = idx
    return lut


def inspect_live_raster(raster_path: str) -> Dict[str, Any]:
    """Inspect raster metadata + GDAL RAT/VAT columns + GeoTIFF colormap tags."""
    import rasterio

    if not os.path.exists(raster_path):
        raise FileNotFoundError(f"Raster not found: {raster_path}")

    vat_cols, vat_rows = read_raster_vat_columns(raster_path)
    options = list(vat_cols.keys()) + ["<Raster Pixel Value>"]
    default_col = next((c for c in options if c.lower() == "code"), options[0])

    # Extract embedded class tag labels if present (from Step 3 exports!)
    class_labels: Dict[str, str] = {}
    with rasterio.open(raster_path) as src:
        tags = src.tags(1) or {}
        raw_classes = tags.get("classes", "")
        if raw_classes:
            for part in str(raw_classes).split(";"):
                if "=" in part:
                    k, v = part.split("=", 1)
                    class_labels[k.strip()] = v.strip()
        crs_str = str(src.crs) if src.crs else "Unknown"
        is_geo = bool(src.crs and src.crs.is_geographic)
        res = [abs(float(src.transform.a)), abs(float(src.transform.e))]
        st = os.stat(raster_path)
        return {
            "path": os.path.abspath(raster_path),
            "filename": os.path.basename(raster_path),
            "width": int(src.width),
            "height": int(src.height),
            "crs": crs_str,
            "is_geographic": is_geo,
            "resolution": res,
            "dtype": str(src.dtypes[0]),
            "nodata": None if src.nodata is None else float(src.nodata),
            "mtime": st.st_mtime,
            "size_bytes": st.st_size,
            "vat_columns": options,
            "vat_row_count": vat_rows,
            "default_code_col": default_col,
            "class_labels": class_labels,
        }


def compute_live_district_areas(
    raster_path: str,
    shp_path: str,
    state_field: Optional[str] = None,
    state_val: Optional[str] = None,
    dist_field: Optional[str] = None,
    selected_districts: Optional[List[str]] = None,
    code_col: Optional[str] = None,
    unit: str = "ha",
    all_touched: bool = False,
    prev_snapshot: Optional[Dict[str, Dict[str, float]]] = None,
) -> Dict[str, Any]:
    """
    Compute per-district recoded `code` area directly from .img/.tif + boundary vector.
    Uses exact affine pixel area (abs(a) * abs(e)) matching ERDAS IMAGINE.
    """
    import geopandas as gpd
    import rasterio
    from rasterio.crs import CRS
    from rasterio.features import geometry_mask

    from backend.core.aoi import resolve_vector_path

    if not os.path.exists(raster_path):
        raise FileNotFoundError(f"Raster not found: {raster_path}")
    resolved_vec = resolve_vector_path(shp_path)
    gdf = gpd.read_file(resolved_vec)
    cols = list(gdf.columns)

    # State prefilter
    sub = gdf
    if state_field and state_field in cols and state_val and state_val.upper() != "ALL":
        sub = sub[sub[state_field].astype(str).str.strip().str.lower() == state_val.strip().lower()]

    if not dist_field or dist_field not in cols:
        dist_field = next((c for c in cols if any(k in c.lower() for k in ("dt_name", "dist", "name"))), cols[0])

    avail_dists = sorted(sub[dist_field].dropna().astype(str).unique().tolist())
    targets = [d for d in (selected_districts or avail_dists[:5]) if d in avail_dists]
    if not targets:
        raise ValueError("Select at least one district matching the shapefile and state prefilter.")

    divisor, unit_label = UNIT_DIVISORS.get(unit.lower(), UNIT_DIVISORS["ha"])

    vat_cols, _ = read_raster_vat_columns(raster_path)
    lut = _build_recode_lut(vat_cols, code_col)

    with rasterio.open(raster_path) as src:
        target_crs = src.crs
        if target_crs is None:
            target_crs = CRS.from_epsg(32643)
        elif target_crs.is_geographic:
            raise ValueError("LULC raster is in a geographic CRS (degrees). Reproject to UTM (e.g., EPSG:32643/32644) for accurate area.")

        tags = src.tags(1) or {}
        class_labels: Dict[str, str] = {}
        for part in str(tags.get("classes", "")).split(";"):
            if "=" in part:
                k, v = part.split("=", 1)
                class_labels[k.strip()] = v.strip()

        raw_arr = src.read(1)
        nodata = src.nodata
        transform = src.transform
        out_shape = (src.height, src.width)
        px_area_sqm = abs(float(transform.a)) * abs(float(transform.e))
        crs_str = target_crs.to_string()

    # Apply VAT recode `code` LUT if selected
    if lut is not None:
        valid = (raw_arr >= 0) & (raw_arr < len(lut))
        recoded = raw_arr.astype(np.int64, copy=True)
        recoded[valid] = lut[raw_arr[valid].astype(np.int64)]
    else:
        recoded = raw_arr.astype(np.int64, copy=False)

    gdf_proj = sub.set_crs(target_crs, allow_override=True) if sub.crs is None else (
        sub.to_crs(target_crs) if sub.crs != target_crs else sub
    )

    all_codes = set()
    per_dist_areas: Dict[str, Dict[int, float]] = {}
    for dname in targets:
        d_rows = gdf_proj[gdf_proj[dist_field].astype(str) == dname]
        geoms = [g.buffer(0) if (g is not None and not g.is_valid) else g for g in d_rows.geometry]
        geoms = [g for g in geoms if g is not None and not g.is_empty]
        if not geoms:
            continue
        mask = geometry_mask(geoms, out_shape=out_shape, transform=transform, invert=True, all_touched=all_touched)
        vals = recoded[mask]
        if nodata is not None and lut is None:
            vals = vals[vals != int(nodata)]
        uniq, cnt = np.unique(vals, return_counts=True)
        cmap = {int(c): float(n) * px_area_sqm / divisor for c, n in zip(uniq, cnt)}
        per_dist_areas[dname] = cmap
        all_codes.update(cmap.keys())

    sorted_codes = sorted(all_codes)
    rows = []
    snapshot: Dict[str, Dict[str, float]] = {}
    for cv in sorted_codes:
        ckey = str(cv)
        row: Dict[str, Any] = {
            "code": cv,
            "label": class_labels.get(ckey, f"Code {cv}"),
            "districts": {},
            "deltas": {},
            "total": 0.0,
            "delta_total": 0.0,
        }
        tot = 0.0
        snap_d: Dict[str, float] = {}
        for dname in per_dist_areas:
            val = round(per_dist_areas[dname].get(cv, 0.0), 2)
            row["districts"][dname] = val
            snap_d[dname] = val
            tot += val
            if prev_snapshot is not None:
                prev_val = float(prev_snapshot.get(ckey, {}).get(dname, 0.0))
                row["deltas"][dname] = round(val - prev_val, 2)
        tot = round(tot, 2)
        row["total"] = tot
        snap_d["__total__"] = tot
        if prev_snapshot is not None:
            prev_tot = float(prev_snapshot.get(ckey, {}).get("__total__", 0.0))
            row["delta_total"] = round(tot - prev_tot, 2)
        snapshot[ckey] = snap_d
        rows.append(row)

    st = os.stat(raster_path)
    return {
        "updated_at": time.strftime("%H:%M:%S"),
        "raster_path": os.path.abspath(raster_path),
        "raster_name": os.path.basename(raster_path),
        "mtime": st.st_mtime,
        "size_bytes": st.st_size,
        "crs": crs_str,
        "unit": unit_label,
        "all_touched": all_touched,
        "code_col": code_col or "<Raster Pixel Value>",
        "districts": list(per_dist_areas.keys()),
        "rows": rows,
        "snapshot": snapshot,
    }
