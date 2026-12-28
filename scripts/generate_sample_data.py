"""
Generate realistic synthetic 150-cluster Rabi NDVI + VH dataset for instant testing:
- data/samples/sample_150_clusters.xlsx (and .csv) — matches GEE/ERDAS schema
- data/samples/sample_150_clusters.tif — 600x600 px @ 10m EPSG:32644 spatial crop zones
- data/samples/sample_aoi.geojson — matching polygon inside Haryana (Bhiwani/Rohtak area)
"""
from __future__ import annotations

import json
import os
import sys

import numpy as np
import pandas as pd

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SAMPLE_DIR = os.path.join(BASE_DIR, "data", "samples")
os.makedirs(SAMPLE_DIR, exist_ok=True)


def generate_samples(n_clusters: int = 150, size: int = 480) -> None:
    rng = np.random.default_rng(42)

    ndvi_labels = [
        "Oct1", "Oct2", "Nov1", "Nov2", "Dec1", "Dec2",
        "Jan1", "Jan2", "Feb1", "Feb2", "Mar1", "Mar2", "Apr1", "Apr2",
    ]
    vh_labels = [f"VH_{l}" for l in ndvi_labels]

    # Prototype curves for 5 classic North India Rabi signatures
    prototypes_ndvi = {
        "wheat":    np.array([0.18, 0.20, 0.26, 0.36, 0.48, 0.62, 0.72, 0.78, 0.80, 0.76, 0.64, 0.45, 0.28, 0.20]),
        "mustard":  np.array([0.20, 0.28, 0.44, 0.58, 0.68, 0.66, 0.58, 0.46, 0.34, 0.25, 0.20, 0.18, 0.17, 0.16]),
        "chickpea": np.array([0.19, 0.22, 0.30, 0.40, 0.49, 0.54, 0.56, 0.52, 0.44, 0.34, 0.24, 0.19, 0.17, 0.16]),
        "other":    np.array([0.28, 0.30, 0.34, 0.38, 0.42, 0.46, 0.48, 0.50, 0.52, 0.48, 0.44, 0.40, 0.36, 0.34]),
        "fallow":   np.array([0.16, 0.16, 0.17, 0.17, 0.18, 0.18, 0.17, 0.17, 0.16, 0.16, 0.15, 0.15, 0.15, 0.15]),
    }
    prototypes_vh = {
        "wheat":    np.array([-18.5, -18.0, -17.0, -15.5, -14.2, -13.1, -12.4, -12.0, -12.2, -12.8, -14.0, -15.8, -17.6, -18.4]),
        "mustard":  np.array([-18.2, -16.8, -14.8, -13.2, -12.2, -12.0, -12.6, -13.8, -15.2, -16.8, -17.9, -18.5, -18.8, -18.9]),
        "chickpea": np.array([-18.4, -17.8, -16.6, -15.2, -14.4, -14.0, -13.8, -14.2, -15.0, -16.2, -17.5, -18.2, -18.6, -18.8]),
        "other":    np.array([-16.2, -16.0, -15.6, -15.2, -14.8, -14.4, -14.2, -14.0, -13.9, -14.2, -14.6, -15.0, -15.4, -15.8]),
        "fallow":   np.array([-19.2, -19.1, -19.3, -19.0, -19.2, -19.1, -19.3, -19.2, -19.1, -19.0, -19.3, -19.2, -19.1, -19.2]),
    }

    # Assign clusters cleanly to groups (55 wheat, 35 mustard, 25 chickpea, 15 other, 20 fallow)
    group_plan = (
        ["wheat"] * 55
        + ["mustard"] * 35
        + ["chickpea"] * 25
        + ["other"] * 15
        + ["fallow"] * 20
    )[:n_clusters]

    # Build a spatially structured 480x480 raster of cluster IDs (EPSG:32644, 10m pixels)
    yy, xx = np.mgrid[0:size, 0:size]
    # Smooth field blocks using block-wise dominant group + subtle cluster variations
    block_sz = 20
    bh, bw = size // block_sz, size // block_sz
    # Spatial distribution: Wheat dominant central/east, Mustard west, Chickpea south, Fallow corners
    zone_map = np.zeros((bh, bw), dtype=np.int32)
    for r in range(bh):
        for c in range(bw):
            nr, nc = r / bh, c / bw
            if nr < 0.14 and nc < 0.18:
                zone_map[r, c] = 4  # fallow
            elif nc < 0.36 + 0.08 * np.sin(nr * 6.0):
                zone_map[r, c] = 1  # mustard
            elif nr > 0.68:
                zone_map[r, c] = 2  # chickpea
            elif (r + c) % 7 == 0:
                zone_map[r, c] = 3  # other
            else:
                zone_map[r, c] = 0  # wheat

    group_to_ids = {
        0: list(range(0, 55)),
        1: list(range(55, 90)),
        2: list(range(90, 115)),
        3: list(range(115, 130)),
        4: list(range(130, n_clusters)),
    }

    cluster_raster = np.full((size, size), 65535, dtype=np.uint16)
    for r in range(bh):
        for c in range(bw):
            ids = group_to_ids[int(zone_map[r, c])]
            cid = int(rng.choice(ids))
            r0, r1 = r * block_sz, (r + 1) * block_sz
            c0, c1 = c * block_sz, (c + 1) * block_sz
            cluster_raster[r0:r1, c0:c1] = cid

    # Ensure circular edge mask (feels like a district polygon)
    dist = np.sqrt(((yy - size / 2) / (size * 0.46)) ** 2 + ((xx - size / 2) / (size * 0.44)) ** 2)
    cluster_raster[dist > 1.0] = 65535

    # Compute exact area_ha per cluster from the generated raster (10m px = 0.01 ha)
    px_ha = 0.01
    counts = np.bincount(cluster_raster[cluster_raster != 65535].astype(np.int64), minlength=n_clusters)

    rows = []
    for cid in range(n_clusters):
        grp = group_plan[cid]
        # Add realistic intra-crop phenology drift & noise
        shift = int(rng.choice([-1, 0, 0, 1]))
        base_n = np.roll(prototypes_ndvi[grp], shift)
        base_v = np.roll(prototypes_vh[grp], shift)
        noise_n = rng.normal(0.0, 0.025, size=len(ndvi_labels))
        noise_v = rng.normal(0.0, 0.35, size=len(vh_labels))
        n_curve = np.clip(base_n + noise_n, 0.08, 0.92)
        v_curve = np.clip(base_v + noise_v, -23.0, -8.0)

        rec = {"Cluster": cid}
        for lbl, val in zip(ndvi_labels, n_curve):
            rec[f"{lbl}_mean"] = round(float(val), 4)
        for lbl, val in zip(vh_labels, v_curve):
            rec[f"{lbl}_mean"] = round(float(val), 3)
        # Ensure non-zero area even if a cluster wasn't randomly sampled
        area_val = float(counts[cid]) * px_ha if counts[cid] > 0 else round(float(rng.uniform(4.0, 18.0)), 2)
        rec["Area_ha"] = round(area_val, 2)
        rows.append(rec)

    df = pd.DataFrame(rows)
    csv_path = os.path.join(SAMPLE_DIR, "sample_150_clusters.csv")
    xlsx_path = os.path.join(SAMPLE_DIR, "sample_150_clusters.xlsx")
    df.to_csv(csv_path, index=False)
    df.to_excel(xlsx_path, index=False, engine="openpyxl")
    print(f"Saved: {csv_path}")
    print(f"Saved: {xlsx_path}")

    # Save GeoTIFF
    tif_path = os.path.join(SAMPLE_DIR, "sample_150_clusters.tif")
    try:
        import rasterio
        from rasterio.transform import Affine

        # Coordinates around Bhiwani / Rohtak Haryana (UTM 43N/44N illustrative)
        transform = Affine(10.0, 0.0, 620000.0, 0.0, -10.0, 3200000.0)
        with rasterio.open(
            tif_path,
            "w",
            driver="GTiff",
            width=size,
            height=size,
            count=1,
            dtype="uint16",
            crs="EPSG:32643",
            transform=transform,
            nodata=65535,
            tiled=True,
            blockxsize=256,
            blockysize=256,
            compress="deflate",
        ) as dst:
            dst.write(cluster_raster, 1)
            dst.update_tags(1, description="Synthetic 150-cluster Rabi raster (10m)")
        print(f"Saved: {tif_path}")
    except ImportError:
        print("WARN: rasterio not installed; skipped sample GeoTIFF generation.")

    # Save demo AOI GeoJSON
    aoi_path = os.path.join(SAMPLE_DIR, "sample_aoi.geojson")
    geojson = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"st_name": "HARYANA", "dt_name": "Rohtak_Demo"},
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [[[76.45, 28.78], [76.72, 28.78], [76.72, 28.98], [76.45, 28.98], [76.45, 28.78]]],
                },
            }
        ],
    }
    with open(aoi_path, "w", encoding="utf-8") as f:
        json.dump(geojson, f, indent=2)
    print(f"Saved: {aoi_path}")


if __name__ == "__main__":
    generate_samples()
