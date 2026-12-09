#!/usr/bin/env bash
set -euo pipefail

state=${KEATS_DEPLOY_STATE:?Run as keats-deploy.service}
health_url=${KEATS_SHARE_HEALTH_URL:?Set KEATS_SHARE_HEALTH_URL before running}
repo=$state/source.git
image=keats-mcp:latest
pending=$state/pending
failed=$state/failed-revision
check_container="keats-check-$$"
interrupted=0
stage=prepare

restart_services() {
  systemctl --user restart keats-download.service keats-tunnel.service
}
rollback() {
  echo 'Restoring the previous image after an incomplete deployment.' >&2
  if docker image inspect keats-mcp:previous >/dev/null 2>&1; then
    docker image tag keats-mcp:previous "$image" && restart_services && rm -f -- "$pending"
  else
    rm -f -- "$pending"
    return 1
  fi
}
if [[ -f "$pending" ]]; then
  rollback || true
fi

git -C "$repo" fetch --no-tags origin +refs/heads/deploy/pi:refs/heads/deploy/pi
revision=$(git -C "$repo" rev-parse refs/heads/deploy/pi)
if [[ -f "$state/revision" && $(<"$state/revision") == "$revision" ]]; then
  exit 0
fi
if [[ -f "$failed" && $(<"$failed") == "$revision" ]]; then
  echo "Skipping previously failed revision $revision." >&2
  exit 0
fi

work=$(mktemp -d "$state/build.XXXXXX")
cleanup() {
  local status=$?
  docker rm -f "$check_container" >/dev/null 2>&1 || true
  if (( status != 0 )); then
    if (( interrupted == 0 )) && [[ "$stage" == verify ]]; then
      printf '%s\n' "$revision" > "$failed"
    fi
    if [[ -f "$pending" ]] && ! rollback; then
      echo 'Automatic rollback failed. Check keats-download and keats-tunnel.' >&2
    fi
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'interrupted=1; exit 1' INT TERM

git -C "$repo" archive "$revision" | docker build --pull --iidfile "$work/image" \
  --label "org.opencontainers.image.revision=$revision" -
candidate=$(<"$work/image")

stage=verify
request='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"pi-deploy","version":"1"}}}'
if ! response=$(printf '%s\n' "$request" | timeout 30 docker run --rm --name "$check_container" --network none -i "$candidate") \
  || [[ "$response" != *'"name":"keats-mcp"'* ]]; then
  echo 'Candidate failed the MCP initialization check.' >&2
  exit 1
fi

if docker image inspect "$image" >/dev/null 2>&1; then
  docker image tag "$image" keats-mcp:previous
fi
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
    && [[ $(docker inspect --format '{{.Image}}' keats-download 2>/dev/null) == "$candidate" ]] \
    && [[ $(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 2 \
      "$health_url") == 404 ]]; then
    mv -- "$pending" "$state/revision"
    rm -f -- "$failed"
    docker image prune -f >/dev/null 2>&1 || true
    docker builder prune -f --filter until=168h >/dev/null 2>&1 || true
    echo "Deployed $revision"
    exit 0
  fi
  sleep 2
done

echo 'Timed out waiting for the KEATS tunnel and download service.' >&2
exit 1
