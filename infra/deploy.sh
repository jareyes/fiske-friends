#!/usr/bin/env bash
# Sets up the server after new code arrives:  git pull && infra/deploy.sh
#
# Installs the packages (npm ci), then installs (or updates) and restarts the museum passes worker. The site's
# own service is set up by hand, and database migrations are run by hand too: this script doesn't run them.
# Safe to run again and again. Uses sudo only for the systemd steps.
#
# Settings, as environment variables (the defaults are guesses; override any of them):
#   SERVICE_USER  who the worker runs as. Default: fiske-friends (the same user as the site)
#   ENV_FILE      the site's env file, with SMTP_* and friends. Default: /etc/fiske-friends/site.env
#   NODE          node to run. Default: `command -v node`
#   DRY_RUN=1     print the service file instead of installing anything
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE_NAME="fiske-friends-passes-worker"
UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"

SERVICE_USER="${SERVICE_USER:-fiske-friends}"
ENV_FILE="${ENV_FILE:-/etc/fiske-friends/site.env}"
NODE="${NODE:-$(command -v node || true)}"

say() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nError: %s\n' "$*" >&2; exit 1; }

render_unit() {
    sed -e "s|@USER@|${SERVICE_USER}|g" \
        -e "s|@APP_DIR@|${APP_DIR}|g" \
        -e "s|@NODE@|${NODE}|g" \
        -e "s|@ENV_FILE@|${ENV_FILE}|g" \
        "$APP_DIR/infra/passes-worker.service"
}

[ -n "$NODE" ] || fail "can't find node. Set NODE=/path/to/node."
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || fail "node 22 or newer is needed (node:sqlite); $NODE is $("$NODE" -v)."
id "$SERVICE_USER" >/dev/null 2>&1 || fail "there's no user named $SERVICE_USER. Set SERVICE_USER."

if [ "${DRY_RUN:-}" = "1" ]; then
    say "Would install $UNIT_PATH:"
    render_unit
    exit 0
fi

[ -f "$ENV_FILE" ] || fail "$ENV_FILE doesn't exist. Set ENV_FILE to the site's env file."

say "Installing packages"
(cd "$APP_DIR" && npm ci --no-audit --no-fund)

say "Installing the passes worker service"
TMP_UNIT="$(mktemp)"
trap 'rm -f "$TMP_UNIT"' EXIT
render_unit > "$TMP_UNIT"
if sudo cmp -s "$TMP_UNIT" "$UNIT_PATH" 2>/dev/null; then
    echo "No changes to $UNIT_PATH"
else
    sudo install -m 644 "$TMP_UNIT" "$UNIT_PATH"
    sudo systemctl daemon-reload
    echo "Updated $UNIT_PATH"
fi
sudo systemctl enable --quiet "$SERVICE_NAME"

say "Restarting the passes worker (it picks up the new code)"
sudo systemctl restart "$SERVICE_NAME"
sleep 2
if sudo systemctl is-active --quiet "$SERVICE_NAME"; then
    echo "Running. Recent log:"
    sudo journalctl -u "$SERVICE_NAME" -n 5 --no-pager
else
    sudo journalctl -u "$SERVICE_NAME" -n 20 --no-pager
    fail "$SERVICE_NAME didn't start. The log is above."
fi

say "Done. Migrations aren't run by this script; if there are new ones: node bin/migrate.js migrations"
