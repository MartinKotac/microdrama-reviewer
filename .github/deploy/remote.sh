set -euo pipefail

cd "$APP_DIR"

if [ ! -f .env ]; then
  echo "$APP_DIR/.env is missing. Create it with FOXELLI_OPENROUTER_API_KEY (see .env.example)." >&2
  exit 1
fi

export APP_IMAGE
docker network inspect web >/dev/null 2>&1 || docker network create web

printf '%s' "$GHCR_TOKEN" | docker login ghcr.io -u "$GHCR_USER" --password-stdin
trap 'docker logout ghcr.io >/dev/null 2>&1 || true' EXIT

docker compose pull app
docker compose up -d --no-build --remove-orphans --force-recreate app

# Hand the site to the shared Caddy. Validate first: a broken site file must never stop the
# Caddy that also serves the other apps on this server.
SITE=/opt/caddy-sites/foxelli.caddy
mkdir -p /opt/caddy-sites
# The previous file (only "*.caddy" is imported, so the backup is never loaded).
[ -f "$SITE" ] && cp "$SITE" "$SITE.previous"
cp deploy/foxelli.caddy "$SITE.new"
mv "$SITE.new" "$SITE"
if docker exec "$CADDY_CONTAINER" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
  docker exec "$CADDY_CONTAINER" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
  rm -f "$SITE.previous"
else
  if [ -f "$SITE.previous" ]; then
    mv "$SITE.previous" "$SITE"
    echo "The new foxelli.caddy did not validate; restored the previous one." >&2
  else
    rm -f "$SITE"
    echo "foxelli.caddy did not validate; removed it so the shared Caddy keeps working." >&2
  fi
  exit 1
fi

docker image prune -f --filter 'until=336h' >/dev/null 2>&1 || true
docker compose ps
