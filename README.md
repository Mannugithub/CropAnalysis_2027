# Crop Spectral Studio

**Live Web App (GitHub Pages — Zero Setup):** https://mannugithub.github.io/CropAnalysis_2027/

Fast, modular, open-source 3-step web app for unsupervised satellite crop classification (150 / 200 clusters), spectral signature analysis (CSV / Excel), and categorized crop map integration (GeoTIFF + QGIS `.qml`).

> **Note:** The GitHub Pages site runs **all of Step 2** (CSV/Excel upload & export, all 5 analysis tabs, Signature Inspector popup, Decision Tree synthesizer, 150-cluster demo) and the **Kaggle GPU notebook exporter** 100% in the browser. For live STAC satellite downloads (Step 1) and large district GeoTIFF remapping (Step 3), run the included local Python backend (`start_app.bat`).

## Quick Start (Local)

1. Double-click `start_app.bat`, **or** run:
   ```powershell
   cd C:\Users\mannu\.gemini\antigravity\scratch\crop_unsupervised_app
   C:\Users\mannu\anacondafinal\python.exe -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
   ```
2. Open **http://127.0.0.1:8000** in your browser.
3. Click **Load Demo (150c)** in the top bar to immediately test Step 2 + Step 3 with synthetic 150-cluster Rabi NDVI + VH data and matching 10 m GeoTIFF!

## 3 Independent Workflows

### Step 1 — Open-Source STAC Download & Unsupervised Clustering (150 / 200)
* Open-source replacement for `GEE code_unsup_code_HR.js` using **AWS Earth Search** or **Microsoft Planetary Computer** (`sentinel-2-l2a` greenest-pixel NDVI mosaic + optional `sentinel-1-rtc` VH dB).
* Auto-detects UTM zone from uploaded `.geojson` / `.gpkg` / zipped `.shp` boundaries (`st_name` / `dt_name` multi-district selection).
* Replaces private GEE agriculture masks with:
  1. **ESA WorldCover 2021 (`WC == 40` Cropland)** — fast, seconds.
  2. **AlphaEarth 64-band + WorldCover XGBoost GPU/CPU Mask** — from your Kaggle notebook (with CUDA device-matched prediction fix!).
  3. Custom uploaded GeoTIFF mask (`== 1`).
* **Notebook export:** Click **Export Kaggle GPU (.ipynb)** to run heavy district/state clustering on free Kaggle T4×2 GPUs, then load the outputs straight into Step 2 & Step 3 locally.

### Step 2 — Independent Crop Spectral Analysis (CSV / Excel)
Works completely standalone on **any** CSV/Excel (GEE export, Step 1, ERDAS, ENVI):
1. **Manual Batch Classifier** — 10 clusters/batch, click/shift-click ECharts curves, custom crops synced across all tabs, live area (Ha) bar chart.
2. **Advanced Rule Filter + GEE Dec2 Presets** — `IF/AND/OR/AND NOT` across NDVI, VH, and derived phenology features (`Peak_NDVI`, `Amplitude`, `Slope_Last2`, etc.) plus one-click Mustard / Wheat-Climb / Low-Late presets.
3. **Similarity Matcher** — unified vectorized engine for `Both` / `NDVI` / `VH`, per-fortnight weights, lock-assigned, single & multi-match queue.
4. **TWDTW Matcher** — configurable `alpha` (time penalty) & `beta` (delay tolerance), optional VH fusion, lock-assigned, single & multi-match queue.
5. **Logic Synthesizer (Decision Tree)** — interpretable Python `if/else` rule export + feature importances + one-click auto-assign.
* Export **CSV**, styled multi-sheet **Excel** (`Crop_Area_Summary`, `Cluster_Mapping`, `Signatures_Labeled`), save/load JSON session, or click **Send to Step 3 →**.

### Step 3 — Integrate Final CSV/Excel → Categorized Crop GeoTIFF
* Pre-flight validation (% matched area, unmapped cluster IDs, duplicate IDs).
* Dynamic NumPy LUT (no 256-cluster limit!) streamed in `BLOCK = 512` row strips for flat RAM usage on 100M+ px mosaics.
* Outputs compressed GeoTIFF (embedded colormap + class tags), QGIS `.qml` style, verified area CSV, JSON legend, and browser preview PNG.

## Regenerating Sample Test Data
```powershell
C:\Users\mannu\anacondafinal\python.exe scripts\generate_sample_data.py
```
