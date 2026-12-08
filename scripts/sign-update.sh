#!/usr/bin/env bash
# 使用本机 keys/updater.key 对应用内更新包签名（带 --app-version 绑定版本号），并用 check-update-sig.py 离线验签。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
file="${1:?用法：sign-update.sh <文件> <版本号>}"
ver="${2:?用法：sign-update.sh <文件> <版本号>}"
key="${SDOWN_UPDATER_KEY:-${CAPTAE_UPDATER_KEY:-$ROOT/keys/updater.key}}"
[[ -f "$file" ]] || { echo "没有这个文件：$file" >&2; exit 1; }
[[ -f "$key" ]] || { echo "没有更新签名私钥：${key}" >&2; exit 1; }

TAURI_CMD=(cargo tauri)
if ! command -v cargo-tauri >/dev/null 2>&1; then
  if [[ -x "$ROOT/apps/desktop/node_modules/.bin/tauri" ]]; then
    TAURI_CMD=("$ROOT/apps/desktop/node_modules/.bin/tauri")
  else
    TAURI_CMD=(npx --yes @tauri-apps/cli@2)
  fi
fi

rm -f "$file.sig"
TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" \
  "${TAURI_CMD[@]}" signer sign -f "$key" --app-version "$ver" "$file" >/dev/null
[[ -s "$file.sig" ]] || { echo "没有签出 $file.sig" >&2; exit 1; }
python3 -I "$ROOT/scripts/check-update-sig.py" "$file" "$ver" "$ROOT/apps/desktop/src-tauri/tauri.conf.json"
