@echo off
cd /d "%~dp0"
start "" http://localhost:8795
python -m http.server 8795 --bind 127.0.0.1
