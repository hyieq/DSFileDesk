#!/bin/sh
# 在容器内安装缩略图依赖：sharp（图片解码/缩放）+ ffmpeg（视频取帧）
set -u
LOG=/app/npm.log
REG=https://registry.npmmirror.com
: > "$LOG"

echo "== start $(date) ==" >> "$LOG"
echo "registry $REG" >> "$LOG"

echo "== sharp ==" >> "$LOG"
npm install --prefix /app --registry="$REG" --no-audit --no-fund sharp >> "$LOG" 2>&1
echo "sharp exit=$? $(date)" >> "$LOG"

echo "== ffmpeg ==" >> "$LOG"
npm install --prefix /app --registry="$REG" --no-audit --no-fund @ffmpeg-installer/ffmpeg >> "$LOG" 2>&1
echo "ffmpeg exit=$? $(date)" >> "$LOG"

echo "== verify ==" >> "$LOG"
node -e "const s=require('/app/node_modules/sharp');console.log('sharp ok', s.versions.vips)" >> "$LOG" 2>&1
node -e "console.log('ffmpeg', require('/app/node_modules/@ffmpeg-installer/ffmpeg').path)" >> "$LOG" 2>&1
echo "== done $(date) ==" >> "$LOG"
