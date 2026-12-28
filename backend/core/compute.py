"""
Shared compute utilities adapted from the Kaggle GPU reference notebook:
- CUDA / CuPy auto-detection with graceful CPU fallback
- Tuned GDAL/VSI environment for fast unsigned S3 / HTTPS COG streaming
- Block-striped raster constants (BLOCK=512)
- Weighted Progress tracker with IST timestamps, rate-limiting, and ETA
- Thread-safe background JobManager for FastAPI polling
"""
from __future__ import annotations

import os
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional

import numpy as np

# Standard raster streaming block size (keeps RAM flat even on 100M+ px districts)
BLOCK = 512
NODATA_OUT = 255
IST = timezone(timedelta(hours=5, minutes=30))

# Proven GDAL environment settings for fast cloud-native COG reads
GDAL_ENV: Dict[str, str] = {
    "AWS_NO_SIGN_REQUEST": "YES",
    "AWS_REGION": "us-west-2",
    "AWS_S3_ENDPOINT": "s3.us-west-2.amazonaws.com",
    "AWS_VIRTUAL_HOSTING": "FALSE",
    "GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR",
    "CPL_VSIL_CURL_ALLOWED_EXTENSIONS": ".tif,.tiff,.jp2",
    "GDAL_HTTP_MAX_RETRY": "5",
    "GDAL_HTTP_RETRY_DELAY": "2",
    "VSI_CACHE": "TRUE",
    "VSI_CACHE_SIZE": "67108864",  # 64 MB per thread
}

# Optional CuPy detection (never crashes on CPU-only machines)
try:
    import cupy as cp  # type: ignore

    HAS_CUPY = bool(cp.cuda.runtime.getDeviceCount() > 0)
except Exception:
    cp = None
    HAS_CUPY = False


def detect_gpu() -> Dict[str, Any]:
    """Probe available GPU acceleration for XGBoost and CuPy."""
    info: Dict[str, Any] = {
        "has_cupy": HAS_CUPY,
        "has_cuda_xgb": False,
        "device_name": "CPU",
        "mode": "cpu",
    }

    if HAS_CUPY and cp is not None:
        try:
            props = cp.cuda.runtime.getDeviceProperties(0)
            raw_name = props.get("name", b"CUDA GPU")
            info["device_name"] = (
                raw_name.decode("utf-8", errors="ignore")
                if isinstance(raw_name, (bytes, bytearray))
                else str(raw_name)
            )
            info["mode"] = "cuda_cupy"
        except Exception:
            pass

    try:
        from xgboost import XGBClassifier  # type: ignore

        test = XGBClassifier(n_estimators=2, tree_method="hist", device="cuda")
        test.fit(np.zeros((8, 4), dtype=np.float32), np.array([0, 1] * 4))
        info["has_cuda_xgb"] = True
        if info["mode"] == "cpu":
            info["mode"] = "cuda_xgb"
            info["device_name"] = "CUDA GPU"
    except Exception:
        info["has_cuda_xgb"] = False

    return info


def dequantize_aef_cpu(x: np.ndarray) -> np.ndarray:
    """Dequantize AlphaEarth int8 embeddings to float32."""
    xf = x.astype(np.float32)
    return (xf / 127.5) ** 2 * np.sign(xf)


def dequantize_aef_gpu(x: np.ndarray):
    """Dequantize AlphaEarth int8 embeddings directly on CUDA GPU via CuPy."""
    xg = cp.asarray(x, dtype=cp.float32)
    return (xg / 127.5) ** 2 * cp.sign(xg)


def now_ist_str() -> str:
    return datetime.now(IST).strftime("%H:%M:%S IST")


def fmt_duration(seconds: Optional[float]) -> str:
    if seconds is None:
        return "calculating..."
    sec = int(max(seconds, 0))
    return f"{sec // 3600:02d}:{(sec % 3600) // 60:02d}:{sec % 60:02d}"


class ProgressTracker:
    """Weighted multi-stage progress tracker with ETA and optional callback."""

    def __init__(
        self,
        weights: Dict[str, float],
        on_update: Optional[Callable[[Dict[str, Any]], None]] = None,
        min_interval_sec: float = 0.5,
    ):
        total = sum(weights.values()) or 1.0
        self.weights = {k: v / total for k, v in weights.items()}
        self.stages = list(self.weights.keys())
        self.on_update = on_update
        self.min_interval_sec = min_interval_sec

        self.t0 = time.time()
        self.current_stage: Optional[str] = None
        self.base = 0.0
        self._last_emit = 0.0
        self.percent = 0.0
        self.note = ""
        self.logs: List[str] = []
        self._lock = threading.Lock()

    def log(self, message: str) -> None:
        line = f"[{now_ist_str()}] {message}"
        with self._lock:
            self.logs.append(line)
            if len(self.logs) > 200:
                self.logs = self.logs[-200:]
        if self.on_update:
            self.on_update(self.snapshot())

    def start(self, stage: str, note: str = "") -> None:
        with self._lock:
            self.current_stage = stage
            idx = self.stages.index(stage)
            self.base = sum(self.weights[s] for s in self.stages[:idx])
        self.update(0.0, note=note, force=True)

    def update(self, frac: float, note: str = "", force: bool = False) -> None:
        now = time.time()
        with self._lock:
            if not force and (now - self._last_emit) < self.min_interval_sec and frac < 1.0:
                return
            self._last_emit = now
            stage = self.current_stage or self.stages[0]
            w = self.weights.get(stage, 1.0)
            p = min(max(self.base + w * frac, 0.0), 1.0)
            self.percent = round(p * 100.0, 1)
            self.note = note
            if note and force:
                self.logs.append(f"[{now_ist_str()}] [{stage}] {note}")
                if len(self.logs) > 200:
                    self.logs = self.logs[-200:]
        if self.on_update:
            self.on_update(self.snapshot())

    def snapshot(self) -> Dict[str, Any]:
        with self._lock:
            elapsed = time.time() - self.t0
            p = self.percent / 100.0
            eta = elapsed * (1.0 - p) / p if p > 0.01 else None
            return {
                "percent": self.percent,
                "stage": self.current_stage or "init",
                "note": self.note,
                "elapsed_sec": round(elapsed, 1),
                "elapsed_fmt": fmt_duration(elapsed),
                "eta_fmt": fmt_duration(eta) if eta is not None else "calculating...",
                "logs": list(self.logs[-40:]),
            }


class JobManager:
    """Simple in-memory thread pool job manager with real-time progress snapshots."""

    def __init__(self, max_workers: int = 2):
        self._executor = ThreadPoolExecutor(max_workers=max_workers)
        self._jobs: Dict[str, Dict[str, Any]] = {}
        self._lock = threading.Lock()

    def submit(
        self,
        kind: str,
        fn: Callable[..., Dict[str, Any]],
        weights: Dict[str, float],
        **kwargs: Any,
    ) -> str:
        job_id = uuid.uuid4().hex[:12]
        with self._lock:
            self._jobs[job_id] = {
                "job_id": job_id,
                "kind": kind,
                "status": "queued",
                "created_at": datetime.now(IST).isoformat(),
                "progress": {
                    "percent": 0.0,
                    "stage": "queued",
                    "note": "Waiting to start...",
                    "elapsed_sec": 0.0,
                    "elapsed_fmt": "00:00:00",
                    "eta_fmt": "calculating...",
                    "logs": [],
                },
                "result": None,
                "error": None,
            }

        def _on_update(snap: Dict[str, Any]) -> None:
            with self._lock:
                if job_id in self._jobs:
                    self._jobs[job_id]["progress"] = snap

        def _runner() -> None:
            tracker = ProgressTracker(weights=weights, on_update=_on_update)
            with self._lock:
                self._jobs[job_id]["status"] = "running"
            try:
                result = fn(tracker=tracker, **kwargs)
                tracker.update(1.0, note="Completed", force=True)
                with self._lock:
                    self._jobs[job_id]["status"] = "completed"
                    self._jobs[job_id]["result"] = result
                    self._jobs[job_id]["progress"] = tracker.snapshot()
            except Exception as exc:
                tb = traceback.format_exc()
                tracker.log(f"ERROR: {exc}")
                with self._lock:
                    self._jobs[job_id]["status"] = "failed"
                    self._jobs[job_id]["error"] = str(exc)
                    self._jobs[job_id]["traceback"] = tb
                    self._jobs[job_id]["progress"] = tracker.snapshot()

        self._executor.submit(_runner)
        return job_id

    def get(self, job_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            job = self._jobs.get(job_id)
            return dict(job) if job else None

    def list_jobs(self) -> List[Dict[str, Any]]:
        with self._lock:
            return [
                {
                    "job_id": j["job_id"],
                    "kind": j["kind"],
                    "status": j["status"],
                    "percent": j["progress"]["percent"],
                    "stage": j["progress"]["stage"],
                    "created_at": j["created_at"],
                }
                for j in sorted(
                    self._jobs.values(),
                    key=lambda x: x["created_at"],
                    reverse=True,
                )
            ]


# Apply GDAL defaults to process env lazily when needed
def apply_gdal_env() -> Dict[str, str]:
    for k, v in GDAL_ENV.items():
        os.environ.setdefault(k, v)
    return dict(GDAL_ENV)
