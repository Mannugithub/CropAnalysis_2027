"""
Crop Spectral Studio — FastAPI Backend
Unified, decoupled 3-step API:
  Step 1: Open-source STAC download + optional WorldCover/AlphaEarth GPU Crop Mask + 150/200 KMeans + Kaggle .ipynb export
  Step 2: Independent CSV/Excel spectral analysis (Manual Batch, Filter + GEE Dec2 Presets, Similarity, TWDTW, DT Synthesizer, Export CSV/XLSX)
  Step 3: Independent final CSV/Excel -> classified GeoTIFF LUT remap (validation, colormap, QGIS .qml, area report, preview PNG)
"""
from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
import uuid
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend.core.analytics import (
    apply_rule_filter,
    compute_similarity_match,
    compute_similarity_multimatch,
    compute_twdtw_match,
    compute_twdtw_multimatch,
    synthesize_decision_tree,
)
from backend.core.aoi import aoi_from_geojson, inspect_vector_file, load_district
from backend.core.compute import JobManager, detect_gpu
from backend.core.crop_mask import generate_alphaearth_crop_mask
from backend.core.des_live import compute_live_district_areas, inspect_live_raster, load_and_clean_des_excel
from backend.core.kaggle_export import generate_kaggle_notebook
from backend.core.presets import BATCH_PALETTE, DEFAULT_CROP_CLASSES, RULE_PRESETS, build_fortnights
from backend.core.raster_merge import inspect_cluster_raster, integrate_mapping_to_raster, validate_integration
from backend.core.signatures import build_export_dataframe, export_excel_bytes, load_signatures
from backend.core.stac_pipeline import run_stac_unsupervised_pipeline

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DATA_DIR = os.path.join(BASE_DIR, "data")
UPLOAD_DIR = os.path.join(DATA_DIR, "uploads")
OUTPUT_DIR = os.path.join(DATA_DIR, "outputs")
SAMPLE_DIR = os.path.join(DATA_DIR, "samples")
FRONTEND_DIR = os.path.join(BASE_DIR, "frontend")

for d in (UPLOAD_DIR, OUTPUT_DIR, SAMPLE_DIR):
    os.makedirs(d, exist_ok=True)

app = FastAPI(title="Crop Spectral Studio", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

jobs = JobManager(max_workers=2)
_GPU_CACHE: Optional[Dict[str, Any]] = None


def _safe_name(filename: str) -> str:
    base = os.path.basename(filename or "file")
    return re.sub(r"[^A-Za-z0-9._-]+", "_", base)


def _save_upload(upload: UploadFile, subdir: str = "") -> str:
    target_dir = os.path.join(UPLOAD_DIR, subdir) if subdir else UPLOAD_DIR
    os.makedirs(target_dir, exist_ok=True)
    unique = f"{uuid.uuid4().hex[:8]}_{_safe_name(upload.filename or 'upload')}"
    out_path = os.path.join(target_dir, unique)
    with open(out_path, "wb") as f:
        shutil.copyfileobj(upload.file, f)
    return out_path


def _resolve_existing_path(path: str) -> str:
    """Allow referencing files inside DATA_DIR (outputs/uploads/samples) or valid absolute local paths."""
    if not path:
        raise HTTPException(status_code=400, detail="Missing file path.")
    if os.path.exists(path):
        return os.path.abspath(path)
    for root in (OUTPUT_DIR, UPLOAD_DIR, SAMPLE_DIR):
        cand = os.path.join(root, os.path.basename(path))
        if os.path.exists(cand):
            return os.path.abspath(cand)
    raise HTTPException(status_code=404, detail=f"File not found: {path}")


# ── System & Presets ──────────────────────────────────────────────────────────

@app.get("/api/health")
def health():
    global _GPU_CACHE
    if _GPU_CACHE is None:
        _GPU_CACHE = detect_gpu()
    return {
        "status": "ok",
        "app": "Crop Spectral Studio",
        "gpu": _GPU_CACHE,
        "has_samples": os.path.exists(os.path.join(SAMPLE_DIR, "sample_150_clusters.xlsx")),
    }


@app.get("/api/presets")
def get_presets(season: str = "rabi_dec", year: int = 2026):
    return {
        "default_crop_classes": DEFAULT_CROP_CLASSES,
        "batch_palette": BATCH_PALETTE,
        "rule_presets": RULE_PRESETS,
        "fortnights": build_fortnights(season, year),
    }


@app.get("/api/files")
def list_workspace_files():
    def _scan(folder: str, exts: tuple):
        out = []
        if not os.path.exists(folder):
            return out
        for fn in sorted(os.listdir(folder), reverse=True):
            if fn.lower().endswith(exts):
                p = os.path.join(folder, fn)
                out.append({
                    "name": fn,
                    "path": p,
                    "size_mb": round(os.path.getsize(p) / (1024 * 1024), 2),
                })
        return out

    return {
        "samples": {
            "tables": _scan(SAMPLE_DIR, (".csv", ".xlsx")),
            "rasters": _scan(SAMPLE_DIR, (".tif", ".tiff")),
            "vectors": _scan(SAMPLE_DIR, (".geojson", ".json", ".shp", ".zip")),
        },
        "outputs": {
            "tables": _scan(OUTPUT_DIR, (".csv", ".xlsx")),
            "rasters": _scan(OUTPUT_DIR, (".tif", ".tiff")),
            "styles": _scan(OUTPUT_DIR, (".qml", ".json", ".png")),
        },
    }


@app.get("/api/download")
def download_file(path: str = Query(...)):
    full = _resolve_existing_path(path)
    return FileResponse(full, filename=os.path.basename(full))


@app.get("/api/jobs")
def list_jobs():
    return {"jobs": jobs.list_jobs()}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    return job


# ── STEP 1: AOI, STAC Unsupervised (150/200), Crop Mask & Kaggle Export ───────

@app.post("/api/step1/upload-aoi")
async def upload_aoi(file: UploadFile = File(...)):
    path = _save_upload(file, "aoi")
    try:
        info = inspect_vector_file(path)
        return {"upload_path": path, **info}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/step1/upload-mask")
async def upload_mask(file: UploadFile = File(...)):
    path = _save_upload(file, "masks")
    return {"mask_path": path, "filename": os.path.basename(path)}


class Step1RunRequest(BaseModel):
    aoi_path: Optional[str] = None
    geojson: Optional[Dict[str, Any]] = None
    state_field: str = "st_name"
    dist_field: str = "dt_name"
    state: Optional[str] = None
    districts: Optional[str] = None
    prefix: str = "AOI_Unsup"
    stac_source: str = "earth_search"
    season: str = "rabi_dec"
    year: int = 2026
    custom_fortnights: Optional[List[Dict[str, str]]] = None
    resolution_m: int = 10
    target_epsg: Optional[str] = None
    cloud_cover: int = 35
    include_s1_vh: bool = False
    agri_mask_mode: str = "worldcover"  # none | worldcover | upload
    agri_mask_path: Optional[str] = None
    n_clusters: int = 150
    num_sample_pixels: int = 50000
    min_connected_pixels: int = 25
    smooth_spatial: bool = True
    sort_by_ndvi: bool = True
    save_ndvi_stack: bool = True


@app.post("/api/step1/run")
def run_step1(req: Step1RunRequest):
    if not req.aoi_path and not req.geojson:
        raise HTTPException(status_code=400, detail="Provide either an uploaded AOI file or a drawn GeoJSON geometry.")

    def _task(tracker):
        tracker.start("stac", "Loading AOI geometry")
        if req.aoi_path:
            aoi_wgs = load_district(
                _resolve_existing_path(req.aoi_path),
                state=req.state,
                district=req.districts,
                state_field=req.state_field,
                dist_field=req.dist_field,
                log_fn=tracker.log,
            )
        else:
            aoi_wgs = aoi_from_geojson(req.geojson)  # type: ignore[arg-type]

        run_prefix = re.sub(r"[^A-Za-z0-9_-]+", "_", req.prefix or "AOI_Unsup").strip("_")
        out_sub = os.path.join(OUTPUT_DIR, f"step1_{run_prefix}_{uuid.uuid4().hex[:6]}")
        return run_stac_unsupervised_pipeline(
            aoi_wgs=aoi_wgs,
            out_dir=out_sub,
            prefix=run_prefix,
            stac_source=req.stac_source,
            season=req.season,
            year=req.year,
            custom_fortnights=req.custom_fortnights,
            resolution_m=req.resolution_m,
            target_epsg=req.target_epsg or None,
            cloud_cover=req.cloud_cover,
            include_s1_vh=req.include_s1_vh,
            agri_mask_mode=req.agri_mask_mode,
            agri_mask_path=req.agri_mask_path,
            n_clusters=req.n_clusters,
            num_sample_pixels=req.num_sample_pixels,
            min_connected_pixels=req.min_connected_pixels,
            smooth_spatial=req.smooth_spatial,
            sort_by_ndvi=req.sort_by_ndvi,
            save_ndvi_stack=req.save_ndvi_stack,
            tracker=tracker,
        )

    job_id = jobs.submit(
        kind="step1_stac_unsupervised",
        fn=_task,
        weights={"stac": 0.45, "mask": 0.10, "cluster": 0.30, "export": 0.15},
    )
    return {"job_id": job_id}


class CropMaskRequest(BaseModel):
    aoi_path: Optional[str] = None
    geojson: Optional[Dict[str, Any]] = None
    state_field: str = "st_name"
    dist_field: str = "dt_name"
    state: Optional[str] = None
    districts: Optional[str] = None
    prefix: str = "AOI"
    year: int = 2024
    samples_per_class: int = 25000
    trees: int = 300
    crop_threshold: float = 0.50


@app.post("/api/step1/run-alphaearth-mask")
def run_alphaearth_mask(req: CropMaskRequest):
    if not req.aoi_path and not req.geojson:
        raise HTTPException(status_code=400, detail="Provide an AOI file or GeoJSON geometry.")

    def _task(tracker):
        if req.aoi_path:
            aoi_wgs = load_district(
                _resolve_existing_path(req.aoi_path),
                state=req.state,
                district=req.districts,
                state_field=req.state_field,
                dist_field=req.dist_field,
                log_fn=tracker.log,
            )
        else:
            aoi_wgs = aoi_from_geojson(req.geojson)  # type: ignore[arg-type]
        out_sub = os.path.join(OUTPUT_DIR, f"mask_{uuid.uuid4().hex[:6]}")
        return generate_alphaearth_crop_mask(
            aoi_wgs=aoi_wgs,
            year=req.year,
            out_dir=out_sub,
            prefix=re.sub(r"[^A-Za-z0-9_-]+", "_", req.prefix or "AOI"),
            samples_per_class=req.samples_per_class,
            trees=req.trees,
            crop_threshold=req.crop_threshold,
            tracker=tracker,
        )

    job_id = jobs.submit(
        kind="step1_alphaearth_mask",
        fn=_task,
        weights={"clip": 0.40, "labels": 0.12, "train": 0.13, "predict": 0.35},
    )
    return {"job_id": job_id}


class KaggleExportRequest(BaseModel):
    state: str = "HARYANA"
    districts: str = "Bhiwani, Rohtak, Charki Dadri"
    year: int = 2026
    season: str = "rabi_dec"
    n_clusters: int = 150
    cloud_cover: int = 35
    resolution_m: int = 10
    include_s1_vh: bool = False
    use_alphaearth_mask: bool = True


@app.post("/api/step1/export-kaggle-notebook")
def export_kaggle_notebook(req: KaggleExportRequest):
    fns = build_fortnights(req.season, req.year)
    nb = generate_kaggle_notebook(
        state=req.state,
        districts=req.districts,
        year=req.year,
        season=req.season,
        n_clusters=req.n_clusters,
        cloud_cover=req.cloud_cover,
        resolution_m=req.resolution_m,
        include_s1_vh=req.include_s1_vh,
        use_alphaearth_mask=req.use_alphaearth_mask,
        fortnights=fns,
    )
    content = json.dumps(nb, indent=2)
    fname = f"kaggle_unsup_{req.n_clusters}c_{req.season}_{req.year}.ipynb"
    return Response(
        content=content,
        media_type="application/x-ipynb+json",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


# ── STEP 2: Independent CSV / Excel Spectral Analysis ─────────────────────────

@app.post("/api/step2/upload")
async def step2_upload(file: UploadFile = File(...), sheet_name: Optional[str] = Form(None)):
    path = _save_upload(file, "signatures")
    try:
        data = load_signatures(path, sheet_name=sheet_name or None)
        data["file_path"] = path
        data["filename"] = os.path.basename(file.filename or path)
        return data
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class Step2ReloadRequest(BaseModel):
    file_path: str
    sheet_name: Optional[str] = None
    id_col: Optional[str] = None
    area_col: Optional[str] = None
    ndvi_cols: Optional[List[str]] = None
    vh_cols: Optional[List[str]] = None
    assign_col: Optional[str] = None
    code_col: Optional[str] = None


@app.post("/api/step2/load-path")
def step2_load_path(req: Step2ReloadRequest):
    full = _resolve_existing_path(req.file_path)
    try:
        data = load_signatures(
            full,
            sheet_name=req.sheet_name,
            id_col=req.id_col,
            area_col=req.area_col,
            ndvi_cols=req.ndvi_cols,
            vh_cols=req.vh_cols,
            assign_col=req.assign_col,
            code_col=req.code_col,
        )
        data["file_path"] = full
        data["filename"] = os.path.basename(full)
        return data
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class FilterRequest(BaseModel):
    clusters: List[int]
    ndvi_bands: List[str]
    ndvi_profiles: Dict[str, List[Optional[float]]]
    vh_bands: List[str] = Field(default_factory=list)
    vh_profiles: Optional[Dict[str, List[Optional[float]]]] = None
    areas: Dict[str, float] = Field(default_factory=dict)
    rules: List[Dict[str, Any]]
    unscaled: bool = True
    is_scaled_data: bool = False


@app.post("/api/step2/filter")
def step2_filter(req: FilterRequest):
    return apply_rule_filter(
        clusters=req.clusters,
        ndvi_bands=req.ndvi_bands,
        ndvi_profiles=req.ndvi_profiles,
        vh_bands=req.vh_bands,
        vh_profiles=req.vh_profiles,
        rules=req.rules,
        areas=req.areas,
        unscaled=req.unscaled,
        is_scaled_data=req.is_scaled_data,
    )


class SimilarityRequest(BaseModel):
    clusters: List[int]
    ndvi_profiles: Dict[str, List[Optional[float]]]
    vh_profiles: Optional[Dict[str, List[Optional[float]]]] = None
    ref_id: Optional[int] = None
    threshold: float = 0.08
    mode: str = "both"
    metric: str = "hybrid"
    weights: Optional[List[float]] = None
    assignments: Dict[str, int] = Field(default_factory=dict)
    lock_assigned: bool = True
    areas: Dict[str, float] = Field(default_factory=dict)
    unscaled: bool = True
    is_scaled_data: bool = False
    ref_ndvi_profile: Optional[List[Optional[float]]] = None
    ref_vh_profile: Optional[List[Optional[float]]] = None


@app.post("/api/step2/similarity")
def step2_similarity(req: SimilarityRequest):
    try:
        return compute_similarity_match(**req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class SimilarityMultiRequest(BaseModel):
    clusters: List[int]
    ndvi_profiles: Dict[str, List[Optional[float]]]
    vh_profiles: Optional[Dict[str, List[Optional[float]]]] = None
    refs: List[Dict[str, Any]]
    threshold: float = 0.08
    mode: str = "both"
    metric: str = "hybrid"
    weights: Optional[List[float]] = None
    assignments: Dict[str, int] = Field(default_factory=dict)
    lock_assigned: bool = True
    unscaled: bool = True
    is_scaled_data: bool = False


@app.post("/api/step2/similarity-multi")
def step2_similarity_multi(req: SimilarityMultiRequest):
    return compute_similarity_multimatch(**req.model_dump())


class TwdtwRequest(BaseModel):
    clusters: List[int]
    ndvi_profiles: Dict[str, List[Optional[float]]]
    vh_profiles: Optional[Dict[str, List[Optional[float]]]] = None
    ref_id: int
    threshold: float = 0.15
    alpha: float = 1.5
    beta: float = 1.0
    mode: str = "ndvi"
    assignments: Dict[str, int] = Field(default_factory=dict)
    lock_assigned: bool = True
    areas: Dict[str, float] = Field(default_factory=dict)
    unscaled: bool = True
    is_scaled_data: bool = False


@app.post("/api/step2/twdtw")
def step2_twdtw(req: TwdtwRequest):
    try:
        return compute_twdtw_match(**req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class TwdtwMultiRequest(BaseModel):
    clusters: List[int]
    ndvi_profiles: Dict[str, List[Optional[float]]]
    vh_profiles: Optional[Dict[str, List[Optional[float]]]] = None
    refs: List[Dict[str, Any]]
    threshold: float = 0.15
    alpha: float = 1.5
    beta: float = 1.0
    mode: str = "ndvi"
    assignments: Dict[str, int] = Field(default_factory=dict)
    lock_assigned: bool = True
    unscaled: bool = True
    is_scaled_data: bool = False


@app.post("/api/step2/twdtw-multi")
def step2_twdtw_multi(req: TwdtwMultiRequest):
    return compute_twdtw_multimatch(**req.model_dump())


class SynthesizeRequest(BaseModel):
    clusters: List[int]
    ndvi_bands: List[str]
    ndvi_profiles: Dict[str, List[Optional[float]]]
    vh_bands: List[str] = Field(default_factory=list)
    vh_profiles: Optional[Dict[str, List[Optional[float]]]] = None
    assignments: Dict[str, int]
    crop_classes: List[Dict[str, Any]]
    max_depth: int = 4
    include_vh: bool = True
    unscaled: bool = True
    is_scaled_data: bool = False


@app.post("/api/step2/synthesize")
def step2_synthesize(req: SynthesizeRequest):
    try:
        return synthesize_decision_tree(**req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class ExportMappingRequest(BaseModel):
    format: str = "csv"  # csv | xlsx
    filename_prefix: str = "final_crop_mapping"
    clusters: List[int]
    assignments: Dict[str, int]
    crop_classes: List[Dict[str, Any]]
    ndvi_bands: List[str]
    ndvi_profiles: Dict[str, List[Optional[float]]]
    vh_bands: List[str] = Field(default_factory=list)
    vh_profiles: Dict[str, List[Optional[float]]] = Field(default_factory=dict)
    areas: Dict[str, float] = Field(default_factory=dict)
    methods: Dict[str, str] = Field(default_factory=dict)
    save_server_copy: bool = True


@app.post("/api/step2/export")
def step2_export(req: ExportMappingRequest):
    main_df, summary_df = build_export_dataframe(
        clusters=req.clusters,
        assignments=req.assignments,
        crop_classes=req.crop_classes,
        ndvi_bands=req.ndvi_bands,
        ndvi_profiles=req.ndvi_profiles,
        vh_bands=req.vh_bands,
        vh_profiles=req.vh_profiles,
        areas=req.areas,
        methods=req.methods,
    )
    safe_prefix = re.sub(r"[^A-Za-z0-9_-]+", "_", req.filename_prefix or "final_crop_mapping")
    if req.format.lower() == "xlsx":
        data = export_excel_bytes(main_df, summary_df)
        fname = f"{safe_prefix}.xlsx"
        if req.save_server_copy:
            with open(os.path.join(OUTPUT_DIR, fname), "wb") as f:
                f.write(data)
        return Response(
            content=data,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={
                "Content-Disposition": f'attachment; filename="{fname}"',
                "X-Saved-Path": os.path.join(OUTPUT_DIR, fname),
            },
        )
    csv_text = main_df.to_csv(index=False)
    fname = f"{safe_prefix}.csv"
    if req.save_server_copy:
        with open(os.path.join(OUTPUT_DIR, fname), "w", encoding="utf-8") as f:
            f.write(csv_text)
    return Response(
        content=csv_text,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{fname}"',
            "X-Saved-Path": os.path.join(OUTPUT_DIR, fname),
        },
    )


@app.post("/api/step2/save-for-step3")
def step2_save_for_step3(req: ExportMappingRequest):
    """Persist final mapping CSV + XLSX server-side so Step 3 can consume it with one click."""
    main_df, summary_df = build_export_dataframe(
        clusters=req.clusters,
        assignments=req.assignments,
        crop_classes=req.crop_classes,
        ndvi_bands=req.ndvi_bands,
        ndvi_profiles=req.ndvi_profiles,
        vh_bands=req.vh_bands,
        vh_profiles=req.vh_profiles,
        areas=req.areas,
        methods=req.methods,
    )
    safe_prefix = re.sub(r"[^A-Za-z0-9_-]+", "_", req.filename_prefix or "final_crop_mapping")
    csv_path = os.path.join(OUTPUT_DIR, f"{safe_prefix}.csv")
    xlsx_path = os.path.join(OUTPUT_DIR, f"{safe_prefix}.xlsx")
    main_df.to_csv(csv_path, index=False)
    with open(xlsx_path, "wb") as f:
        f.write(export_excel_bytes(main_df, summary_df))
    return {"csv_path": csv_path, "xlsx_path": xlsx_path, "summary": summary_df.to_dict(orient="records")}


# ── STEP 3: Integrate Final CSV/Excel -> Categorized Crop GeoTIFF ─────────────

@app.post("/api/step3/upload-raster")
async def step3_upload_raster(file: UploadFile = File(...)):
    path = _save_upload(file, "rasters")
    try:
        info = inspect_cluster_raster(path)
        return {k: v for k, v in info.items() if k != "cluster_counts"}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/step3/upload-mapping")
async def step3_upload_mapping(file: UploadFile = File(...)):
    path = _save_upload(file, "mappings")
    return {"mapping_path": path, "filename": os.path.basename(file.filename or path)}


class Step3ValidateRequest(BaseModel):
    tif_path: str
    mapping_path: str
    cluster_col: Optional[str] = None
    code_col: Optional[str] = None
    label_col: Optional[str] = None
    color_col: Optional[str] = None


@app.post("/api/step3/validate")
def step3_validate(req: Step3ValidateRequest):
    try:
        return validate_integration(
            _resolve_existing_path(req.tif_path),
            _resolve_existing_path(req.mapping_path),
            cluster_col=req.cluster_col,
            code_col=req.code_col,
            label_col=req.label_col,
            color_col=req.color_col,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class Step3RunRequest(BaseModel):
    tif_path: str
    mapping_path: str
    out_prefix: str = "Final_Crop_Map"
    fallback_code: int = 255
    cluster_col: Optional[str] = None
    code_col: Optional[str] = None
    label_col: Optional[str] = None
    color_col: Optional[str] = None


@app.post("/api/step3/integrate")
def step3_integrate(req: Step3RunRequest):
    tif_full = _resolve_existing_path(req.tif_path)
    map_full = _resolve_existing_path(req.mapping_path)
    safe_prefix = re.sub(r"[^A-Za-z0-9_-]+", "_", req.out_prefix or "Final_Crop_Map")

    def _task(tracker):
        out_sub = os.path.join(OUTPUT_DIR, f"cropmap_{safe_prefix}_{uuid.uuid4().hex[:6]}")
        return integrate_mapping_to_raster(
            tif_path=tif_full,
            csv_or_xlsx_path=map_full,
            out_dir=out_sub,
            out_prefix=safe_prefix,
            fallback_code=req.fallback_code,
            cluster_col=req.cluster_col,
            code_col=req.code_col,
            label_col=req.label_col,
            color_col=req.color_col,
            tracker=tracker,
        )

    job_id = jobs.submit(
        kind="step3_raster_integrate",
        fn=_task,
        weights={"load": 0.10, "remap": 0.75, "export": 0.15},
    )
    return {"job_id": job_id}


# ── STEP 4: Live District LULC Area Monitor & DES District Explorer ──────────

@app.post("/api/step4/upload-des")
async def step4_upload_des(file: UploadFile = File(...), strict_seasonal: bool = Form(True)):
    path = _save_upload(file, "des")
    try:
        res = load_and_clean_des_excel(path, strict_seasonal_indiv=strict_seasonal)
        res["file_path"] = path
        return res
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class Step4DesReloadRequest(BaseModel):
    file_path: str
    strict_seasonal: bool = True


@app.post("/api/step4/reload-des")
def step4_reload_des(req: Step4DesReloadRequest):
    full = _resolve_existing_path(req.file_path)
    try:
        res = load_and_clean_des_excel(full, strict_seasonal_indiv=req.strict_seasonal)
        res["file_path"] = full
        return res
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/step4/upload-live-raster")
async def step4_upload_live_raster(file: UploadFile = File(...)):
    path = _save_upload(file, "live_rasters")
    try:
        return inspect_live_raster(path)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class Step4InspectPathRequest(BaseModel):
    path: str


@app.post("/api/step4/inspect-live-raster-path")
def step4_inspect_live_raster_path(req: Step4InspectPathRequest):
    full = _resolve_existing_path(req.path)
    try:
        return inspect_live_raster(full)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/step4/inspect-live-shp-path")
def step4_inspect_live_shp_path(req: Step4InspectPathRequest):
    full = _resolve_existing_path(req.path)
    try:
        info = inspect_vector_file(full)
        return {"upload_path": full, **info}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class Step4LiveComputeRequest(BaseModel):
    raster_path: str
    shp_path: str
    state_field: Optional[str] = None
    state_val: Optional[str] = None
    dist_field: Optional[str] = None
    selected_districts: Optional[List[str]] = None
    code_col: Optional[str] = None
    unit: str = "ha"
    all_touched: bool = False
    prev_snapshot: Optional[Dict[str, Dict[str, float]]] = None


@app.post("/api/step4/compute-live")
def step4_compute_live(req: Step4LiveComputeRequest):
    r_full = _resolve_existing_path(req.raster_path)
    s_full = _resolve_existing_path(req.shp_path)
    try:
        return compute_live_district_areas(
            raster_path=r_full,
            shp_path=s_full,
            state_field=req.state_field,
            state_val=req.state_val,
            dist_field=req.dist_field,
            selected_districts=req.selected_districts,
            code_col=req.code_col,
            unit=req.unit,
            all_touched=req.all_touched,
            prev_snapshot=req.prev_snapshot,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


# ── Static Frontend Hosting ───────────────────────────────────────────────────
if os.path.exists(FRONTEND_DIR):
    app.mount("/static", StaticFiles(directory=FRONTEND_DIR), name="static")


@app.get("/")
def serve_index():
    index_path = os.path.join(FRONTEND_DIR, "index.html")
    if os.path.exists(index_path):
        return FileResponse(index_path)
    return JSONResponse({"message": "Crop Spectral Studio API is running. Frontend index.html not found."})
