@echo off
setlocal

rem Music Sheet Player を起動する。
rem 使い方:
rem   start.bat                      起動するだけ
rem   start.bat path\to\score.mscz   楽譜を開いた状態で起動
rem 楽譜ファイルをこの bat にドラッグしても開けます。

cd /d "%~dp0"

where node > nul 2>&1
if errorlevel 1 (
  echo [エラー] Node.js が見つかりません。https://nodejs.org/ からインストールしてください。
  pause
  exit /b 1
)

rem node_modules が無い、または package.json / package-lock.json が
rem 前回のインストール後に更新されていれば npm install する。
set "NEED_INSTALL="
if not exist "node_modules\.install-stamp" set "NEED_INSTALL=1"
if not defined NEED_INSTALL (
  node -e "const fs=require('fs');const t=f=>fs.statSync(f).mtimeMs;const s=t('node_modules/.install-stamp');process.exit(['package.json','package-lock.json'].some(f=>fs.existsSync(f)&&t(f)>s)?1:0)"
  if errorlevel 1 set "NEED_INSTALL=1"
)

if defined NEED_INSTALL (
  echo 依存パッケージをインストールしています...
  call npm install
  if errorlevel 1 (
    echo [エラー] npm install に失敗しました。
    pause
    exit /b 1
  )
  type nul > "node_modules\.install-stamp"
)

echo ビルドしています...
call npm run build
if errorlevel 1 (
  echo [エラー] ビルドに失敗しました。
  pause
  exit /b 1
)

echo 起動しています...
call npx electron . %*
