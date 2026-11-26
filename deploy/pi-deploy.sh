#!/usr/bin/env bash
set -euo pipefail

state=${KEATS_DEPLOY_STATE:?Run as keats-deploy.service}
repo=$state/source.git
image=keats-mcp:latest
pending=$state/pending

restart_services() {
  systemctl --user restart keats-download.service keats-tunnel.service
  if systemctl --user is-enabled --quiet keats-auto-venio.service 2>/dev/null \
    || systemctl --user is-active --quiet keats-auto-venio.service 2>/dev/null; then
    systemctl --user restart keats-auto-venio.service
  fi
}
auto_venio_ready() {
  if ! systemctl --user is-enabled --quiet keats-auto-venio.service 2>/dev/null; then
    return 0
  fi
  systemctl --user is-active --quiet keats-auto-venio.service \
    && [[ $(docker inspect --format '{{.Image}}' keats-auto-venio 2>/dev/null) == "$candidate" ]]
}
rollback() {
  echo 'Restoring the previous image after an incomplete deployment.' >&2
  docker image tag keats-mcp:previous "$image" && restart_services && rm -- "$pending"
}
if [[ -f "$pending" ]]; then
  rollback
fi

git -C "$repo" fetch --no-tags origin refs/heads/deploy/pi:refs/heads/deploy/pi
revision=$(git -C "$repo" rev-parse refs/heads/deploy/pi)
if [[ -f "$state/revision" && $(<"$state/revision") == "$revision" ]]; then
  exit 0
fi

work=$(mktemp -d "$state/build.XXXXXX")
cleanup() {
  local status=$?
  if (( status != 0 )) && [[ -f "$pending" ]] && ! rollback; then
    echo 'Automatic rollback failed. Check keats-download and keats-tunnel.' >&2
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

git -C "$repo" archive "$revision" | docker build --iidfile "$work/image" \
  --label "org.opencontainers.image.revision=$revision" -
candidate=$(<"$work/image")

request='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"pi-deploy","version":"1"}}}'
response=$(printf '%s\n' "$request" | timeout 30 docker run --rm --network none -i "$candidate")
if [[ "$response" != *'"name":"keats-mcp"'* ]]; then
  echo 'Candidate failed the MCP initialization check.' >&2
  exit 1
fi

docker image tag "$image" keats-mcp:previous
printf '%s\n' "$revision" > "$work/revision"
mv -- "$work/revision" "$pending"
docker image tag "$candidate" "$image"
restart_services

for ((attempt = 0; attempt < 30; attempt++)); do
  tunnel=$(docker ps -q --filter "ancestor=$candidate" \
    --filter label=com.docker.compose.project=keats-mcp \
    --filter label=com.docker.compose.service=keats)
  if [[ -n "$tunnel" ]] && systemctl --user is-active --quiet keats-tunnel.service \
    && systemctl --user is-active --quiet keats-download.service \
    && auto_venio_ready \
    && [[ $(docker inspect --format '{{.Image}}' keats-download 2>/dev/null) == "$candidate" ]] \
    && [[ $(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 2 \
      "$KEATS_SHARE_HEALTH_URL") == 404 ]]; then
    mv -- "$pending" "$state/revision"
    echo "Deployed $revision"
    exit 0
  fi
  sleep 2
done

echo 'Timed out waiting for the KEATS tunnel and download service.' >&2
exit 1
