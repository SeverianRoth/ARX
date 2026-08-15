#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

if [[ ! -d node_modules ]]; then
  npm ci --prefer-offline --no-audit --no-fund
fi

npm test
npm run typecheck
npm run build
