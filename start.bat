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

if not exist "node_modules\" (
  echo 依存パッケージをインストールしています...
  call npm install
  if errorlevel 1 (
    echo [エラー] npm install に失敗しました。
    pause
    exit /b 1
  )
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
