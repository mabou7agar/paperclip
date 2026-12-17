#!/bin/bash
# Standalone BuildKit smoke. No image load, registry login or service mounts.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/context/node_modules/pkg" "$tmp/context/packages/a/node_modules"
echo library >"$tmp/context/node_modules/pkg/index.js"
ln -s ../../../node_modules/pkg "$tmp/context/packages/a/node_modules/pkg"
cat >"$tmp/context/Dockerfile" <<'DOCKER'
FROM scratch AS build
COPY . /app/
FROM scratch
ARG USER_UID=1000
ARG USER_GID=1000
DOCKER
grep '^COPY .*--from=build ' "${1:-Dockerfile}" >>"$tmp/context/Dockerfile"
for revision in one two; do
  echo "$revision" >"$tmp/context/app.js"
  docker buildx build --network=none --progress=plain --output "type=local,dest=$tmp/$revision" "$tmp/context" 2>"$tmp/$revision.log" || { cat "$tmp/$revision.log"; exit 1; }
  test "$(cat "$tmp/$revision/app/app.js")" = "$revision"
  test -L "$tmp/$revision/app/packages/a/node_modules/pkg"
  test "$(cat "$tmp/$revision/app/packages/a/node_modules/pkg/index.js")" = library
done
awk '/COPY .*\/app\/node_modules\// { dep[$1]=1 } /CACHED/ && dep[$1] { hit=1 } END{exit !hit}' "$tmp/two.log" || { cat "$tmp/two.log"; exit 1; }
echo 'PASS: source changed, dependency layer cached, workspace link preserved'
