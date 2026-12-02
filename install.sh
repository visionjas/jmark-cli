#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ ! -d "${REPO_DIR}/release/jmark" ]; then
  if [ -f "${REPO_DIR}/package.json" ]; then
    echo "[jmark-cli] Building self-contained bundle..."
    (cd "${REPO_DIR}" && pnpm install && pnpm run build && node scripts/pack-release.mjs)
  else
    echo "Error: release/jmark bundle not found." >&2
    exit 1
  fi
fi

node "${REPO_DIR}/scripts/install-plugin.mjs"
