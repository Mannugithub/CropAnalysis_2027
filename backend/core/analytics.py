"""
Vectorized spectral & phenology analysis engine for Step 2.
Replaces slow Tkinter/pure-Python loops in CropAnalysis.py and fixes ALL bugs:
1. Rule Filter: supports NDVI, VH, and derived phenology features (Peak, Slope, etc.)
   with IF / AND / OR / AND NOT boolean chains
2. Unified Similarity Matcher: single engine for preview, single-match, AND multi-match
   (fixes run_multi_match ignoring VH/Both mode, normalization, and scaling!)
3. Fast TWDTW Matcher: vectorized cost matrix + fast DP with configurable alpha & beta,
   optional VH fusion, warping path extraction, and multi-match
4. Logic Synthesizer: DecisionTree on raw NDVI (+ optional VH) + engineered features,
   accuracy report, feature importances, readable Python export, and auto-assign
"""
from __future__ import annotations

import operator
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

OPS = {
    "<": operator.lt,
    "<=": operator.le,
    ">": operator.gt,
    ">=": operator.ge,
    "==": operator.eq,
    "!=": operator.ne,
}


def _to_float_array(values: List[Optional[float]], fill: float = np.nan) -> np.ndarray:
    return np.array([fill if v is None else float(v) for v in values], dtype=np.float64)


def _scale_ndvi(arr: np.ndarray, unscaled: bool, is_scaled_data: bool) -> np.ndarray:
    """Convert scaled NDVI (e.g., 100..200) to (-1..1) only when requested and needed."""
    if unscaled and is_scaled_data:
        return (arr / 100.0) - 1.0
    return arr


def _impute_matrix(mat: np.ndarray) -> np.ndarray:
    """Replace NaN values column-wise with median (fallback 0.0)."""
    out = mat.copy()
    if not np.isnan(out).any():
        return out
    col_med = np.nanmedian(out, axis=0)
    col_med = np.where(np.isfinite(col_med), col_med, 0.0)
    rr, cc = np.where(np.isnan(out))
    out[rr, cc] = col_med[cc]
    return out


def _minmax_norm(mat: np.ndarray) -> np.ndarray:
    mn = float(np.nanmin(mat))
    mx = float(np.nanmax(mat))
    if not np.isfinite(mn) or not np.isfinite(mx) or (mx - mn) < 1e-8:
        return np.zeros_like(mat, dtype=np.float64)
    return (mat - mn) / (mx - mn)


def _build_matrices(
    clusters: List[int],
    ndvi_profiles: Dict[str, List[Optional[float]]],
    vh_profiles: Optional[Dict[str, List[Optional[float]]]],
    unscaled: bool,
    is_scaled_data: bool,
) -> Tuple[np.ndarray, Optional[np.ndarray], Dict[int, int]]:
    idx_map = {int(c): i for i, c in enumerate(clusters)}
    n_ndvi = max((len(ndvi_profiles.get(str(c), [])) for c in clusters), default=0)
    ndvi_mat = np.full((len(clusters), n_ndvi), np.nan, dtype=np.float64)
    for i, c in enumerate(clusters):
        vals = ndvi_profiles.get(str(c), [])
        if vals:
            ndvi_mat[i, : len(vals)] = _to_float_array(vals)
    ndvi_mat = _scale_ndvi(ndvi_mat, unscaled=unscaled, is_scaled_data=is_scaled_data)
    ndvi_mat = _impute_matrix(ndvi_mat) if n_ndvi > 0 else ndvi_mat

    vh_mat = None
    if vh_profiles:
        n_vh = max((len(vh_profiles.get(str(c), [])) for c in clusters), default=0)
        if n_vh > 0:
            vh_mat = np.full((len(clusters), n_vh), np.nan, dtype=np.float64)
            for i, c in enumerate(clusters):
                vals = vh_profiles.get(str(c), [])
                if vals:
                    vh_mat[i, : len(vals)] = _to_float_array(vals)
            vh_mat = _impute_matrix(vh_mat)
    return ndvi_mat, vh_mat, idx_map


def _derived_metrics(arr: np.ndarray) -> Dict[str, float]:
    """Derived phenology features for a 1D curve."""
    if arr.size == 0 or not np.isfinite(arr).any():
        return {
            "Peak_NDVI": 0.0,
            "Min_NDVI": 0.0,
            "Amplitude": 0.0,
            "Peak_Idx": 0.0,
            "Early_Mean": 0.0,
            "Late_Mean": 0.0,
            "Slope_Last2": 0.0,
        }
    clean = np.nan_to_num(arr, nan=float(np.nanmedian(arr)))
    third = max(1, len(clean) // 3)
    return {
        "Peak_NDVI": float(np.max(clean)),
        "Min_NDVI": float(np.min(clean)),
        "Amplitude": float(np.max(clean) - np.min(clean)),
        "Peak_Idx": float(np.argmax(clean)),
        "Early_Mean": float(np.mean(clean[:third])),
        "Late_Mean": float(np.mean(clean[-third:])),
        "Slope_Last2": float(clean[-1] - clean[-2]) if len(clean) >= 2 else 0.0,
    }


def apply_rule_filter(
    clusters: List[int],
    ndvi_bands: List[str],
    ndvi_profiles: Dict[str, List[Optional[float]]],
    vh_bands: List[str],
    vh_profiles: Optional[Dict[str, List[Optional[float]]]],
    rules: List[Dict[str, Any]],
    areas: Dict[str, float],
    unscaled: bool = True,
    is_scaled_data: bool = False,
) -> Dict[str, Any]:
    """Evaluate boolean rule chain (IF / AND / OR / AND NOT) across NDVI, VH, or derived features."""
    if not rules:
        return {"matches": [], "count": 0, "area_ha": 0.0}

    ndvi_mat, vh_mat, idx_map = _build_matrices(clusters, ndvi_profiles, vh_profiles, unscaled, is_scaled_data)
    ndvi_lookup = {b.lower(): i for i, b in enumerate(ndvi_bands)}
    vh_lookup = {b.lower(): i for i, b in enumerate(vh_bands)}

    matches: List[int] = []
    for cid in clusters:
        row_i = idx_map[int(cid)]
        n_row = ndvi_mat[row_i]
        v_row = vh_mat[row_i] if vh_mat is not None else np.array([])
        derived = _derived_metrics(n_row)

        result = False
        valid = True
        for ri, rule in enumerate(rules):
            logic = str(rule.get("logic", "IF" if ri == 0 else "AND")).upper()
            series = str(rule.get("series", "ndvi")).lower()
            band = str(rule.get("band", ""))
            op_str = str(rule.get("op", ">="))
            try:
                thresh = float(rule.get("value", 0.0))
            except (TypeError, ValueError):
                valid = False
                break

            op_fn = OPS.get(op_str)
            if not op_fn:
                valid = False
                break

            bl = band.lower()
            actual: Optional[float] = None
            if series == "derived" or band in derived:
                actual = derived.get(band)
            elif series == "vh" and bl in vh_lookup and v_row.size > vh_lookup[bl]:
                actual = float(v_row[vh_lookup[bl]])
            elif bl in ndvi_lookup and n_row.size > ndvi_lookup[bl]:
                actual = float(n_row[ndvi_lookup[bl]])
            elif bl in vh_lookup and v_row.size > vh_lookup[bl]:
                actual = float(v_row[vh_lookup[bl]])

            if actual is None or not np.isfinite(actual):
                valid = False
                break

            cond = bool(op_fn(actual, thresh))
            if ri == 0 or logic == "IF":
                result = cond
            elif logic == "AND":
                result = result and cond
            elif logic == "OR":
                result = result or cond
            elif logic == "AND NOT":
                result = result and (not cond)

        if valid and result:
            matches.append(int(cid))

    total_area = round(sum(float(areas.get(str(c), 0.0)) for c in matches), 2)
    return {"matches": matches, "count": len(matches), "area_ha": total_area}


def _compute_vector_distance(
    mat: np.ndarray,
    ref_vec: np.ndarray,
    metric: str = "mae",
    weights: Optional[np.ndarray] = None,
) -> np.ndarray:
    """Compute distance vector (smaller = more similar) between every row in mat and ref_vec."""
    metric = (metric or "mae").lower()
    diff = np.abs(mat - ref_vec[None, :])

    if metric == "rmse":
        sq = (mat - ref_vec[None, :]) ** 2
        if weights is not None:
            return np.sqrt(np.maximum(sq @ weights, 0.0))
        return np.sqrt(np.mean(sq, axis=1))

    if metric in ("cosine", "shape", "pearson"):
        # Pearson correlation distance (1 - r) / 2 in [0, 1] -> captures phenology shape even if amplitude shifts!
        if weights is not None:
            w = weights[None, :]
            mc = mat - np.sum(mat * w, axis=1, keepdims=True)
            rc = ref_vec - float(np.sum(ref_vec * weights))
            num = np.sum(mc * rc[None, :] * w, axis=1)
            den = np.sqrt(np.sum((mc ** 2) * w, axis=1) * float(np.sum((rc ** 2) * weights)))
        else:
            mc = mat - np.mean(mat, axis=1, keepdims=True)
            rc = ref_vec - np.mean(ref_vec)
            num = np.sum(mc * rc[None, :], axis=1)
            den = np.sqrt(np.sum(mc ** 2, axis=1) * float(np.sum(rc ** 2)))
        with np.errstate(divide="ignore", invalid="ignore"):
            corr = np.where(den > 1e-10, num / den, 0.0)
        return np.clip((1.0 - corr) * 0.5, 0.0, 1.0)

    if metric == "hybrid":
        # 50% amplitude MAE + 50% shape correlation distance (best for real crop separation!)
        mae = (diff @ weights) if weights is not None else np.mean(diff, axis=1)
        shape_d = _compute_vector_distance(mat, ref_vec, metric="cosine", weights=weights)
        # Scale MAE roughly into [0,1] if data range > 1.5
        span = float(np.nanmax(mat) - np.nanmin(mat))
        mae_n = mae / span if span > 1.0 else mae
        return 0.55 * mae_n + 0.45 * shape_d

    # Default: MAE
    if weights is not None:
        return diff @ weights
    return np.mean(diff, axis=1)


def _pairwise_similarity_dist(
    ref_idx: Optional[int],
    ndvi_mat: np.ndarray,
    vh_mat: Optional[np.ndarray],
    mode: str,
    weights: Optional[List[float]],
    unscaled: bool,
    is_scaled_data: bool,
    threshold: float,
    metric: str = "mae",
    ref_ndvi_vec: Optional[np.ndarray] = None,
    ref_vh_vec: Optional[np.ndarray] = None,
) -> Tuple[np.ndarray, float]:
    """
    Unified similarity distance calculator shared by single AND multi-match.
    Supports matching against either a cluster ID (ref_idx) OR a custom prototype vector (e.g., crop mean).
    Returns (distances_per_cluster, effective_threshold).
    """
    mode = mode.lower()
    metric = (metric or "mae").lower()
    use_vh = (vh_mat is not None and vh_mat.shape[1] > 0)
    has_ndvi = ndvi_mat.shape[1] > 0

    w_ndvi = None
    if weights and has_ndvi and len(weights) == ndvi_mat.shape[1]:
        w_arr = np.maximum(np.array(weights, dtype=np.float64), 0.0)
        if w_arr.sum() > 0:
            w_ndvi = w_arr / w_arr.sum()

    n_ref = ref_ndvi_vec if ref_ndvi_vec is not None else (ndvi_mat[ref_idx] if (ref_idx is not None and has_ndvi) else None)
    v_ref = ref_vh_vec if ref_vh_vec is not None else (vh_mat[ref_idx] if (ref_idx is not None and use_vh and vh_mat is not None) else None)

    if mode == "both" and has_ndvi and use_vh and n_ref is not None and v_ref is not None and vh_mat is not None:
        n_mn, n_mx = float(np.nanmin(ndvi_mat)), float(np.nanmax(ndvi_mat))
        v_mn, v_mx = float(np.nanmin(vh_mat)), float(np.nanmax(vh_mat))
        n_span = (n_mx - n_mn) if (n_mx - n_mn) > 1e-8 else 1.0
        v_span = (v_mx - v_mn) if (v_mx - v_mn) > 1e-8 else 1.0
        n_norm = (ndvi_mat - n_mn) / n_span
        nr_norm = (n_ref - n_mn) / n_span
        v_norm = (vh_mat - v_mn) / v_span
        vr_norm = (v_ref - v_mn) / v_span
        dn = _compute_vector_distance(n_norm, nr_norm, metric=metric, weights=w_ndvi)
        dv = _compute_vector_distance(v_norm, vr_norm, metric=metric, weights=None)
        dists = 0.5 * (dn + dv)
        eff_thresh = threshold if (unscaled or threshold <= 1.0) else threshold / 100.0
        return dists, eff_thresh

    if mode == "vh" and use_vh and v_ref is not None and vh_mat is not None:
        return _compute_vector_distance(vh_mat, v_ref, metric=metric, weights=None), threshold

    if has_ndvi and n_ref is not None:
        return _compute_vector_distance(ndvi_mat, n_ref, metric=metric, weights=w_ndvi), threshold

    if vh_mat is not None and v_ref is not None:
        return _compute_vector_distance(vh_mat, v_ref, metric=metric, weights=None), threshold
    raise ValueError("No spectral features available to compute similarity.")


def compute_similarity_match(
    clusters: List[int],
    ndvi_profiles: Dict[str, List[Optional[float]]],
    vh_profiles: Optional[Dict[str, List[Optional[float]]]],
    ref_id: Optional[int] = None,
    threshold: float = 0.08,
    mode: str = "both",
    metric: str = "hybrid",
    weights: Optional[List[float]] = None,
    assignments: Optional[Dict[str, int]] = None,
    lock_assigned: bool = True,
    areas: Optional[Dict[str, float]] = None,
    unscaled: bool = True,
    is_scaled_data: bool = False,
    ref_ndvi_profile: Optional[List[Optional[float]]] = None,
    ref_vh_profile: Optional[List[Optional[float]]] = None,
) -> Dict[str, Any]:
    ndvi_mat, vh_mat, idx_map = _build_matrices(clusters, ndvi_profiles, vh_profiles, unscaled, is_scaled_data)

    ref_idx: Optional[int] = None
    ref_n_vec: Optional[np.ndarray] = None
    ref_v_vec: Optional[np.ndarray] = None

    if ref_ndvi_profile is not None and len(ref_ndvi_profile) == ndvi_mat.shape[1]:
        arr = _scale_ndvi(_to_float_array(ref_ndvi_profile), unscaled=unscaled, is_scaled_data=is_scaled_data)
        col_med = np.nanmedian(ndvi_mat, axis=0) if ndvi_mat.shape[0] else np.zeros_like(arr)
        ref_n_vec = np.where(np.isfinite(arr), arr, col_med)
    if ref_vh_profile is not None and vh_mat is not None and len(ref_vh_profile) == vh_mat.shape[1]:
        arr = _to_float_array(ref_vh_profile)
        col_med = np.nanmedian(vh_mat, axis=0) if vh_mat.shape[0] else np.zeros_like(arr)
        ref_v_vec = np.where(np.isfinite(arr), arr, col_med)

    if ref_n_vec is None and ref_v_vec is None:
        if ref_id is None or int(ref_id) not in idx_map:
            raise ValueError(f"Reference cluster {ref_id} not found.")
        ref_idx = idx_map[int(ref_id)]

    dists, eff_thresh = _pairwise_similarity_dist(
        ref_idx, ndvi_mat, vh_mat, mode, weights, unscaled, is_scaled_data, threshold,
        metric=metric, ref_ndvi_vec=ref_n_vec, ref_vh_vec=ref_v_vec,
    )

    assignments = assignments or {}
    areas = areas or {}
    matches = []
    scores = {}
    ranked = []
    for i, cid in enumerate(clusters):
        cid_i = int(cid)
        is_ref = ref_id is not None and ref_n_vec is None and cid_i == int(ref_id)
        is_locked = lock_assigned and (not is_ref) and int(assignments.get(str(cid_i), 0)) != 0
        if is_locked:
            continue
        d = float(dists[i])
        scores[str(cid_i)] = round(d, 5)
        is_match = is_ref or d <= eff_thresh
        ranked.append({
            "cluster_id": cid_i,
            "distance": round(d, 5),
            "area_ha": round(float(areas.get(str(cid_i), 0.0)), 2),
            "matched": is_match,
            "is_ref": is_ref,
            "current_code": int(assignments.get(str(cid_i), 0)),
        })
        if is_match:
            matches.append(cid_i)

    ranked.sort(key=lambda r: (0 if r["is_ref"] else 1, r["distance"]))
    total_ha = round(sum(float(areas.get(str(c), 0.0)) for c in matches), 2)
    return {
        "reference_id": int(ref_id) if ref_id is not None else None,
        "metric": metric,
        "effective_threshold": round(eff_thresh, 5),
        "matches": matches,
        "count": len(matches),
        "area_ha": total_ha,
        "distances": scores,
        "ranked": ranked,
    }


def compute_similarity_multimatch(
    clusters: List[int],
    ndvi_profiles: Dict[str, List[Optional[float]]],
    vh_profiles: Optional[Dict[str, List[Optional[float]]]],
    refs: List[Dict[str, Any]],  # [{"ref_id": int, "target_code": int}, ...]
    threshold: float,
    mode: str = "both",
    metric: str = "hybrid",
    weights: Optional[List[float]] = None,
    assignments: Optional[Dict[str, int]] = None,
    lock_assigned: bool = True,
    unscaled: bool = True,
    is_scaled_data: bool = False,
) -> Dict[str, Any]:
    """Fixed Multi-Match: uses exact same metric, mode, VH fusion, weights, and normalization as preview!"""
    if not refs:
        return {"updates": {}, "assigned_count": 0}
    ndvi_mat, vh_mat, idx_map = _build_matrices(clusters, ndvi_profiles, vh_profiles, unscaled, is_scaled_data)
    assignments = assignments or {}

    ref_dists = []
    eff_thresh = threshold
    for ref in refs:
        rid = ref.get("ref_id")
        r_idx = idx_map.get(int(rid)) if (rid is not None and int(rid) in idx_map) else None
        r_nv = None
        if ref.get("ref_ndvi_profile") and len(ref["ref_ndvi_profile"]) == ndvi_mat.shape[1]:
            arr = _scale_ndvi(_to_float_array(ref["ref_ndvi_profile"]), unscaled=unscaled, is_scaled_data=is_scaled_data)
            r_nv = np.where(np.isfinite(arr), arr, np.nanmedian(ndvi_mat, axis=0))
        r_vv = None
        if ref.get("ref_vh_profile") and vh_mat is not None and len(ref["ref_vh_profile"]) == vh_mat.shape[1]:
            arr = _to_float_array(ref["ref_vh_profile"])
            r_vv = np.where(np.isfinite(arr), arr, np.nanmedian(vh_mat, axis=0))
        if r_idx is None and r_nv is None and r_vv is None:
            continue
        d, eff_thresh = _pairwise_similarity_dist(
            r_idx, ndvi_mat, vh_mat, mode, weights, unscaled, is_scaled_data, threshold,
            metric=metric, ref_ndvi_vec=r_nv, ref_vh_vec=r_vv,
        )
        ref_dists.append((rid, int(ref["target_code"]), d))

    if not ref_dists:
        return {"updates": {}, "assigned_count": 0}

    updates: Dict[str, int] = {}
    for i, cid in enumerate(clusters):
        key = str(int(cid))
        if lock_assigned and int(assignments.get(key, 0)) != 0:
            continue
        best_code = None
        best_d = float("inf")
        for _, tcode, d_arr in ref_dists:
            dv = float(d_arr[i])
            if dv <= eff_thresh and dv < best_d:
                best_d = dv
                best_code = tcode
        if best_code is not None:
            updates[key] = best_code

    return {
        "updates": updates,
        "assigned_count": len(updates),
        "effective_threshold": round(eff_thresh, 5),
        "metric": metric,
    }


def _twdtw_single(
    series_a: np.ndarray,
    series_b: np.ndarray,
    alpha: float,
    beta: float,
    weight_mat: np.ndarray,
    return_path: bool = False,
) -> Tuple[float, Optional[List[List[int]]]]:
    n = series_a.shape[0]
    m = series_b.shape[0]
    cost = np.abs(series_a[:, None] - series_b[None, :]) * weight_mat
    D = np.full((n + 1, m + 1), np.inf, dtype=np.float64)
    D[0, 0] = 0.0
    for i in range(1, n + 1):
        ci = cost[i - 1]
        prev_row = D[i - 1]
        cur_row = D[i]
        for j in range(1, m + 1):
            cur_row[j] = ci[j - 1] + min(prev_row[j], cur_row[j - 1], prev_row[j - 1])

    dist = float(D[n, m]) / max(1, (n + m) / 2.0)  # length-normalized TWDTW distance
    if not return_path:
        return dist, None

    path = []
    i, j = n, m
    while i > 0 or j > 0:
        path.append([i - 1, j - 1])
        if i == 1 and j == 1:
            break
        if i == 1:
            j -= 1
        elif j == 1:
            i -= 1
        else:
            steps = (D[i - 1, j - 1], D[i - 1, j], D[i, j - 1])
            idx = int(np.argmin(steps))
            if idx == 0:
                i -= 1
                j -= 1
            elif idx == 1:
                i -= 1
            else:
                j -= 1
    path.reverse()
    return dist, path


def _time_weight_matrix(n: int, m: int, alpha: float, beta: float) -> np.ndarray:
    t_diff = np.abs(np.arange(n)[:, None] - np.arange(m)[None, :])
    return 1.0 + (1.0 / (1.0 + np.exp(-alpha * (t_diff - beta))))


def compute_twdtw_match(
    clusters: List[int],
    ndvi_profiles: Dict[str, List[Optional[float]]],
    vh_profiles: Optional[Dict[str, List[Optional[float]]]],
    ref_id: int,
    threshold: float,
    alpha: float = 1.5,
    beta: float = 1.0,
    mode: str = "ndvi",
    assignments: Optional[Dict[str, int]] = None,
    lock_assigned: bool = True,
    areas: Optional[Dict[str, float]] = None,
    unscaled: bool = True,
    is_scaled_data: bool = False,
) -> Dict[str, Any]:
    ndvi_mat, vh_mat, idx_map = _build_matrices(clusters, ndvi_profiles, vh_profiles, unscaled, is_scaled_data)
    if int(ref_id) not in idx_map:
        raise ValueError(f"Reference cluster {ref_id} not found.")
    ref_idx = idx_map[int(ref_id)]
    mode = mode.lower()
    use_vh = (vh_mat is not None and vh_mat.shape[1] > 0)
    has_ndvi = ndvi_mat.shape[1] > 0

    n_mat = _minmax_norm(ndvi_mat) if (mode == "both" and has_ndvi and use_vh) else ndvi_mat
    v_mat = _minmax_norm(vh_mat) if (mode == "both" and has_ndvi and use_vh) else vh_mat  # type: ignore[arg-type]
    eff_thresh = threshold if (mode != "both" or unscaled or threshold <= 1.0) else threshold / 100.0

    w_ndvi = _time_weight_matrix(n_mat.shape[1], n_mat.shape[1], alpha, beta) if has_ndvi else None
    w_vh = _time_weight_matrix(v_mat.shape[1], v_mat.shape[1], alpha, beta) if (use_vh and v_mat is not None) else None

    assignments = assignments or {}
    areas = areas or {}
    matches = []
    scores = {}
    paths = {}

    for i, cid in enumerate(clusters):
        cid_i = int(cid)
        is_locked = lock_assigned and cid_i != int(ref_id) and int(assignments.get(str(cid_i), 0)) != 0
        if is_locked:
            continue

        if mode == "both" and has_ndvi and use_vh and v_mat is not None and w_ndvi is not None and w_vh is not None:
            dn, path = _twdtw_single(n_mat[ref_idx], n_mat[i], alpha, beta, w_ndvi, return_path=(cid_i != int(ref_id)))
            dv, _ = _twdtw_single(v_mat[ref_idx], v_mat[i], alpha, beta, w_vh, return_path=False)
            d = 0.5 * (dn + dv)
        elif mode == "vh" and use_vh and v_mat is not None and w_vh is not None:
            d, path = _twdtw_single(v_mat[ref_idx], v_mat[i], alpha, beta, w_vh, return_path=(cid_i != int(ref_id)))
        else:
            assert w_ndvi is not None
            d, path = _twdtw_single(n_mat[ref_idx], n_mat[i], alpha, beta, w_ndvi, return_path=(cid_i != int(ref_id)))

        scores[str(cid_i)] = round(d, 5)
        if cid_i == int(ref_id) or d <= eff_thresh:
            matches.append(cid_i)
            if path and len(paths) < 25:  # keep payload light for plotting top warping paths
                paths[str(cid_i)] = path

    total_ha = round(sum(float(areas.get(str(c), 0.0)) for c in matches), 2)
    return {
        "reference_id": int(ref_id),
        "effective_threshold": round(eff_thresh, 5),
        "matches": matches,
        "count": len(matches),
        "area_ha": total_ha,
        "distances": scores,
        "warping_paths": paths,
    }


def compute_twdtw_multimatch(
    clusters: List[int],
    ndvi_profiles: Dict[str, List[Optional[float]]],
    vh_profiles: Optional[Dict[str, List[Optional[float]]]],
    refs: List[Dict[str, Any]],
    threshold: float,
    alpha: float = 1.5,
    beta: float = 1.0,
    mode: str = "ndvi",
    assignments: Optional[Dict[str, int]] = None,
    lock_assigned: bool = True,
    unscaled: bool = True,
    is_scaled_data: bool = False,
) -> Dict[str, Any]:
    if not refs:
        return {"updates": {}, "assigned_count": 0}
    assignments = assignments or {}
    best_map: Dict[str, Tuple[float, int]] = {}
    eff_thresh = threshold

    for ref in refs:
        res = compute_twdtw_match(
            clusters=clusters,
            ndvi_profiles=ndvi_profiles,
            vh_profiles=vh_profiles,
            ref_id=int(ref["ref_id"]),
            threshold=threshold,
            alpha=alpha,
            beta=beta,
            mode=mode,
            assignments=assignments,
            lock_assigned=lock_assigned,
            unscaled=unscaled,
            is_scaled_data=is_scaled_data,
        )
        eff_thresh = res["effective_threshold"]
        tcode = int(ref["target_code"])
        for cid in res["matches"]:
            key = str(cid)
            if lock_assigned and int(assignments.get(key, 0)) != 0:
                continue
            d = res["distances"].get(key, float("inf"))
            if key not in best_map or d < best_map[key][0]:
                best_map[key] = (d, tcode)

    updates = {k: v[1] for k, v in best_map.items()}
    return {"updates": updates, "assigned_count": len(updates), "effective_threshold": eff_thresh}


def synthesize_decision_tree(
    clusters: List[int],
    ndvi_bands: List[str],
    ndvi_profiles: Dict[str, List[Optional[float]]],
    vh_bands: List[str],
    vh_profiles: Optional[Dict[str, List[Optional[float]]]],
    assignments: Dict[str, int],
    crop_classes: List[Dict[str, Any]],
    max_depth: int = 4,
    include_vh: bool = True,
    unscaled: bool = True,
    is_scaled_data: bool = False,
) -> Dict[str, Any]:
    """Train a readable Decision Tree on manually assigned clusters (NDVI + optional VH + phenology features)."""
    from sklearn.tree import DecisionTreeClassifier, _tree

    ndvi_mat, vh_mat, idx_map = _build_matrices(clusters, ndvi_profiles, vh_profiles, unscaled, is_scaled_data)
    use_vh = include_vh and (vh_mat is not None and vh_mat.shape[1] > 0)

    feature_names = list(ndvi_bands)
    if use_vh:
        feature_names += list(vh_bands)
    feature_names += ["Peak_NDVI", "Min_NDVI", "Amplitude", "Peak_Idx", "Early_Mean", "Late_Mean", "Slope_Last2"]

    def _featurize(row_i: int) -> List[float]:
        n_row = ndvi_mat[row_i]
        feats = n_row.tolist()
        if use_vh and vh_mat is not None:
            feats += vh_mat[row_i].tolist()
        d = _derived_metrics(n_row)
        feats += [d["Peak_NDVI"], d["Min_NDVI"], d["Amplitude"], d["Peak_Idx"], d["Early_Mean"], d["Late_Mean"], d["Slope_Last2"]]
        return feats

    X_train, y_train = [], []
    class_names = {int(c["code"]): c["name"] for c in crop_classes}
    for cid in clusters:
        code = int(assignments.get(str(cid), 0))
        if code != 0:
            X_train.append(_featurize(idx_map[int(cid)]))
            y_train.append(code)

    if len(X_train) < 2:
        raise ValueError("Please assign at least 2 clusters (ideally across 2+ crop classes) before synthesizing rules.")

    clf = DecisionTreeClassifier(max_depth=max(1, min(10, int(max_depth))), random_state=42)
    clf.fit(np.array(X_train, dtype=np.float64), np.array(y_train, dtype=np.int64))
    train_acc = float(clf.score(np.array(X_train, dtype=np.float64), np.array(y_train, dtype=np.int64)))

    # Convert tree to clean Python code
    tree_ = clf.tree_
    feat_lookup = [
        feature_names[i] if i != _tree.TREE_UNDEFINED else "undefined" for i in tree_.feature
    ]
    lines = [
        "def identify_crop(features):",
        '    """Auto-synthesized decision tree rule function."""',
    ]

    def _recurse(node: int, depth: int) -> None:
        indent = "    " * depth
        if tree_.feature[node] != _tree.TREE_UNDEFINED:
            fname = feat_lookup[node]
            thr = float(tree_.threshold[node])
            lines.append(f"{indent}if features['{fname}'] <= {thr:.4f}:")
            _recurse(int(tree_.children_left[node]), depth + 1)
            lines.append(f"{indent}else:  # {fname} > {thr:.4f}")
            _recurse(int(tree_.children_right[node]), depth + 1)
        else:
            cls_idx = int(np.argmax(tree_.value[node][0]))
            code = int(clf.classes_[cls_idx])
            name = class_names.get(code, f"Class {code}")
            lines.append(f"{indent}return {code}, {name!r}")

    _recurse(0, 1)
    code_str = "\n".join(lines)

    # Predict unassigned clusters
    predictions: Dict[str, int] = {}
    for cid in clusters:
        key = str(int(cid))
        if int(assignments.get(key, 0)) == 0:
            pred = int(clf.predict([_featurize(idx_map[int(cid)])])[0])
            predictions[key] = pred

    # Feature importances
    importances = sorted(
        [
            {"feature": fname, "importance": round(float(imp), 4)}
            for fname, imp in zip(feature_names, clf.feature_importances_)
            if imp > 0.001
        ],
        key=lambda x: x["importance"],
        reverse=True,
    )

    return {
        "train_samples": len(X_train),
        "unique_classes": int(len(clf.classes_)),
        "train_accuracy": round(train_acc, 4),
        "python_code": code_str,
        "predictions": predictions,
        "unassigned_predicted_count": len(predictions),
        "feature_importances": importances,
    }
