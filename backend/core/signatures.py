"""
Ultra-fast CSV / Excel spectral signature loader, schema auto-detector,
and multi-sheet styled Excel/CSV exporter.

Fixes CropAnalysis.py limitations:
- Detects both 'Cluster' (GEE export) and 'Class' (ERDAS/Excel export) columns
- Parses numeric IDs from strings like 'Class 12' or 'C12'
- Auto-detects Area_ha / Area / Area_sqm, NDVI bands, optional VH SAR bands, and existing assignments
- Uses Polars + Calamine when available for sub-second loading, with seamless Pandas fallback
"""
from __future__ import annotations

import io
import os
import re
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

ID_CANDIDATES = ("cluster_id", "cluster", "class_id", "class", "cid", "id", "label_id")
AREA_CANDIDATES = ("area_ha", "area", "hectares", "ha", "area_sqm", "pixel_count", "count", "pixels")
ASSIGN_CANDIDATES = ("assigned_category", "crop_category", "crop_name", "category", "crop", "label")
CODE_CANDIDATES = ("crop_code", "class_code", "code")
IGNORE_EXACT = {"sr", "sr.no", "sr_no", "sno", "index", "unnamed: 0", "color_hex", "color", "source", "method", "notes"}


def _read_excel_openpyxl_direct(path: str, sheet_name: Optional[str] = None) -> pd.DataFrame:
    """Direct openpyxl reader fallback (avoids pandas 2.2+ openpyxl>=3.1.0 version gate on older envs)."""
    import openpyxl

    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        ws = wb[sheet_name] if (sheet_name and sheet_name in wb.sheetnames) else wb.active
        rows = list(ws.iter_rows(values_only=True))
    finally:
        wb.close()
    if not rows:
        return pd.DataFrame()
    headers = [str(h) if h is not None else f"col_{i}" for i, h in enumerate(rows[0])]
    data = [list(r[: len(headers)]) for r in rows[1:] if any(v is not None for v in r)]
    return pd.DataFrame(data, columns=headers)


def _read_table_fast(path: str, sheet_name: Optional[str] = None) -> pd.DataFrame:
    ext = os.path.splitext(path)[1].lower()
    if ext == ".csv":
        try:
            import polars as pl  # type: ignore

            return pl.read_csv(path, infer_schema_length=10000).to_pandas()
        except Exception:
            return pd.read_csv(path)
    if ext in (".xlsx", ".xls", ".xlsm"):
        # Try fastexcel/calamine first via polars, then pandas/openpyxl, then direct openpyxl
        try:
            import polars as pl  # type: ignore

            kwargs = {"sheet_name": sheet_name} if sheet_name else {}
            return pl.read_excel(path, engine="calamine", **kwargs).to_pandas()
        except Exception:
            pass
        try:
            return pd.read_excel(path, sheet_name=sheet_name or 0, engine="openpyxl")
        except Exception:
            return _read_excel_openpyxl_direct(path, sheet_name=sheet_name)
    raise ValueError(f"Unsupported file format: {ext}. Please upload .csv or .xlsx.")


def list_excel_sheets(path: str) -> List[str]:
    ext = os.path.splitext(path)[1].lower()
    if ext not in (".xlsx", ".xls", ".xlsm"):
        return []
    import openpyxl

    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        return list(wb.sheetnames)
    finally:
        wb.close()


def parse_cluster_id(value: Any, fallback: int) -> int:
    if pd.isna(value):
        return fallback
    if isinstance(value, (int, np.integer)):
        return int(value)
    if isinstance(value, (float, np.floating)) and np.isfinite(value) and float(value).is_integer():
        return int(value)
    digits = re.findall(r"-?\d+", str(value))
    if digits:
        return int(digits[-1])
    return fallback


def _is_vh_col(col: str) -> bool:
    low = col.lower()
    return bool(re.search(r"(^|[_\-\s])vh([_\-\s\d]|$)", low))


def _is_numeric_col(series: pd.Series) -> bool:
    if pd.api.types.is_numeric_dtype(series):
        return True
    coerced = pd.to_numeric(series, errors="coerce")
    return coerced.notna().sum() >= max(1, int(0.7 * len(series)))


def detect_schema(df: pd.DataFrame) -> Dict[str, Any]:
    """Auto-detect ID, Area, NDVI, VH, and existing label columns."""
    cols = list(df.columns)
    lower_map = {c.lower().strip(): c for c in cols}

    id_col = next((lower_map[k] for k in ID_CANDIDATES if k in lower_map), None)
    if not id_col:
        id_col = next((c for c in cols if "cluster" in c.lower() or "class" in c.lower()), cols[0] if cols else None)

    area_col = next((lower_map[k] for k in AREA_CANDIDATES if k in lower_map), None)
    if not area_col:
        area_col = next((c for c in cols if "area" in c.lower() or "hectare" in c.lower()), None)

    assign_col = next((lower_map[k] for k in ASSIGN_CANDIDATES if k in lower_map), None)
    code_col = next((lower_map[k] for k in CODE_CANDIDATES if k in lower_map), None)

    reserved = {c for c in (id_col, area_col, assign_col, code_col) if c}
    sig_cols = [
        c
        for c in cols
        if c not in reserved and c.lower().strip() not in IGNORE_EXACT and _is_numeric_col(df[c])
    ]

    vh_cols = [c for c in sig_cols if _is_vh_col(c)]
    ndvi_cols = [c for c in sig_cols if c not in vh_cols]

    # Detect NDVI scale (scaled 0..255 vs unscaled -1..1)
    is_scaled = False
    if ndvi_cols:
        sample_vals = df[ndvi_cols].apply(pd.to_numeric, errors="coerce").to_numpy(dtype=np.float64)
        finite = sample_vals[np.isfinite(sample_vals)]
        if finite.size > 0 and float(np.nanpercentile(finite, 95)) > 1.5:
            is_scaled = True

    return {
        "all_columns": cols,
        "row_count": int(len(df)),
        "id_col": id_col,
        "area_col": area_col,
        "assign_col": assign_col,
        "code_col": code_col,
        "ndvi_cols": ndvi_cols,
        "vh_cols": vh_cols,
        "is_scaled_ndvi": is_scaled,
        "area_unit_hint": "sqm" if (area_col and "sqm" in area_col.lower()) else "ha",
    }


def load_signatures(
    path: str,
    sheet_name: Optional[str] = None,
    id_col: Optional[str] = None,
    area_col: Optional[str] = None,
    ndvi_cols: Optional[List[str]] = None,
    vh_cols: Optional[List[str]] = None,
    assign_col: Optional[str] = None,
    code_col: Optional[str] = None,
) -> Dict[str, Any]:
    """Load CSV/Excel signatures into normalized JSON-ready dict for Step 2 UI."""
    df = _read_table_fast(path, sheet_name=sheet_name)
    schema = detect_schema(df)

    id_col = id_col or schema["id_col"]
    area_col = area_col if area_col is not None else schema["area_col"]
    if area_col == "":
        area_col = None
    ndvi_cols = ndvi_cols if ndvi_cols is not None else schema["ndvi_cols"]
    vh_cols = vh_cols if vh_cols is not None else schema["vh_cols"]
    assign_col = assign_col if assign_col is not None else schema["assign_col"]
    code_col = code_col if code_col is not None else schema["code_col"]

    if not id_col or id_col not in df.columns:
        raise ValueError("Could not find a Cluster/Class ID column. Please select one manually.")

    is_sqm = bool(area_col and "sqm" in area_col.lower())

    clusters: List[int] = []
    ndvi_profiles: Dict[str, List[Optional[float]]] = {}
    vh_profiles: Dict[str, List[Optional[float]]] = {}
    areas: Dict[str, float] = {}
    existing_assignments: Dict[str, Any] = {}

    ndvi_num = df[ndvi_cols].apply(pd.to_numeric, errors="coerce") if ndvi_cols else pd.DataFrame()
    vh_num = df[vh_cols].apply(pd.to_numeric, errors="coerce") if vh_cols else pd.DataFrame()

    # Detect scale from actually selected NDVI cols
    is_scaled = False
    if ndvi_cols:
        arr = ndvi_num.to_numpy(dtype=np.float64)
        fin = arr[np.isfinite(arr)]
        if fin.size > 0 and float(np.nanpercentile(fin, 95)) > 1.5:
            is_scaled = True

    seen_ids = set()
    for i in range(len(df)):
        raw_id = df.iloc[i][id_col]
        cid = parse_cluster_id(raw_id, fallback=i)
        if cid in seen_ids:
            continue
        seen_ids.add(cid)
        key = str(cid)
        clusters.append(cid)

        if ndvi_cols:
            vals = ndvi_num.iloc[i].tolist()
            ndvi_profiles[key] = [round(float(v), 5) if pd.notna(v) else None for v in vals]
        else:
            ndvi_profiles[key] = []

        if vh_cols:
            vvals = vh_num.iloc[i].tolist()
            vh_profiles[key] = [round(float(v), 4) if pd.notna(v) else None for v in vvals]

        if area_col and area_col in df.columns:
            av = pd.to_numeric(df.iloc[i][area_col], errors="coerce")
            area_ha = float(av) / 10000.0 if (pd.notna(av) and is_sqm) else (float(av) if pd.notna(av) else 0.0)
            areas[key] = round(area_ha, 3)
        else:
            areas[key] = 0.0

        if assign_col and assign_col in df.columns:
            lbl = df.iloc[i][assign_col]
            code = df.iloc[i][code_col] if (code_col and code_col in df.columns) else None
            if pd.notna(lbl) and str(lbl).strip():
                existing_assignments[key] = {
                    "label": str(lbl).strip(),
                    "code": int(pd.to_numeric(code, errors="coerce")) if (code is not None and pd.notna(pd.to_numeric(code, errors="coerce"))) else None,
                }

    clusters_sorted = sorted(clusters)
    schema_out = {
        **schema,
        "id_col": id_col,
        "area_col": area_col,
        "ndvi_cols": ndvi_cols,
        "vh_cols": vh_cols,
        "assign_col": assign_col,
        "code_col": code_col,
        "is_scaled_ndvi": is_scaled,
        "sheets": list_excel_sheets(path),
    }

    return {
        "schema": schema_out,
        "clusters": clusters_sorted,
        "ndvi_bands": ndvi_cols,
        "vh_bands": vh_cols,
        "ndvi_profiles": ndvi_profiles,
        "vh_profiles": vh_profiles,
        "areas": areas,
        "total_area_ha": round(sum(areas.values()), 2),
        "existing_assignments": existing_assignments,
    }


def build_export_dataframe(
    clusters: List[int],
    assignments: Dict[str, int],
    crop_classes: List[Dict[str, Any]],
    ndvi_bands: List[str],
    ndvi_profiles: Dict[str, List[Optional[float]]],
    vh_bands: List[str],
    vh_profiles: Dict[str, List[Optional[float]]],
    areas: Dict[str, float],
    methods: Optional[Dict[str, str]] = None,
) -> Tuple[pd.DataFrame, pd.DataFrame]:
    """Build (mapping_with_signatures_df, area_summary_df) for CSV / Excel export."""
    class_map = {int(c["code"]): c for c in crop_classes}
    methods = methods or {}

    rows = []
    for cid in sorted(int(c) for c in clusters):
        key = str(cid)
        code = int(assignments.get(key, 0))
        cinfo = class_map.get(code, {"code": code, "name": f"Class {code}", "color": "#888888"})
        row: Dict[str, Any] = {
            "Cluster_ID": cid,
            "Crop_Code": code,
            "Crop_Category": cinfo["name"],
            "Assigned_Category": f"{code}: {cinfo['name']}",
            "Color_Hex": cinfo.get("color", "#888888"),
            "Area_ha": round(float(areas.get(key, 0.0)), 3),
            "Method": methods.get(key, "manual"),
        }
        nvals = ndvi_profiles.get(key, [])
        for i, b in enumerate(ndvi_bands):
            row[b] = nvals[i] if i < len(nvals) else None
        vvals = vh_profiles.get(key, [])
        for i, b in enumerate(vh_bands):
            row[b] = vvals[i] if i < len(vvals) else None
        rows.append(row)

    main_df = pd.DataFrame(rows)
    if main_df.empty:
        return main_df, pd.DataFrame(columns=["Crop_Code", "Crop_Category", "Color_Hex", "Cluster_Count", "Area_ha", "Percent"])

    total_ha = float(main_df["Area_ha"].sum())
    summary_df = (
        main_df.groupby(["Crop_Code", "Crop_Category", "Color_Hex"], as_index=False)
        .agg(Cluster_Count=("Cluster_ID", "count"), Area_ha=("Area_ha", "sum"))
        .sort_values("Crop_Code")
    )
    summary_df["Area_ha"] = summary_df["Area_ha"].round(2)
    summary_df["Percent"] = (
        (summary_df["Area_ha"] / total_ha * 100.0).round(2) if total_ha > 0 else 0.0
    )
    return main_df, summary_df


def _write_sheet_openpyxl(ws, df: pd.DataFrame, header_fill, header_font) -> None:
    cols = list(df.columns)
    ws.append(cols)
    for cell in ws[1]:
        cell.fill = header_fill
        cell.font = header_font
    for row in df.itertuples(index=False, name=None):
        ws.append([None if (isinstance(v, float) and np.isnan(v)) else v for v in row])
    ws.freeze_panes = "A2"


def export_excel_bytes(main_df: pd.DataFrame, summary_df: pd.DataFrame) -> bytes:
    """Create a styled multi-sheet Excel workbook (Mapping, Crop_Area_Summary, Full_Signatures)."""
    import openpyxl
    from openpyxl.styles import Font, PatternFill

    buf = io.BytesIO()
    mapping_cols = ["Cluster_ID", "Crop_Code", "Crop_Category", "Assigned_Category", "Color_Hex", "Area_ha", "Method"]
    map_df = main_df[[c for c in mapping_cols if c in main_df.columns]]

    wb = openpyxl.Workbook()
    header_fill = PatternFill(start_color="1E293B", end_color="1E293B", fill_type="solid")
    header_font = Font(color="FFFFFF", bold=True)

    ws1 = wb.active
    ws1.title = "Crop_Area_Summary"
    _write_sheet_openpyxl(ws1, summary_df, header_fill, header_font)

    ws2 = wb.create_sheet("Cluster_Mapping")
    _write_sheet_openpyxl(ws2, map_df, header_fill, header_font)

    ws3 = wb.create_sheet("Signatures_Labeled")
    _write_sheet_openpyxl(ws3, main_df, header_fill, header_font)

    wb.save(buf)
    return buf.getvalue()
