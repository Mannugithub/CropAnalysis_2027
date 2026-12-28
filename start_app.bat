@echo off
title Crop Spectral Studio
cd /d "%~dp0"
echo Starting Crop Spectral Studio on http://127.0.0.1:8000 ...
start "" http://127.0.0.1:8000
"C:\Users\mannu\anacondafinal\python.exe" -m uvicorn backend.main:app --host 127.0.0.1 --port 8000 --reload
pause
