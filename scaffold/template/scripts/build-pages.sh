#!/usr/bin/env bash
set -euo pipefail

bash scripts/prepare-pages.sh

export VITE_APP_VERSION="${VITE_APP_VERSION:-$(node -p "require('./package.json').version")}"

source_commit="$(git log -1 --format=%H -- . ':(exclude)docs' 2>/dev/null || true)"
if [ -z "$source_commit" ]; then
  source_commit="$(git rev-parse HEAD 2>/dev/null || printf local)"
fi

export VITE_GIT_COMMIT="${VITE_GIT_COMMIT:-${source_commit:0:12}}"

npx tsc -b
npx vite build
cp docs/index.html docs/404.html

# Record which mesh-common this build used. mesh-common's
# scripts/check-stale-consumers.mjs reads it from the live site.
mesh_common_rev="$(git -C ../mesh-common rev-parse HEAD 2>/dev/null || printf unknown)"
if [ -n "$(git -C ../mesh-common status --porcelain -- src package.json 2>/dev/null)" ]; then
  mesh_common_rev="$mesh_common_rev-dirty"
fi
printf '{ "meshCommon": "%s" }\n' "$mesh_common_rev" >docs/mesh-common.json
