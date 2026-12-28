"""
Open-source Crop / Non-Crop Mask generators replacing private GEE assets
(like projects/.../haryana_agri_non_agri11).

Two modes directly derived from sample_KAGGLE_GPU_CODE.ipynb:
1. fast_worldcover: ESA WorldCover 2021 (WC == 40 Cropland) directly from public S3 (seconds!)
2. alphaearth_xgb:  AlphaEarth 64-band annual embeddings + WorldCover stratified sampling
                    + CUDA/CPU XGBoost (fixes the device-mismatch warning from the notebook!).
"""
from __future__ import annotations

import math
import os
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, Optional, Tuple

import numpy as np

from backend.core.aoi import union_geom, utm_zone_label
from backend.core.compute import (
    BLOCK,
    GDAL_ENV,
    HAS_CUPY,
    NODATA_OUT,
    ProgressTracker,
    cp,
    dequantize_aef_cpu,
    dequantize_aef_gpu,
    detect_gpu,
)

AEF_BUCKET = "us-west-2.opendata.source.coop"
AEF_PREFIX = "tge-labs/aef/v1/annual"
WC_URL = (
    "https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/"
    "ESA_WorldCover_10m_2021_v200_{tile}_Map.tif"
)
N_BANDS_AEF = 64
NODATA_EMB = -128
CROP_WC_CODE = 40

WC_NAMES = {
    10: "Tree cover",
    20: "Shrubland",
    30: "Grassland",
    40: "Cropland",
    50: "Built-up",
    60: "Bare / sparse vegetation",
    70: "Snow and ice",
    80: "Permanent water bodies",
    90: "Herbaceous wetland",
    95: "Mangroves",
    100: "Moss and lichen",
}


def fetch_worldcover_labels(
    aoi_wgs,
    transform,
    crs: str,
    shape: Tuple[int, int],
    tracker: Optional[ProgressTracker] = None,
) -> np.ndarray:
    """Reproject ESA WorldCover 2021 tiles intersecting AOI onto the target UTM grid."""
    import rasterio
    from rasterio.warp import Resampling, reproject

    minx, miny, maxx, maxy = aoi_wgs.total_bounds
    names = [
        f"{'N' if lat0 >= 0 else 'S'}{abs(lat0):02d}{'E' if lon0 >= 0 else 'W'}{abs(lon0):03d}"
        for lat0 in range(int(math.floor(miny / 3) * 3), int(math.floor(maxy / 3) * 3) + 1, 3)
        for lon0 in range(int(math.floor(minx / 3) * 3), int(math.floor(maxx / 3) * 3) + 1, 3)
    ]
    labels = np.zeros(shape, dtype=np.uint8)
    with rasterio.Env(**GDAL_ENV):
        for n, name in enumerate(names, 1):
            try:
                with rasterio.open("/vsicurl/" + WC_URL.format(tile=name)) as src:
                    reproject(
                        source=rasterio.band(src, 1),
                        destination=labels,
                        src_transform=src.transform,
                        src_crs=src.crs,
                        src_nodata=0,
                        dst_transform=transform,
                        dst_crs=crs,
                        dst_nodata=0,
                        resampling=Resampling.nearest,
                        init_dest_nodata=False,
                    )
            except Exception:
                if tracker:
                    tracker.log(f"WorldCover tile {name} skipped (unavailable)")
            if tracker:
                tracker.update(n / max(len(names), 1), f"WorldCover tile {name} ({n}/{len(names)})", force=True)
    return labels


def build_fast_worldcover_crop_mask(
    aoi_wgs,
    transform,
    crs: str,
    shape: Tuple[int, int],
    out_mask_path: Optional[str] = None,
    tracker: Optional[ProgressTracker] = None,
) -> np.ndarray:
    """Fast binary cropland mask (1=Cropland, 0=Non-Crop) from ESA WorldCover 2021 (code 40)."""
    import rasterio
    from rasterio.features import geometry_mask

    labels = fetch_worldcover_labels(aoi_wgs, transform, crs, shape, tracker=tracker)
    aoi_utm = aoi_wgs.to_crs(crs)
    geom_utm = union_geom(aoi_utm)
    inside = geometry_mask([geom_utm], out_shape=shape, transform=transform, invert=True)
    mask = np.where(inside & (labels == CROP_WC_CODE), 1, 0).astype(np.uint8)

    if out_mask_path:
        os.makedirs(os.path.dirname(out_mask_path), exist_ok=True)
        out_data = np.where(inside, mask, NODATA_OUT).astype(np.uint8)
        with rasterio.open(
            out_mask_path,
            "w",
            driver="GTiff",
            width=shape[1],
            height=shape[0],
            count=1,
            dtype="uint8",
            crs=crs,
            transform=transform,
            nodata=NODATA_OUT,
            tiled=True,
            blockxsize=BLOCK,
            blockysize=BLOCK,
            compress="deflate",
            BIGTIFF="IF_SAFER",
        ) as dst:
            dst.write(out_data, 1)
            dst.write_colormap(1, {0: (45, 45, 45, 255), 1: (50, 205, 50, 255), 255: (0, 0, 0, 0)})
            dst.update_tags(1, classes="0=Non-Crop; 1=Crop (WorldCover 40); 255=NoData")
    return mask


def _list_aef_tiles(year: int, zone: str):
    import boto3
    from botocore import UNSIGNED
    from botocore.config import Config

    s3 = boto3.client("s3", region_name="us-west-2", config=Config(signature_version=UNSIGNED))
    prefix = f"{AEF_PREFIX}/{year}/{zone}/"
    keys = []
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=AEF_BUCKET, Prefix=prefix):
        keys.extend(o["Key"] for o in page.get("Contents", []) if o["Key"].endswith(".tiff"))
    return keys


def _aef_tile_bounds(key: str):
    import rasterio

    with rasterio.open(f"/vsis3/{AEF_BUCKET}/{key}") as src:
        b = src.bounds
        return key, (b.left, min(b.bottom, b.top), b.right, max(b.bottom, b.top)), src.crs.to_string(), src.res[0]


def _predict_xgb_matched(model, X_cpu: np.ndarray, use_gpu: bool, use_cupy_fast: bool) -> np.ndarray:
    """
    Device-matched XGBoost probability prediction.
    Fixes the mismatched-device warning observed in sample_KAGGLE_GPU_CODE.ipynb!
    """
    if use_gpu and use_cupy_fast and cp is not None:
        booster = model.get_booster()
        xg = dequantize_aef_gpu(X_cpu) if X_cpu.dtype == np.int8 else cp.asarray(X_cpu, dtype=cp.float32)
        return cp.asnumpy(booster.inplace_predict(xg))
    if use_gpu:
        import xgboost as xgb  # type: ignore

        xf = dequantize_aef_cpu(X_cpu) if X_cpu.dtype == np.int8 else X_cpu.astype(np.float32)
        dmat = xgb.DMatrix(xf)
        return model.get_booster().predict(dmat)
    xf = dequantize_aef_cpu(X_cpu) if X_cpu.dtype == np.int8 else X_cpu.astype(np.float32)
    return model.predict_proba(xf)[:, 1]


def generate_alphaearth_crop_mask(
    aoi_wgs,
    year: int,
    out_dir: str,
    prefix: str,
    samples_per_class: int = 25000,
    trees: int = 300,
    crop_threshold: float = 0.50,
    batch_size: int = 1_000_000,
    save_prob: bool = True,
    tracker: Optional[ProgressTracker] = None,
) -> Dict[str, Any]:
    """
    Full AlphaEarth 64-band + ESA WorldCover + GPU/CPU XGBoost Crop Mask generator.
    Returns paths to mask GeoTIFF, optional probability GeoTIFF, area CSV, and validation metrics.
    """
    import rasterio
    from rasterio.features import geometry_mask
    from rasterio.transform import Affine
    from rasterio.windows import Window
    from sklearn.metrics import accuracy_score, cohen_kappa_score
    from xgboost import XGBClassifier

    os.makedirs(out_dir, exist_ok=True)
    emb_path = os.path.join(out_dir, f"{prefix}_AEF_{year}.tif")
    mask_path = os.path.join(out_dir, f"{prefix}_{year}_CropMask.tif")
    prob_path = os.path.join(out_dir, f"{prefix}_{year}_CropProb.tif") if save_prob else None
    csv_path = os.path.join(out_dir, f"{prefix}_{year}_CropMask_area.csv")

    gpu_info = detect_gpu()
    use_gpu = bool(gpu_info["has_cuda_xgb"])
    use_cupy = bool(gpu_info["has_cupy"] and use_gpu)
    if tracker:
        tracker.log(f"Compute device: {gpu_info['device_name']} | CuPy fast-path: {use_cupy}")

    geom_wgs = union_geom(aoi_wgs)
    c = geom_wgs.centroid
    zone = utm_zone_label(c.x, c.y)
    z_num, hemi = int(zone[:-1]), zone[-1]
    candidates = [zone] + [f"{z}{hemi}" for z in (z_num - 1, z_num + 1)]

    with rasterio.Env(**GDAL_ENV):
        if tracker:
            tracker.start("clip", f"Listing AlphaEarth {year} tiles near UTM {zone}")
        sel = None
        for zn in candidates:
            keys = _list_aef_tiles(year, zn)
            if not keys:
                continue
            with ThreadPoolExecutor(16) as ex:
                infos = list(ex.map(_aef_tile_bounds, keys))
            hits = []
            for crs_i in sorted({i[2] for i in infos}):
                g = aoi_wgs.to_crs(crs_i)
                bx0, by0, bx1, by1 = union_geom(g).bounds
                hits += [
                    i
                    for i in infos
                    if i[2] == crs_i
                    and not (i[1][2] < bx0 or i[1][0] > bx1 or i[1][3] < by0 or i[1][1] > by1)
                ]
            if hits:
                sel, zone = hits, zn
                break
        if not sel:
            raise RuntimeError(f"No AlphaEarth tiles intersect AOI for year {year}.")

        crs, res = sel[0][2], sel[0][3]
        aoi_utm = aoi_wgs.to_crs(crs)
        geom_utm = union_geom(aoi_utm)
        minx, miny, maxx, maxy = geom_utm.bounds
        sel = [i for i in sel if i[2] == crs]

        ref_left, ref_top = sel[0][1][0], sel[0][1][3]
        col0, col1 = math.floor((minx - ref_left) / res), math.ceil((maxx - ref_left) / res)
        row0, row1 = math.floor((ref_top - maxy) / res), math.ceil((ref_top - miny) / res)
        W, H = col1 - col0, row1 - row0
        transform = Affine(res, 0, ref_left + col0 * res, 0, -res, ref_top - row0 * res)

        srcs = []
        for key, b, _, _ in sel:
            s = rasterio.open(f"/vsis3/{AEF_BUCKET}/{key}")
            off_col = round((b[0] - transform.c) / res)
            off_row = round((transform.f - b[3]) / res)
            srcs.append((s, off_row, off_col, s.transform.e > 0))

        emb_profile = dict(
            driver="GTiff",
            width=W,
            height=H,
            count=N_BANDS_AEF,
            dtype="int8",
            crs=crs,
            transform=transform,
            nodata=NODATA_EMB,
            tiled=True,
            blockxsize=BLOCK,
            blockysize=BLOCK,
            compress="deflate",
            predictor=2,
            BIGTIFF="YES",
        )
        try:
            with rasterio.open(emb_path, "w", **emb_profile) as dst:
                for r0 in range(0, H, BLOCK):
                    r1 = min(r0 + BLOCK, H)
                    arr = np.full((N_BANDS_AEF, r1 - r0, W), NODATA_EMB, dtype=np.int8)
                    for s, off_row, off_col, flip in srcs:
                        rr0, rr1 = max(r0, off_row), min(r1, off_row + s.height)
                        cc0, cc1 = max(0, off_col), min(W, off_col + s.width)
                        if rr0 >= rr1 or cc0 >= cc1:
                            continue
                        nr0, nr1 = rr0 - off_row, rr1 - off_row
                        src_row = s.height - nr1 if flip else nr0
                        data = s.read(window=Window(cc0 - off_col, src_row, cc1 - cc0, nr1 - nr0))
                        if flip:
                            data = data[:, ::-1, :]
                        valid = (data != NODATA_EMB).any(axis=0)
                        sub = arr[:, rr0 - r0 : rr1 - r0, cc0:cc1]
                        sub[:, valid] = data[:, valid]
                    dst.write(arr, window=Window(0, r0, W, r1 - r0))
                    if tracker:
                        tracker.update(r1 / H, f"clipping rows {r1}/{H}")
        finally:
            for s, *_ in srcs:
                s.close()

        if tracker:
            tracker.start("labels", "Fetching ESA WorldCover 2021 labels")
        labels = fetch_worldcover_labels(aoi_wgs, transform, crs, (H, W), tracker=tracker)
        aoi_mask = geometry_mask([geom_utm], out_shape=(H, W), transform=transform, invert=True)

        if tracker:
            tracker.start("train", "Stratified sampling & XGBoost training")
        rng = np.random.default_rng(42)
        lab = np.where(aoi_mask, labels, 0).ravel()
        crop_idx = np.flatnonzero(lab == CROP_WC_CODE)
        if len(crop_idx) == 0:
            raise RuntimeError("No Cropland (WorldCover 40) pixels found in AOI.")
        n_crop = min(samples_per_class, len(crop_idx))
        sel_crop = rng.choice(crop_idx, n_crop, replace=False)

        nc_codes = [c for c in np.unique(lab) if c not in (0, CROP_WC_CODE)]
        if not nc_codes:
            raise RuntimeError("No Non-Crop pixels found in AOI.")
        per_nc = max(1, n_crop // len(nc_codes))
        sel_nc = np.concatenate(
            [rng.choice(np.flatnonzero(lab == c), min(per_nc, int((lab == c).sum())), replace=False) for c in nc_codes]
        )
        idx_all = np.concatenate([sel_crop, sel_nc])
        y_all = np.concatenate([np.ones(len(sel_crop), dtype=np.uint8), np.zeros(len(sel_nc), dtype=np.uint8)])
        rows, cols = idx_all // W, idx_all % W

        order = np.argsort(rows, kind="stable")
        rows, cols, y = rows[order], cols[order], y_all[order]
        Xq = np.zeros((len(rows), N_BANDS_AEF), dtype=np.int8)
        with rasterio.open(emb_path) as src:
            for r0 in range(0, H, BLOCK):
                r1 = min(r0 + BLOCK, H)
                m = (rows >= r0) & (rows < r1)
                if m.any():
                    arr = src.read(window=Window(0, r0, W, r1 - r0))
                    Xq[m] = arr[:, rows[m] - r0, cols[m]].T
        ok = (Xq != NODATA_EMB).any(axis=1) & (Xq != 0).any(axis=1)
        Xq, rows, cols, y = Xq[ok], rows[ok], cols[ok], y[ok]
        X = dequantize_aef_cpu(Xq)

        # Spatial block hold-out validation
        bid = (rows // 100) * 100000 + (cols // 100)
        ub = np.unique(bid)
        te = (
            np.isin(bid, rng.choice(ub, max(1, int(0.3 * len(ub))), replace=False))
            if len(ub) >= 4
            else (rng.random(len(y)) < 0.3)
        )

        model = XGBClassifier(
            n_estimators=trees,
            max_depth=8,
            learning_rate=0.08,
            subsample=0.8,
            colsample_bytree=0.8,
            objective="binary:logistic",
            eval_metric="logloss",
            tree_method="hist",
            device="cuda" if use_gpu else "cpu",
            random_state=42,
            n_jobs=-1,
        )
        model.fit(X[~te], y[~te])
        val_probs = _predict_xgb_matched(model, X[te], use_gpu=use_gpu, use_cupy_fast=use_cupy)
        val_pred = (val_probs >= crop_threshold).astype(np.uint8)
        val_acc = float(accuracy_score(y[te], val_pred))
        val_kappa = float(cohen_kappa_score(y[te], val_pred))
        if tracker:
            tracker.log(f"Validation Accuracy: {val_acc*100:.2f}% | Kappa: {val_kappa:.3f}")

        model.fit(X, y)

        if tracker:
            tracker.start("predict", "Predicting Crop Mask across AOI")
        prof_out = dict(
            driver="GTiff",
            width=W,
            height=H,
            count=1,
            dtype="uint8",
            crs=crs,
            transform=transform,
            nodata=NODATA_OUT,
            tiled=True,
            blockxsize=BLOCK,
            blockysize=BLOCK,
            compress="deflate",
            BIGTIFF="IF_SAFER",
        )
        counts = {0: 0, 1: 0}
        with rasterio.open(emb_path) as src, rasterio.open(mask_path, "w", **prof_out) as dst:
            dst_prob = rasterio.open(prob_path, "w", **prof_out) if prob_path else None
            try:
                for r0 in range(0, H, BLOCK):
                    r1 = min(r0 + BLOCK, H)
                    out_m = np.full((r1 - r0, W), NODATA_OUT, dtype=np.uint8)
                    out_p = np.full((r1 - r0, W), NODATA_OUT, dtype=np.uint8) if dst_prob else None
                    m = aoi_mask[r0:r1]
                    if m.any():
                        arr = src.read(window=Window(0, r0, W, r1 - r0))
                        valid = m & (arr != NODATA_EMB).any(axis=0) & (arr != 0).any(axis=0)
                        pix = arr[:, valid].T
                        if len(pix) > 0:
                            probs = np.empty(len(pix), dtype=np.float32)
                            for i in range(0, len(pix), batch_size):
                                probs[i : i + batch_size] = _predict_xgb_matched(
                                    model, pix[i : i + batch_size], use_gpu=use_gpu, use_cupy_fast=use_cupy
                                )
                            pred = (probs >= crop_threshold).astype(np.uint8)
                            out_m[valid] = pred
                            if out_p is not None:
                                out_p[valid] = np.clip(np.rint(probs * 100.0), 0, 100).astype(np.uint8)
                            c1 = int(pred.sum())
                            counts[1] += c1
                            counts[0] += len(pix) - c1
                    dst.write(out_m, 1, window=Window(0, r0, W, r1 - r0))
                    if dst_prob is not None:
                        dst_prob.write(out_p, 1, window=Window(0, r0, W, r1 - r0))
                    if tracker:
                        tracker.update(r1 / H, f"predicted rows {r1}/{H}")
                dst.write_colormap(1, {0: (45, 45, 45, 255), 1: (50, 205, 50, 255), 255: (0, 0, 0, 0)})
                dst.update_tags(1, classes="0=Non-Crop; 1=Crop; 255=NoData", crop_threshold=str(crop_threshold))
            finally:
                if dst_prob is not None:
                    dst_prob.close()

    ha = res * res / 1e4
    total = max(counts[0] + counts[1], 1)
    with open(csv_path, "w", encoding="utf-8") as f:
        f.write("code,class,pixels,area_ha,percent\n")
        f.write(f"0,Non-Crop,{counts[0]},{counts[0]*ha:.2f},{counts[0]/total*100:.2f}\n")
        f.write(f"1,Crop,{counts[1]},{counts[1]*ha:.2f},{counts[1]/total*100:.2f}\n")

    # Clean up heavy 64-band intermediate embedding
    try:
        os.remove(emb_path)
    except OSError:
        pass

    return {
        "mask_path": mask_path,
        "prob_path": prob_path,
        "area_csv": csv_path,
        "validation_accuracy": round(val_acc, 4),
        "validation_kappa": round(val_kappa, 4),
        "crop_ha": round(counts[1] * ha, 2),
        "non_crop_ha": round(counts[0] * ha, 2),
        "device": gpu_info["device_name"],
    }
