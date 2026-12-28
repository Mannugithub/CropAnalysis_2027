"""
Step 1 Open-Source STAC Pipeline (replaces GEE code_unsup_code_HR.js):
- Queries AWS Earth Search STAC (sentinel-2-l2a) or Planetary Computer (sentinel-2-l2a + optional S1 RTC VH)
- Cloud/shadow masking via SCL band (keeps vegetation, bare soil, water, snow? -> keeps 4, 5, 6, 7)
- Builds per-fortnight greenest-pixel NDVI mosaic (matching GEE qualityMosaic('NDVI'))
- Optional Sentinel-1 VH dB fortnightly median composite
- Optional agriculture mask (none / uploaded GeoTIFF / fast ESA WorldCover 2021 cropland)
- Fast unsupervised clustering (150 or 200 clusters) with GPU CuPy assignment fast-path
  or CPU MiniBatchKMeans fallback
- Connected-pixel noise cleanup (matching GEE connectedPixelCount > min_connected_pixels)
- Streaming per-cluster spectral signature CSV + XLSX export with true Area_ha
"""
from __future__ import annotations

import math
import os
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

from backend.core.aoi import union_geom, utm_epsg
from backend.core.compute import (
    BLOCK,
    GDAL_ENV,
    HAS_CUPY,
    ProgressTracker,
    cp,
    detect_gpu,
)
from backend.core.crop_mask import build_fast_worldcover_crop_mask
from backend.core.presets import build_fortnights

AWS_STAC_URL = "https://earth-search.aws.element84.com/v1"
PC_STAC_URL = "https://planetarycomputer.microsoft.com/api/stac/v1"

# Sentinel-2 L2A SCL valid surface classes (4=veg, 5=bare soil, 6=water, 7=unclassified, 11=snow kept out)
SCL_VALID_CLASSES = np.array([4, 5, 6, 7], dtype=np.uint8)
NODATA_CLUSTER = 65535


def _assign_centroids_fast(pixels: np.ndarray, centers: np.ndarray, use_gpu: bool) -> np.ndarray:
    """Fast Euclidean nearest-centroid assignment (GPU via CuPy if available, else chunked NumPy)."""
    if use_gpu and HAS_CUPY and cp is not None:
        pg = cp.asarray(pixels, dtype=cp.float32)
        cg = cp.asarray(centers, dtype=cp.float32)
        # ||p - c||^2 = ||p||^2 + ||c||^2 - 2 p.c^T
        p_norm = cp.sum(pg * pg, axis=1, keepdims=True)
        c_norm = cp.sum(cg * cg, axis=1)
        dists = p_norm + c_norm[None, :] - 2.0 * (pg @ cg.T)
        return cp.asnumpy(cp.argmin(dists, axis=1)).astype(np.uint16)

    c_norm = np.sum(centers * centers, axis=1)
    p_norm = np.sum(pixels * pixels, axis=1, keepdims=True)
    dists = p_norm + c_norm[None, :] - 2.0 * (pixels @ centers.T)
    return np.argmin(dists, axis=1).astype(np.uint16)


def _sieve_connected_pixels(cluster_img: np.ndarray, min_pixels: int, nodata: int = NODATA_CLUSTER) -> np.ndarray:
    """Remove small isolated cluster patches (equivalent to GEE connectedPixelCount > threshold)."""
    if min_pixels <= 1:
        return cluster_img
    try:
        from rasterio.features import sieve

        valid_mask = cluster_img != nodata
        # sieve works on int32/uint8/int16
        arr32 = np.where(valid_mask, cluster_img.astype(np.int32), -1)
        sieved = sieve(arr32, size=int(min_pixels), connectivity=8, mask=valid_mask)
        return np.where(valid_mask, sieved.astype(np.uint16), nodata)
    except Exception:
        # SciPy fallback if rasterio sieve unavailable
        from scipy.ndimage import label

        out = cluster_img.copy()
        valid = out != nodata
        labeled, num = label(valid)
        if num > 0:
            sizes = np.bincount(labeled.ravel())
            keep = sizes >= min_pixels
            keep[0] = False
            out[~keep[labeled]] = nodata
        return out


def _open_stac_catalog(source: str):
    import pystac_client

    if source == "planetary_computer":
        import planetary_computer

        return pystac_client.Client.open(PC_STAC_URL, modifier=planetary_computer.sign_inplace)
    return pystac_client.Client.open(AWS_STAC_URL)


def _read_warped_band(href: str, dst_transform, dst_crs: str, dst_shape: Tuple[int, int], resampling_name: str = "bilinear"):
    import rasterio
    from rasterio.warp import Resampling, reproject

    resampling = getattr(Resampling, resampling_name, Resampling.bilinear)
    dst = np.full(dst_shape, np.nan, dtype=np.float32)
    with rasterio.open(href) as src:
        reproject(
            source=rasterio.band(src, 1),
            destination=dst,
            src_transform=src.transform,
            src_crs=src.crs,
            dst_transform=dst_transform,
            dst_crs=dst_crs,
            dst_nodata=np.nan,
            resampling=resampling,
        )
    return dst


def _composite_s2_fortnight(
    catalog,
    geom_wgs_dict: Dict[str, Any],
    start: str,
    end: str,
    cloud_cover: int,
    dst_transform,
    dst_crs: str,
    dst_shape: Tuple[int, int],
    source: str,
) -> Tuple[np.ndarray, int]:
    """Build greenest-pixel NDVI mosaic (max NDVI over cloud-masked S2 L2A scenes)."""
    search = catalog.search(
        collections=["sentinel-2-l2a"],
        intersects=geom_wgs_dict,
        datetime=f"{start}/{end}",
        query={"eo:cloud_cover": {"lt": cloud_cover}},
        max_items=25,
    )
    items = list(search.items())
    if not items:
        return np.full(dst_shape, np.nan, dtype=np.float32), 0

    best_ndvi = np.full(dst_shape, np.nan, dtype=np.float32)
    nir_key = "B08" if source == "planetary_computer" else "nir"
    red_key = "B04" if source == "planetary_computer" else "red"
    scl_key = "SCL" if source == "planetary_computer" else "scl"

    used = 0
    for item in items:
        assets = item.assets
        if nir_key not in assets or red_key not in assets:
            continue
        nir = _read_warped_band(assets[nir_key].href, dst_transform, dst_crs, dst_shape, "bilinear")
        red = _read_warped_band(assets[red_key].href, dst_transform, dst_crs, dst_shape, "bilinear")
        denom = nir + red
        with np.errstate(divide="ignore", invalid="ignore"):
            ndvi = np.where(denom > 0, (nir - red) / denom, np.nan)
        ndvi = np.where((ndvi >= -1.0) & (ndvi <= 1.0), ndvi, np.nan)

        if scl_key in assets:
            scl = _read_warped_band(assets[scl_key].href, dst_transform, dst_crs, dst_shape, "nearest")
            valid_scl = np.isin(np.nan_to_num(scl, nan=0).astype(np.uint8), SCL_VALID_CLASSES)
            ndvi = np.where(valid_scl, ndvi, np.nan)

        better = np.isnan(best_ndvi) & ~np.isnan(ndvi)
        replace = (~np.isnan(best_ndvi)) & (~np.isnan(ndvi)) & (ndvi > best_ndvi)
        best_ndvi = np.where(better | replace, ndvi, best_ndvi)
        used += 1

    return best_ndvi, used


def _composite_s1_vh_fortnight(
    geom_wgs_dict: Dict[str, Any],
    start: str,
    end: str,
    dst_transform,
    dst_crs: str,
    dst_shape: Tuple[int, int],
) -> Tuple[np.ndarray, int]:
    """Optional Sentinel-1 RTC VH median composite (dB) via Microsoft Planetary Computer."""
    import pystac_client

    try:
        import planetary_computer

        pc_cat = pystac_client.Client.open(PC_STAC_URL, modifier=planetary_computer.sign_inplace)
    except Exception:
        return np.full(dst_shape, np.nan, dtype=np.float32), 0

    search = pc_cat.search(
        collections=["sentinel-1-rtc"],
        intersects=geom_wgs_dict,
        datetime=f"{start}/{end}",
        max_items=15,
    )
    items = list(search.items())
    stack = []
    for item in items:
        if "vh" not in item.assets:
            continue
        arr = _read_warped_band(item.assets["vh"].href, dst_transform, dst_crs, dst_shape, "bilinear")
        with np.errstate(divide="ignore", invalid="ignore"):
            db = np.where(arr > 0, 10.0 * np.log10(arr), np.nan)
        stack.append(db)
    if not stack:
        return np.full(dst_shape, np.nan, dtype=np.float32), 0
    return np.nanmedian(np.stack(stack, axis=0), axis=0).astype(np.float32), len(stack)


def _compute_phenology_group(ndvi_stack: np.ndarray, labels: List[str], valid_mask: np.ndarray) -> np.ndarray:
    """
    Port of Section 8 of GEE code_unsup_code_HR.js (Dec2 cutoff phenology hint):
    1=Mustard, 2=Wheat Climb, 3=Low/Late, 4=Other, 255=NoData
    """
    low_map = {l.lower(): i for i, l in enumerate(labels)}
    required = ["nov1", "nov2", "dec1", "dec2"]
    if not all(r in low_map for r in required):
        return np.full(valid_mask.shape, 255, dtype=np.uint8)

    nov1 = ndvi_stack[low_map["nov1"]]
    nov2 = ndvi_stack[low_map["nov2"]]
    dec1 = ndvi_stack[low_map["dec1"]]
    dec2 = ndvi_stack[low_map["dec2"]]

    max_dec = np.fmax(dec1, dec2)
    early_mustard = (nov1 >= 0.35) & (dec1 >= 0.50) & (dec2 <= dec1 + 0.03)
    late_mustard = (nov1 < 0.35) & (dec2 >= 0.55) & ((dec2 - nov2) >= 0.22)
    mustard = early_mustard | late_mustard
    wheat_climb = (dec2 > dec1) & (dec2 >= 0.35) & (~mustard)
    low_or_late = max_dec < 0.30

    grp = np.full(valid_mask.shape, 4, dtype=np.uint8)
    grp[low_or_late] = 3
    grp[wheat_climb] = 2
    grp[mustard] = 1
    grp[~valid_mask] = 255
    return grp


def _smooth_stack_edge_preserving(stack: np.ndarray, valid_mask: np.ndarray, size: int = 3) -> np.ndarray:
    """
    NaN-safe 3x3 median filter per band before K-Means clustering.
    Smooths intra-field salt-and-pepper noise while keeping sharp farm bunds/roads intact.
    """
    from scipy.ndimage import median_filter

    out = stack.copy()
    for bi in range(out.shape[0]):
        band = out[bi]
        fin = np.isfinite(band) & valid_mask
        if not fin.any():
            continue
        fill_val = float(np.nanmedian(band[fin]))
        filled = np.where(fin, band, fill_val).astype(np.float32)
        smoothed = median_filter(filled, size=size, mode="nearest")
        out[bi] = np.where(fin, smoothed, np.nan)
    return out


def _sort_clusters_by_ndvi(
    cluster_img: np.ndarray,
    ndvi_stack: np.ndarray,
    k: int,
    nodata: int = NODATA_CLUSTER,
) -> np.ndarray:
    """
    Renumber cluster IDs 0..k-1 strictly from lowest -> highest mean NDVI.
    Makes raw Cluster GeoTIFFs visually coherent (similar crops share similar shades)
    and groups similar clusters together in Step 2 batches!
    """
    valid = cluster_img != nodata
    if not valid.any():
        return cluster_img
    flat_c = cluster_img[valid].astype(np.int64)
    mean_ndvi_px = np.nanmean(ndvi_stack[:, valid], axis=0)
    ok = np.isfinite(mean_ndvi_px)
    sums = np.bincount(flat_c[ok], weights=mean_ndvi_px[ok].astype(np.float64), minlength=k)
    cnts = np.bincount(flat_c[ok], minlength=k)
    cluster_means = np.where(cnts > 0, sums / np.maximum(cnts, 1), np.inf)

    # Sort ascending; empty clusters go to the end
    order = np.argsort(cluster_means, kind="stable")
    lut = np.full(k, nodata, dtype=np.uint16)
    new_id = 0
    for old_id in order:
        if cnts[old_id] > 0:
            lut[int(old_id)] = new_id
            new_id += 1

    out = cluster_img.copy()
    out[valid] = lut[flat_c]
    return out


def run_stac_unsupervised_pipeline(
    aoi_wgs,
    out_dir: str,
    prefix: str = "AOI_Unsup",
    stac_source: str = "earth_search",
    season: str = "rabi_dec",
    year: int = 2026,
    custom_fortnights: Optional[List[Dict[str, str]]] = None,
    resolution_m: int = 10,
    target_epsg: Optional[str] = None,
    cloud_cover: int = 35,
    include_s1_vh: bool = False,
    agri_mask_mode: str = "worldcover",  # 'none' | 'worldcover' | 'upload'
    agri_mask_path: Optional[str] = None,
    n_clusters: int = 150,
    num_sample_pixels: int = 50000,
    min_connected_pixels: int = 25,
    smooth_spatial: bool = True,
    sort_by_ndvi: bool = True,
    save_ndvi_stack: bool = True,
    tracker: Optional[ProgressTracker] = None,
) -> Dict[str, Any]:
    """Full end-to-end open-source STAC -> mosaic -> mask -> KMeans(150/200) -> sieve -> CSV/XLSX."""
    import rasterio
    from rasterio.features import geometry_mask
    from rasterio.transform import Affine
    from rasterio.warp import Resampling, reproject
    from shapely.geometry import mapping
    from sklearn.cluster import MiniBatchKMeans

    os.makedirs(out_dir, exist_ok=True)
    fortnights = custom_fortnights or build_fortnights(season, year)
    labels = [f["label"] for f in fortnights]

    gpu_info = detect_gpu()
    use_gpu_cupy = bool(gpu_info["has_cupy"])

    geom_wgs = union_geom(aoi_wgs)
    c = geom_wgs.centroid
    crs = target_epsg or f"EPSG:{utm_epsg(c.x, c.y)}"
    aoi_utm = aoi_wgs.to_crs(crs)
    geom_utm = union_geom(aoi_utm)
    minx, miny, maxx, maxy = geom_utm.bounds
    res = float(resolution_m)
    W = max(1, int(math.ceil((maxx - minx) / res)))
    H = max(1, int(math.ceil((maxy - miny) / res)))
    transform = Affine(res, 0.0, minx, 0.0, -res, maxy)
    geom_wgs_dict = mapping(geom_wgs)

    if tracker:
        tracker.log(
            f"Grid: {W}x{H} px @ {res:g}m ({crs}) | Clusters={n_clusters} | Device={gpu_info['device_name']}"
        )

    with rasterio.Env(**GDAL_ENV):
        if tracker:
            tracker.start("stac", f"Querying STAC ({stac_source}) for {len(fortnights)} fortnights")
        catalog = _open_stac_catalog(stac_source)

        ndvi_bands: List[np.ndarray] = []
        vh_bands: List[np.ndarray] = []
        scene_counts: Dict[str, int] = {}

        for idx, fn in enumerate(fortnights):
            ndvi_arr, count_s2 = _composite_s2_fortnight(
                catalog=catalog,
                geom_wgs_dict=geom_wgs_dict,
                start=fn["start"],
                end=fn["end"],
                cloud_cover=cloud_cover,
                dst_transform=transform,
                dst_crs=crs,
                dst_shape=(H, W),
                source=stac_source,
            )
            ndvi_bands.append(ndvi_arr)
            scene_counts[fn["label"]] = count_s2

            if include_s1_vh:
                vh_arr, count_s1 = _composite_s1_vh_fortnight(
                    geom_wgs_dict=geom_wgs_dict,
                    start=fn["start"],
                    end=fn["end"],
                    dst_transform=transform,
                    dst_crs=crs,
                    dst_shape=(H, W),
                )
                vh_bands.append(vh_arr)
                scene_counts[f"VH_{fn['label']}"] = count_s1

            if tracker:
                tracker.update((idx + 1) / len(fortnights), f"{fn['label']}: {count_s2} S2 scene(s)", force=True)

        # Build AOI + agriculture mask
        if tracker:
            tracker.start("mask", f"Applying mask mode: {agri_mask_mode}")
        aoi_mask = geometry_mask([geom_utm], out_shape=(H, W), transform=transform, invert=True)
        if agri_mask_mode == "worldcover":
            crop_mask = build_fast_worldcover_crop_mask(aoi_wgs, transform, crs, (H, W), tracker=tracker)
            valid_mask = aoi_mask & (crop_mask == 1)
        elif agri_mask_mode == "upload" and agri_mask_path and os.path.exists(agri_mask_path):
            m_arr = np.zeros((H, W), dtype=np.uint8)
            with rasterio.open(agri_mask_path) as msrc:
                reproject(
                    source=rasterio.band(msrc, 1),
                    destination=m_arr,
                    src_transform=msrc.transform,
                    src_crs=msrc.crs,
                    dst_transform=transform,
                    dst_crs=crs,
                    resampling=Resampling.nearest,
                )
            valid_mask = aoi_mask & (m_arr == 1)
        else:
            valid_mask = aoi_mask

        ndvi_stack = np.stack(ndvi_bands, axis=0)  # (T, H, W)
        has_valid_ndvi = np.isfinite(ndvi_stack).any(axis=0)
        valid_mask = valid_mask & has_valid_ndvi
        if int(valid_mask.sum()) == 0:
            raise RuntimeError("No valid cloud-free pixels found inside the AOI/mask for the selected dates.")

        feature_names = [f"{l}_mean" for l in labels]
        feature_stack = ndvi_stack
        if include_s1_vh and vh_bands:
            vh_stack = np.stack(vh_bands, axis=0)
            feature_stack = np.concatenate([ndvi_stack, vh_stack], axis=0)
            feature_names = feature_names + [f"VH_{l}_mean" for l in labels]

        n_feat = feature_stack.shape[0]

        # Keep raw un-smoothed stack for scientifically pure CSV/XLSX spectral signatures;
        # use edge-preserving 3x3 median smoothed stack ONLY for cleaner farm-based clustering.
        cluster_input_stack = (
            _smooth_stack_edge_preserving(feature_stack, valid_mask, size=3)
            if smooth_spatial
            else feature_stack
        )
        if smooth_spatial and tracker:
            tracker.log("Applied 3x3 edge-preserving median filter prior to K-Means")

        # Clustering
        if tracker:
            tracker.start("cluster", f"Fitting {n_clusters} clusters on up to {num_sample_pixels:,} pixels")
        ys, xs = np.nonzero(valid_mask)
        n_valid = len(ys)
        rng = np.random.default_rng(42)
        n_samp = min(num_sample_pixels, n_valid)
        sel = rng.choice(n_valid, size=n_samp, replace=False) if n_valid > n_samp else np.arange(n_valid)

        sample_raw = cluster_input_stack[:, ys[sel], xs[sel]].T.astype(np.float32)
        col_medians = np.nanmedian(sample_raw, axis=0)
        col_medians = np.where(np.isfinite(col_medians), col_medians, 0.0).astype(np.float32)
        # Impute NaNs with band median before KMeans
        nan_mask = ~np.isfinite(sample_raw)
        if nan_mask.any():
            sample_raw[nan_mask] = np.take(col_medians, np.where(nan_mask)[1])

        # Standardize if mixing NDVI + VH so dB scale doesn't dominate
        if include_s1_vh and vh_bands:
            feat_mean = sample_raw.mean(axis=0)
            feat_std = np.where(sample_raw.std(axis=0) > 1e-6, sample_raw.std(axis=0), 1.0)
            sample_scaled = (sample_raw - feat_mean) / feat_std
        else:
            feat_mean = np.zeros(n_feat, dtype=np.float32)
            feat_std = np.ones(n_feat, dtype=np.float32)
            sample_scaled = sample_raw

        k = min(int(n_clusters), max(2, len(sample_scaled)))
        kmeans = MiniBatchKMeans(n_clusters=k, batch_size=min(10000, len(sample_scaled)), max_iter=50, random_state=42, n_init=3)
        kmeans.fit(sample_scaled)
        centers_scaled = kmeans.cluster_centers_.astype(np.float32)

        # Windowed block prediction (GPU CuPy fast-path or CPU NumPy)
        cluster_img = np.full((H, W), NODATA_CLUSTER, dtype=np.uint16)
        for r0 in range(0, H, BLOCK):
            r1 = min(r0 + BLOCK, H)
            m = valid_mask[r0:r1]
            if m.any():
                pix = cluster_input_stack[:, r0:r1, :][:, m].T.astype(np.float32)
                nans = ~np.isfinite(pix)
                if nans.any():
                    pix[nans] = np.take(col_medians, np.where(nans)[1])
                pix_s = (pix - feat_mean) / feat_std
                lbl = _assign_centroids_fast(pix_s, centers_scaled, use_gpu=use_gpu_cupy)
                block_out = cluster_img[r0:r1]
                block_out[m] = lbl
            if tracker:
                tracker.update(0.35 + 0.50 * (r1 / H), f"assigning clusters rows {r1}/{H}")

        # Connected-pixel cleanup matching GEE connectedPixelCount > min_connected_pixels
        cluster_clean = _sieve_connected_pixels(cluster_img, min_connected_pixels, nodata=NODATA_CLUSTER)
        if sort_by_ndvi:
            cluster_clean = _sort_clusters_by_ndvi(cluster_clean, ndvi_stack, k=k, nodata=NODATA_CLUSTER)
            if tracker:
                tracker.log("Sorted cluster IDs 0..K-1 from lowest to highest mean NDVI")
        if tracker:
            tracker.update(0.95, f"cleaned islands < {min_connected_pixels} px", force=True)

        # Export outputs
        if tracker:
            tracker.start("export", "Computing cluster signatures & writing GeoTIFFs")
        cluster_path = os.path.join(out_dir, f"{prefix}_Clusters_{k}.tif")
        csv_path = os.path.join(out_dir, f"{prefix}_Signatures_{k}.csv")
        xlsx_path = os.path.join(out_dir, f"{prefix}_Signatures_{k}.xlsx")
        ndvi_stack_path = os.path.join(out_dir, f"{prefix}_NDVI_Stack.tif") if save_ndvi_stack else None
        pheno_path = os.path.join(out_dir, f"{prefix}_Candidate_Phenology.tif")

        # Write cluster GeoTIFF (uint16 supports 150, 200, or up to 65534 clusters)
        with rasterio.open(
            cluster_path,
            "w",
            driver="GTiff",
            width=W,
            height=H,
            count=1,
            dtype="uint16",
            crs=crs,
            transform=transform,
            nodata=NODATA_CLUSTER,
            tiled=True,
            blockxsize=BLOCK,
            blockysize=BLOCK,
            compress="deflate",
            BIGTIFF="IF_SAFER",
        ) as dst:
            dst.write(cluster_clean, 1)
            dst.update_tags(1, description=f"Unsupervised KMeans clusters (k={k})", nodata=str(NODATA_CLUSTER))

        # Write NDVI stack GeoTIFF
        if ndvi_stack_path:
            with rasterio.open(
                ndvi_stack_path,
                "w",
                driver="GTiff",
                width=W,
                height=H,
                count=ndvi_stack.shape[0],
                dtype="float32",
                crs=crs,
                transform=transform,
                nodata=np.nan,
                tiled=True,
                blockxsize=BLOCK,
                blockysize=BLOCK,
                compress="deflate",
                BIGTIFF="IF_SAFER",
            ) as dst:
                dst.write(ndvi_stack.astype(np.float32))
                for bi, lbl in enumerate(labels, 1):
                    dst.set_band_description(bi, lbl)

        # Write candidate phenology GeoTIFF (Dec2 cutoff rules when present)
        final_valid = cluster_clean != NODATA_CLUSTER
        pheno = _compute_phenology_group(ndvi_stack, labels, final_valid)
        with rasterio.open(
            pheno_path,
            "w",
            driver="GTiff",
            width=W,
            height=H,
            count=1,
            dtype="uint8",
            crs=crs,
            transform=transform,
            nodata=255,
            tiled=True,
            blockxsize=BLOCK,
            blockysize=BLOCK,
            compress="deflate",
            BIGTIFF="IF_SAFER",
        ) as dst:
            dst.write(pheno, 1)
            dst.write_colormap(
                1,
                {
                    1: (241, 196, 15, 255),  # Mustard
                    2: (46, 204, 113, 255),  # Wheat climb
                    3: (149, 165, 166, 255), # Low/Late
                    4: (230, 126, 34, 255),  # Other
                    255: (0, 0, 0, 0),
                },
            )
            dst.update_tags(1, classes="1=Mustard; 2=Wheat Climb; 3=Low/Late; 4=Other; 255=NoData")

        # Streaming vectorized per-cluster stats (zero Python per-cluster loop!)
        flat_c = cluster_clean[final_valid].astype(np.int64)
        unique_ids = np.unique(flat_c)
        px_area_ha = (res * res) / 10000.0
        counts = np.bincount(flat_c, minlength=k)
        rows_out = []
        means_mat = np.full((k, n_feat), np.nan, dtype=np.float64)
        for fi in range(n_feat):
            vals = feature_stack[fi][final_valid].astype(np.float64)
            ok = np.isfinite(vals)
            sums = np.bincount(flat_c[ok], weights=vals[ok], minlength=k)
            cnts = np.bincount(flat_c[ok], minlength=k)
            with np.errstate(divide="ignore", invalid="ignore"):
                means_mat[:, fi] = np.where(cnts > 0, sums / cnts, np.nan)

        for cid in unique_ids:
            cid_int = int(cid)
            rec: Dict[str, Any] = {"Cluster": cid_int}
            for fi, fname in enumerate(feature_names):
                v = means_mat[cid_int, fi]
                rec[fname] = round(float(v), 4) if np.isfinite(v) else None
            rec["Area_ha"] = round(float(counts[cid_int] * px_area_ha), 3)
            rows_out.append(rec)

        sig_df = pd.DataFrame(rows_out)
        sig_df.to_csv(csv_path, index=False)
        try:
            sig_df.to_excel(xlsx_path, index=False, engine="openpyxl")
        except Exception:
            xlsx_path = None

    return {
        "cluster_tif": cluster_path,
        "signatures_csv": csv_path,
        "signatures_xlsx": xlsx_path,
        "ndvi_stack_tif": ndvi_stack_path,
        "phenology_tif": pheno_path,
        "cluster_count": int(len(unique_ids)),
        "requested_k": int(k),
        "total_area_ha": round(float(sig_df["Area_ha"].sum()), 2) if not sig_df.empty else 0.0,
        "crs": crs,
        "grid": [int(W), int(H)],
        "scene_counts": scene_counts,
        "device": gpu_info["device_name"],
    }
