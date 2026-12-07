#!/bin/bash
# ============================================================
# Lazy Agent Service — Build & Deploy to Synology NAS
#
# Thin wrapper — all logic lives in ../../deploy-kit/lib.sh
#
# Usage:
#   npm run deploy              # full deploy
#   npm run deploy -- --dry-run # validate without deploying
#   npm run deploy -- --skip-pull
#   npm run deploy -- --no-cache
# ============================================================

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# IMAGE_NAME also decides the NAS deploy directory —
# `DEPLOY_COMPOSE_DIR="${DEPLOY_COMPOSE_ROOT}/${IMAGE_NAME}"` in deploy-kit/lib.sh
# — so changing it MOVES where this service's .env, projects.json and data live.
# Renamed lazy-tool-service -> lazy-agent-service 2026-08-07, with the live
# /volume1/docker/lazy-tool-service copied across first. That order is not
# optional: a half-finished earlier attempt had left a stale
# /volume1/docker/lazy-agent-service dating from Jul 13 whose .env held 4 keys
# against the live 10, missing DATABASE_URL, MONGO_URI, MONGO_STORE_BACKEND,
# INTERNAL_EXECUTE_TOKEN, TRADING_SERVICE_API_KEY and WALLGARDEN_MONGO_DB.
# (Historical: as of 2026-08-19 this service reads no Postgres at all, so
# DATABASE_URL is no longer one of its keys — TRADING_MONGO_DB replaced it.)
# Deploying into it would have come up GREEN — the healthcheck only fetches
# /health — while every Mongo, Postgres and internal-execute call failed, on the
# box that fronts every LLM request the desk makes.
IMAGE_NAME="lazy-agent-service"
DISPLAY_NAME="Lazy Agent Service"
PORT=5591

# Intercept exit to introduce a delay on successful build exit.
# This prevents a filesystem race condition in deploy-all.sh
# where the status file is checked before the pipeline completely closes.
exit() {
  local code="${1:-0}"
  if [ "$code" -eq 0 ]; then
    sleep 2
  fi
  builtin exit "$code"
}

PRE_BUILD() {
  step "Building flat tool_schemas.json from tool_schemas/ split sources"
  # The shards in THIS repo are the source of truth, and this exporter is the
  # only generator: the trading repos call it with --out for their copies.
  # trading-service's build_tool_schemas.py, a second generator that also
  # wrote here, was deleted 2026-10-22 (documentation ch.15).
  python3 "${SCRIPT_DIR}/scripts/export_tool_schemas.py"


  # NO python staging. This step used to mirror trading-service/app, its scripts,
  # requirements.txt and lazycat-sdk/lazycat into ./python — ~12MB and 549 tracked
  # files — but the runtime image never contained any of it: Dockerfile stage 2
  # copies only node_modules, dist, package.json, tool_schemas.json and public
  # onto a bare node:22-slim, so there is no interpreter to run it. The old
  # subprocess bridge that would have used it was removed (see LocalToolRouter.ts);
  # every python-backed tool now goes over HTTP to trading-service. Removed
  # 2026-07-27 — do not reinstate without also adding python to the Dockerfile.
}



# Deploy gate: lint errors abort before the vitest step (deploy-kit/lib.sh
# calls PRE_TEST there). Warnings must NOT block: the existing `lint` script
# is `eslint src` with no --max-warnings, so it exits non-zero only on
# errors — no separate lint:gate/--quiet script is needed. lib.sh calls this
# hook without set -e, so the abort must be explicit.
PRE_TEST() {
  step "Linting (errors gate the deploy; warnings do not)"
  if ! pnpm run lint; then
    fail "Lint errors! Aborting deployment."
  fi
}

EXTRA_SSH_SYNC() {
  # vault-service's deployed copy is the canonical projects.json (credentials
  # rotate there). vault-service is not checked out locally, so the old local
  # cp failed and a stale local copy got pushed (re-leaked the pre-rotation
  # Postgres password, 2026-10-19). Copy NAS-side and fail loudly.
  info "Syncing projects.json from vault-service on NAS..."
  ssh "$DEPLOY_SSH_HOST" "cp '${DEPLOY_COMPOSE_DIR}/../vault-service/projects.json' '${DEPLOY_COMPOSE_DIR}/projects.json'" \
    || { echo "projects.json sync from vault-service failed" >&2; exit 1; }
  ok "projects.json synced"

  info "Appending IMAGE_NAME and PORT to remote NAS .env..."
  ssh "$DEPLOY_SSH_HOST" "echo 'IMAGE_NAME=${IMAGE_NAME}' >> '${DEPLOY_COMPOSE_DIR}/.env' && echo 'PORT=${PORT}' >> '${DEPLOY_COMPOSE_DIR}/.env'"
  ssh "$DEPLOY_SSH_HOST" "echo 'LAS_EVAL_CHAOS=1' >> '${DEPLOY_COMPOSE_DIR}/.env'"
  # MCP OAuth tokens are encrypted with this key, so it must survive the .env
  # rewrite above: it lives in its own NAS file, created once, never printed.
  ssh "$DEPLOY_SSH_HOST" "k='${DEPLOY_COMPOSE_DIR}/mcp-oauth.key'; umask 077; [ -s \"\$k\" ] || openssl rand -base64 32 > \"\$k\"; echo \"MCP_OAUTH_ENCRYPTION_KEY=\$(cat \"\$k\")\" >> '${DEPLOY_COMPOSE_DIR}/.env'"
  # Shared scraper-service API key, provisioned by scraper-service on the NAS; read here, never printed.
  local SCRAPER_KEY_FILE="${DEPLOY_COMPOSE_ROOT:-/volume1/docker}/scraper-service/scraper-api.key"
  ssh "$DEPLOY_SSH_HOST" "set -e; k='${SCRAPER_KEY_FILE}'; f='${DEPLOY_COMPOSE_DIR}/.env'; if [ ! -s \"\$k\" ]; then echo 'WARN: scraper-api.key missing or empty; SCRAPER_API_KEY not injected' >&2; exit 0; fi; umask 077; val=\$(tr -d '\r\n' < \"\$k\"); [ -n \"\$val\" ] || { echo 'WARN: scraper-api.key whitespace-only; SCRAPER_API_KEY not injected' >&2; exit 0; }; touch \"\$f\"; rc=0; grep -v '^SCRAPER_API_KEY=' \"\$f\" > \"\${f}.tmp\" || rc=\$?; if [ \"\$rc\" -gt 1 ]; then rm -f \"\${f}.tmp\"; exit \"\$rc\"; fi; printf 'SCRAPER_API_KEY=%s\n' \"\$val\" >> \"\${f}.tmp\"; mv \"\${f}.tmp\" \"\$f\"; chmod 600 \"\$f\"" \
    || { echo "SCRAPER_API_KEY injection failed" >&2; exit 1; }
  ok "remote NAS .env updated"
}

# This adapter carries every trading model request; restarting it mid-cycle
# interrupts research just as restarting the cycle worker does.
PRE_RESTART() {
  local trading_dir="${SCRIPT_DIR}/../../finance/trading/trading-service"
  local preflight_python="${trading_dir}/.venv/bin/python"
  [ -x "$preflight_python" ] || preflight_python="python3"
  "$preflight_python" "${trading_dir}/scripts/deploy_preflight.py" || return $?
  # One-time move from the old container layer to a mounted durable directory.
  # Never overwrite a store from an earlier migrated release.
  ssh "$DEPLOY_SSH_HOST" "sudo mkdir -p '${DEPLOY_COMPOSE_DIR}/runtime-data' && if [ ! -f '${DEPLOY_COMPOSE_DIR}/runtime-data/run_store_durable.json' ]; then if sudo ${DEPLOY_DOCKER_BIN} exec lazy-agent-service test -f /app/data/run_store_durable.json; then sudo ${DEPLOY_DOCKER_BIN} cp lazy-agent-service:/app/data/run_store_durable.json '${DEPLOY_COMPOSE_DIR}/runtime-data/run_store_durable.json' || exit 1; fi; fi"
}

source "${SCRIPT_DIR}/../../deploy-kit/lib.sh"
