"""
Domain presets extracted from the user's Haryana Rabi GEE script
and CropAnalysis.py reference application.
"""
from __future__ import annotations

from datetime import date, timedelta
from typing import Any, Dict, List

DEFAULT_CROP_CLASSES: List[Dict[str, Any]] = [
    {"code": 0, "name": "Unassigned Fallow", "color": "#5f6c7b"},
    {"code": 1, "name": "Wheat (Late high peak)", "color": "#2ecc71"},
    {"code": 2, "name": "Mustard (Early peak)", "color": "#f1c40f"},
    {"code": 3, "name": "Gram / Chickpea", "color": "#e67e22"},
    {"code": 4, "name": "Other Rabi Crop", "color": "#3498db"},
    {"code": 5, "name": "Non-Agricultural / Waste", "color": "#95a5a6"},
]

BATCH_PALETTE: List[str] = [
    "#ff5c77",
    "#38d39f",
    "#ffd166",
    "#5c9dff",
    "#ff9f43",
    "#c084fc",
    "#22d3ee",
    "#f472b6",
    "#a3e635",
    "#fda4af",
]

# Season fortnight templates matching GEE code_unsup_code_HR.js
def build_fortnights(season: str = "rabi_dec", year: int = 2026) -> List[Dict[str, str]]:
    """Generate fortnightly composite windows (label, start, end)."""
    if season == "rabi_dec":
        # Exact match to GEE code_unsup_code_HR.js (active up to Dec2)
        return [
            {"label": "Oct1", "start": f"{year}-10-01", "end": f"{year}-10-15"},
            {"label": "Oct2", "start": f"{year}-10-16", "end": f"{year}-10-31"},
            {"label": "Nov1", "start": f"{year}-11-01", "end": f"{year}-11-15"},
            {"label": "Nov2", "start": f"{year}-11-16", "end": f"{year}-11-30"},
            {"label": "Dec1", "start": f"{year}-12-01", "end": f"{year}-12-15"},
            {"label": "Dec2", "start": f"{year}-12-16", "end": f"{year}-12-28"},
        ]
    if season == "rabi_full":
        ny = year + 1
        return [
            {"label": "Oct1", "start": f"{year}-10-01", "end": f"{year}-10-15"},
            {"label": "Oct2", "start": f"{year}-10-16", "end": f"{year}-10-31"},
            {"label": "Nov1", "start": f"{year}-11-01", "end": f"{year}-11-15"},
            {"label": "Nov2", "start": f"{year}-11-16", "end": f"{year}-11-30"},
            {"label": "Dec1", "start": f"{year}-12-01", "end": f"{year}-12-15"},
            {"label": "Dec2", "start": f"{year}-12-16", "end": f"{year}-12-31"},
            {"label": "Jan1", "start": f"{ny}-01-01", "end": f"{ny}-01-15"},
            {"label": "Jan2", "start": f"{ny}-01-16", "end": f"{ny}-01-31"},
            {"label": "Feb1", "start": f"{ny}-02-01", "end": f"{ny}-02-15"},
            {"label": "Feb2", "start": f"{ny}-02-16", "end": f"{ny}-02-28"},
            {"label": "Mar1", "start": f"{ny}-03-01", "end": f"{ny}-03-15"},
            {"label": "Mar2", "start": f"{ny}-03-16", "end": f"{ny}-03-31"},
            {"label": "Apr1", "start": f"{ny}-04-01", "end": f"{ny}-04-15"},
            {"label": "Apr2", "start": f"{ny}-04-16", "end": f"{ny}-04-30"},
        ]
    if season == "kharif":
        return [
            {"label": "Jun1", "start": f"{year}-06-01", "end": f"{year}-06-15"},
            {"label": "Jun2", "start": f"{year}-06-16", "end": f"{year}-06-30"},
            {"label": "Jul1", "start": f"{year}-07-01", "end": f"{year}-07-15"},
            {"label": "Jul2", "start": f"{year}-07-16", "end": f"{year}-07-31"},
            {"label": "Aug1", "start": f"{year}-08-01", "end": f"{year}-08-15"},
            {"label": "Aug2", "start": f"{year}-08-16", "end": f"{year}-08-31"},
            {"label": "Sep1", "start": f"{year}-09-01", "end": f"{year}-09-15"},
            {"label": "Sep2", "start": f"{year}-09-16", "end": f"{year}-09-30"},
            {"label": "Oct1", "start": f"{year}-10-01", "end": f"{year}-10-15"},
            {"label": "Oct2", "start": f"{year}-10-16", "end": f"{year}-10-31"},
        ]
    # Generic 15-day fallback
    start = date(year, 10, 1)
    out = []
    for i in range(6):
        s = start + timedelta(days=i * 15)
        e = s + timedelta(days=14)
        out.append({"label": f"F{i+1}", "start": s.isoformat(), "end": e.isoformat()})
    return out


# Built-in rule presets mirroring Section 8 of GEE code_unsup_code_HR.js
RULE_PRESETS: List[Dict[str, Any]] = [
    {
        "id": "gee_early_mustard_dec2",
        "name": "GEE Dec2: Early Mustard",
        "description": "Nov1 >= 0.35 AND Dec1 >= 0.50 AND Dec2 - Dec1 <= 0.03",
        "target_code": 2,
        "rules": [
            {"logic": "IF", "series": "ndvi", "band": "Nov1", "op": ">=", "value": 0.35},
            {"logic": "AND", "series": "ndvi", "band": "Dec1", "op": ">=", "value": 0.50},
        ],
        "derived_hint": "early_mustard",
    },
    {
        "id": "gee_late_mustard_dec2",
        "name": "GEE Dec2: Late Mustard",
        "description": "Nov1 < 0.35 AND Dec2 >= 0.55 AND (Dec2 - Nov2) >= 0.22",
        "target_code": 2,
        "rules": [
            {"logic": "IF", "series": "ndvi", "band": "Nov1", "op": "<", "value": 0.35},
            {"logic": "AND", "series": "ndvi", "band": "Dec2", "op": ">=", "value": 0.55},
        ],
        "derived_hint": "late_mustard",
    },
    {
        "id": "gee_wheat_climb_dec2",
        "name": "GEE Dec2: Wheat Climb",
        "description": "Dec2 > Dec1 AND Dec2 >= 0.35 (climbing canopy)",
        "target_code": 1,
        "rules": [
            {"logic": "IF", "series": "ndvi", "band": "Dec2", "op": ">=", "value": 0.35},
            {"logic": "AND", "series": "ndvi", "band": "Dec1", "op": "<", "value": 0.50},
        ],
        "derived_hint": "wheat_climb",
    },
    {
        "id": "gee_low_or_late_dec2",
        "name": "GEE Dec2: Low / Late / Fallow",
        "description": "Dec1 < 0.30 AND Dec2 < 0.30",
        "target_code": 0,
        "rules": [
            {"logic": "IF", "series": "ndvi", "band": "Dec1", "op": "<", "value": 0.30},
            {"logic": "AND", "series": "ndvi", "band": "Dec2", "op": "<", "value": 0.30},
        ],
        "derived_hint": "low_or_late",
    },
    {
        "id": "full_rabi_wheat_peak",
        "name": "Full Rabi: Wheat High Feb Peak",
        "description": "Feb1 >= 0.65 AND Feb2 >= 0.60 AND Dec1 < 0.45",
        "target_code": 1,
        "rules": [
            {"logic": "IF", "series": "ndvi", "band": "Feb1", "op": ">=", "value": 0.65},
            {"logic": "AND", "series": "ndvi", "band": "Feb2", "op": ">=", "value": 0.60},
            {"logic": "AND", "series": "ndvi", "band": "Dec1", "op": "<", "value": 0.45},
        ],
    },
]
