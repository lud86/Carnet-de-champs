@echo off
rem Carnet de Champs - lanceur de la tablette
rem 1) met a jour carnet-de-champs.html depuis Internet si la tablette est connectee
rem 2) demarre le serveur local (http://localhost:8743) et ouvre l'appli
cd /d "%~dp0"

set "URL=https://lud86.github.io/Carnet-de-champs/carnet-de-champs.html"
if exist "carnet-de-champs.html.nouveau" del /q "carnet-de-champs.html.nouveau"
curl -fsSL --max-time 25 -o "carnet-de-champs.html.nouveau" "%URL%?t=%RANDOM%%RANDOM%" >nul 2>nul
if not exist "carnet-de-champs.html.nouveau" powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 25 -Uri '%URL%' -OutFile 'carnet-de-champs.html.nouveau' } catch {}" >nul 2>nul
if exist "carnet-de-champs.html.nouveau" (
    findstr /c:"ghMerge3" "carnet-de-champs.html.nouveau" >nul 2>nul && (
        if exist "carnet-de-champs.html" copy /y "carnet-de-champs.html" "carnet-de-champs.html.ancien" >nul 2>nul
        copy /y "carnet-de-champs.html.nouveau" "carnet-de-champs.html" >nul
    )
    del /q "carnet-de-champs.html.nouveau" >nul 2>nul
)

rem anciennes copies : le lien Carto Plaine pointait vers localhost/carto -> page qui renvoie vers la version en ligne
if not exist "carto" mkdir "carto" >nul 2>nul
if not exist "carto\index.html" > "carto\index.html" echo ^<!DOCTYPE html^>^<meta charset="utf-8"^>^<meta http-equiv="refresh" content="0;url=https://lud86.github.io/Carnet-de-champs/carto/"^>^<a href="https://lud86.github.io/Carnet-de-champs/carto/"^>Carto Plaine^</a^>

rem serveur deja lance ? on ouvre seulement l'appli
netstat -ano | findstr /r /c:":8743 .*LISTENING" >nul 2>nul
if %errorlevel%==0 (
    start "" http://localhost:8743/carnet-de-champs.html
    goto :eof
)

where python >nul 2>nul
if %errorlevel%==0 (
    start "Carnet de Champs - serveur (NE PAS FERMER)" /min cmd /k python -m http.server 8743
    timeout /t 2 /nobreak >nul
    start "" http://localhost:8743/carnet-de-champs.html
) else (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0serveur-local.ps1"
)
