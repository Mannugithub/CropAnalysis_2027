"""
AOI / Boundary utilities adapted from sample_KAGGLE_GPU_CODE.ipynb:
- Supports .geojson, .json, .gpkg, .shp, and zipped shapefiles (.zip)
- Case-insensitive state & multi-district selection (comma-separated or list)
- Dynamic UTM zone detection (utm_zone_label) with neighbor fallback
"""
from __future__ import annotations

import os
import tempfile
import zipfile
from typing import Any, Dict, List, Optional, Tuple

from backend.core.compute import apply_gdal_env


def _require_geopandas():
    try:
        import geopandas as gpd  # type: ignore

        return gpd
    except ImportError as exc:
        raise ImportError(
            "geopandas is required for vector AOI processing. Install with: pip install geopandas shapely pyproj"
        ) from exc


def utm_zone_label(lon: float, lat: float) -> str:
    """Return UTM zone label such as '44N' or '43N'."""
    zone = int((lon + 180.0) // 6.0) + 1
    zone = max(1, min(60, zone))
    return f"{zone}{'N' if lat >= 0 else 'S'}"


def utm_epsg(lon: float, lat: float) -> int:
    """Return EPSG code for WGS84 UTM zone containing (lon, lat)."""
    zone = int((lon + 180.0) // 6.0) + 1
    zone = max(1, min(60, zone))
    return (32600 if lat >= 0 else 32700) + zone


def resolve_vector_path(path: str) -> str:
    """If path is a .zip containing a .shp, extract to temp folder and return .shp path."""
    if not path.lower().endswith(".zip"):
        return path
    extract_dir = tempfile.mkdtemp(prefix="aoi_shp_")
    with zipfile.ZipFile(path, "r") as zf:
        zf.extractall(extract_dir)
    for root, _, files in os.walk(extract_dir):
        for fname in files:
            if fname.lower().endswith(".shp"):
                return os.path.join(root, fname)
    for root, _, files in os.walk(extract_dir):
        for fname in files:
            if fname.lower().endswith((".geojson", ".json", ".gpkg")):
                return os.path.join(root, fname)
    raise ValueError("Uploaded ZIP does not contain a .shp, .gpkg, or .geojson file.")


def inspect_vector_file(path: str) -> Dict[str, Any]:
    """Return feature count, CRS, columns, and sample unique values for UI dropdowns."""
    gpd = _require_geopandas()
    apply_gdal_env()
    vec_path = resolve_vector_path(path)
    gdf = gpd.read_file(vec_path)
    if gdf.crs is None:
        gdf = gdf.set_crs(4326)
    cols = [c for c in gdf.columns if c != "geometry"]

    # Guess state/district columns
    state_guess = next(
        (c for c in cols if c.lower() in ("st_name", "state", "state_name", "stname")),
        None,
    )
    dist_guess = next(
        (c for c in cols if c.lower() in ("dt_name", "district", "dist_name", "dtname", "name")),
        None,
    )

    unique_map: Dict[str, List[str]] = {}
    for c in cols:
        if c in (state_guess, dist_guess) or gdf[c].nunique(dropna=True) <= 200:
            vals = sorted(gdf[c].dropna().astype(str).unique().tolist())
            unique_map[c] = vals[:200]

    gdf_wgs = gdf.to_crs(4326)
    bounds = [round(float(x), 5) for x in gdf_wgs.total_bounds]
    centroid = gdf_wgs.geometry.unary_union.centroid
    return {
        "resolved_path": vec_path,
        "feature_count": int(len(gdf)),
        "crs": str(gdf.crs),
        "bounds_wgs84": bounds,
        "suggested_epsg": f"EPSG:{utm_epsg(centroid.x, centroid.y)}",
        "utm_zone": utm_zone_label(centroid.x, centroid.y),
        "columns": cols,
        "state_guess": state_guess,
        "district_guess": dist_guess,
        "unique_values": unique_map,
    }


def load_district(
    vec_path: str,
    state: Optional[str] = None,
    district: Optional[Any] = None,
    state_field: str = "st_name",
    dist_field: str = "dt_name",
    log_fn=None,
):
    """
    Load AOI GeoDataFrame in EPSG:4326 with case-insensitive state & district filtering.
    Adapted directly from sample_KAGGLE_GPU_CODE.ipynb.
    """
    gpd = _require_geopandas()
    resolved = resolve_vector_path(vec_path)
    gdf = gpd.read_file(resolved)
    cols = {c.lower(): c for c in gdf.columns}

    sel = gdf
    norm = lambda s: s.astype(str).str.strip().str.lower()

    if state and state.strip() and state_field.lower() in cols:
        scol = cols[state_field.lower()]
        sel_state = sel[norm(sel[scol]) == state.strip().lower()]
        if sel_state.empty:
            avail = sorted(sel[scol].dropna().astype(str).unique().tolist())[:25]
            raise ValueError(f"State '{state}' not found in '{scol}'. Sample: {avail}")
        sel = sel_state

    if district:
        if isinstance(district, str):
            targets = [d.strip().lower() for d in district.split(",") if d.strip()]
        else:
            targets = [str(d).strip().lower() for d in district if str(d).strip()]
        if targets and dist_field.lower() in cols:
            dcol = cols[dist_field.lower()]
            sel_dist = sel[norm(sel[dcol]).isin(targets)]
            if sel_dist.empty:
                avail = sorted(sel[dcol].dropna().astype(str).unique().tolist())[:25]
                raise ValueError(f"District(s) {targets} not found in '{dcol}'. Sample: {avail}")
            sel = sel_dist
    elif state and log_fn:
        log_fn(f"No district filter set -> using all {len(sel)} feature(s) in {state}")

    if sel.crs is None:
        sel = sel.set_crs(4326)
    sel = sel.to_crs(4326)
    if log_fn:
        log_fn(f"Selected {len(sel)} AOI feature(s).")
    return sel


def union_geom(gdf):
    """Shapely 2.x/1.x compatible union helper."""
    if hasattr(gdf.geometry, "union_all"):
        return gdf.geometry.union_all()
    return gdf.geometry.unary_union


def aoi_from_geojson(geojson_obj: Dict[str, Any]):
    """Convert raw GeoJSON dict (Feature, FeatureCollection, or Geometry) into EPSG:4326 GeoDataFrame."""
    gpd = _require_geopandas()
    from shapely.geometry import shape

    gtype = geojson_obj.get("type")
    if gtype == "FeatureCollection":
        geoms = [shape(f["geometry"]) for f in geojson_obj["features"] if f.get("geometry")]
    elif gtype == "Feature":
        geoms = [shape(geojson_obj["geometry"])]
    else:
        geoms = [shape(geojson_obj)]
    return gpd.GeoDataFrame(geometry=geoms, crs="EPSG:4326")
