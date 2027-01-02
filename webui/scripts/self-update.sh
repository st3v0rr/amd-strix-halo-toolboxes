#!/usr/bin/env bash
#
# Applies a repository update and restarts the service.
#
# Launched by the app through `systemd-run --user`, which places it in its own
# transient unit — outside our service's cgroup. That is what keeps it alive
# through the `systemctl restart` at the end; a plain child would be killed
# together with the process that spawned it.
#
# On any failure it exits WITHOUT restarting, leaving the running (old) service
# untouched.
#
set -euo pipefail

WEBUI_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_DIR="$(cd "$WEBUI_DIR/.." && pwd)"
SERVICE="${SHX_SERVICE_NAME:-strix-halo-webui.service}"
LOG="${SHX_UPDATE_LOG:-/dev/stdout}"

# A --user unit restarts with `systemctl --user`; a system unit must not pass
# it. The scope is handed down from the unit file.
if [[ "${SHX_SYSTEMD_SCOPE:-user}" == "system" ]]; then
  SYSTEMCTL=(systemctl)
else
  SYSTEMCTL=(systemctl --user)
fi

exec >>"$LOG" 2>&1

step() { printf '\n=== %s ===\n' "$*"; }
fail() { printf '\nFAILED: %s\n' "$*"; printf 'The running service stays unchanged.\n'; exit 1; }

printf 'Self-update started: %s\n' "$(date -Is)"
printf 'Repository: %s\n' "$REPO_DIR"

step "Checking the working tree"
if [[ -n "$(git -C "$REPO_DIR" status --porcelain)" ]]; then
  git -C "$REPO_DIR" status --short
  fail "There are local changes. Commit or discard them first."
fi

BEFORE="$(git -C "$REPO_DIR" rev-parse HEAD)"
printf 'Current commit: %s\n' "$BEFORE"

step "git pull --ff-only"
git -C "$REPO_DIR" pull --ff-only || fail "git pull failed (no fast-forward possible?)"

AFTER="$(git -C "$REPO_DIR" rev-parse HEAD)"
printf 'New commit: %s\n' "$AFTER"

if [[ "$BEFORE" == "$AFTER" ]]; then
  printf 'Nothing to do, already up to date.\n'
  exit 0
fi

cd "$WEBUI_DIR"

if [[ "${SHX_SKIP_INSTALL:-0}" != "1" ]]; then
  step "npm ci"
  npm ci || fail "npm ci failed"
else
  printf '\n(npm ci skipped, no dependencies changed)\n'
fi

if [[ "${SHX_SKIP_BUILD:-0}" != "1" ]]; then
  step "npm run build"
  npm run build || fail "The frontend build failed"
else
  printf '\n(Build skipped, no frontend code changed)\n'
fi

step "Restarting the service"
"${SYSTEMCTL[@]}" restart "$SERVICE" || fail "Restarting the service failed"

printf '\nUpdate complete: %s -> %s\n' "${BEFORE:0:7}" "${AFTER:0:7}"
printf 'Done: %s\n' "$(date -Is)"
