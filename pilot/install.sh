#!/bin/bash
# Install the Pi-backed Code Space pilot and optional GitHub broker.
# Re-runs preserve state and do not migrate Muse sessions.
#
# Usage: pilot/install.sh [--runtime DIR] [--no-enable] [--no-cron]
set -u
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNTIME="${HOME}/workspace/muse-code-space-pilot"
ENABLE=1
CRON=1
for arg in "$@"; do
  case "$arg" in
    --runtime=*) RUNTIME="${arg#--runtime=}" ;;
    --runtime) echo "--runtime needs DIR, use --runtime=DIR" >&2; exit 2 ;;
    --no-enable) ENABLE=0 ;;
    --no-cron) CRON=0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done
PILOT_USER="$(id -un)"
log() { echo "[install] $*"; }
fail() { echo "[install] ERROR: $*" >&2; exit 1; }

# ---- prerequisites (agent must fix these first; see docs/PILOT.md) ----
command -v node >/dev/null || fail "node not found"
command -v git >/dev/null || fail "git not found (agents and the repo picker clone with it)"
command -v python3 >/dev/null || fail "python3 not found"
command -v curl >/dev/null || fail "curl not found"
PI_BIN="$(command -v "${MUSE_CODE_SPACE_PI_BIN:-pi}")" || fail "Pi not found; install Pi from pi.dev or set MUSE_CODE_SPACE_PI_BIN"
[ -x "$PI_BIN" ] || fail "Pi is not executable: $PI_BIN"
PILOT_PORT="${MUSE_CODE_SPACE_PILOT_PORT:-18791}"
BROKER_PORT="${MUSE_CODE_SPACE_GITHUB_BROKER_PORT:-443}"
for port in "$PILOT_PORT"; do
  case "$port" in ''|*[!0-9]*) fail "invalid port: $port" ;; esac
  [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || fail "port out of range: $port"
done
# The broker defaults to 443 so gh's api_host (which rejects host:port
# values) works with every gh command; 443 needs root, which the unit has.
# An unprivileged override port keeps working for git/gh api, with the
# gh pr-create caveat documented in docs/PILOT.md.
case "$BROKER_PORT" in ''|*[!0-9]*) fail "invalid port: $BROKER_PORT" ;; esac
{ [ "$BROKER_PORT" = "443" ] || { [ "$BROKER_PORT" -ge 1024 ] && [ "$BROKER_PORT" -le 65535 ]; }; } || fail "broker port out of range: $BROKER_PORT (443 or 1024-65535)"
[ "$PILOT_PORT" != "$BROKER_PORT" ] || fail "pilot and broker ports must differ"
# Ports are host-global. Reinstalls may use this project's active units, but
# never adopt another service (including the old generic Muse pilot/relay).
check_port_owner() {
  local port="$1" unit="$2"
  if node - "$port" <<'JS' >/dev/null 2>&1
const net = require('node:net');
const server = net.createServer();
server.once('error', () => process.exit(1));
server.listen(Number(process.argv[2]), '127.0.0.1', () => server.close(() => process.exit(0)));
JS
  then return 0; fi
  if command -v systemctl >/dev/null && systemctl is-active --quiet "$unit" 2>/dev/null &&
      systemctl show "$unit" -p ExecStart --value 2>/dev/null | grep -Fq "$RUNTIME/"; then
    log "port $port belongs to this project's $unit"
    return 0
  fi
  fail "127.0.0.1:$port is already in use; stop the old service or choose another project port"
}
check_port_owner "$PILOT_PORT" muse-code-space-pilot.service
check_port_owner "$BROKER_PORT" muse-code-space-github-broker.service
log "Pi binary: $PI_BIN"

# ---- deploy files (code only; state/ and logs stay untouched) ----
mkdir -p "$RUNTIME/state"
# Deploy every pilot module by glob so the deploy set can never drift from
# the modules in the repo — a hardcoded list previously omitted
# githubTools.mjs and prMonitor.mjs and crash-looped the deployed pilot.
# Test modules are excluded (the runtime carries only the two named below),
# and shared modules are deployed from server/src by the copies after
# this loop, not from the pilot-local re-exports.
shopt -s nullglob
for path in "$REPO_DIR"/*.mjs; do
  f="$(basename "$path")"
  case "$f" in
    *.test.mjs|assistant-avatar.mjs|promptAttachmentPolicy.mjs) continue ;;
  esac
  cp "$path" "$RUNTIME/$f" || fail "copy $f"
done
shopt -u nullglob
for f in pty_bridge.py pi-companion.ts check_pi_vm_credential.py fetch_pi_vm_credential.py github_broker.py setup_github_broker.py watchdog.sh; do
  cp "$REPO_DIR/$f" "$RUNTIME/$f" || fail "copy $f"
done
cp "$REPO_DIR/../server/src/assistantAvatar.mjs" "$RUNTIME/assistant-avatar.mjs" || fail "copy shared avatar validator"
cp "$REPO_DIR/../server/src/promptAttachmentPolicy.mjs" "$RUNTIME/promptAttachmentPolicy.mjs" || fail "copy shared prompt attachment policy"
# Remove the old bash fallback; agent messaging now requires per-session MCP.
rm -f "$RUNTIME/bin/code-agents"
rmdir "$RUNTIME/bin" 2>/dev/null || true
chmod +x "$RUNTIME/watchdog.sh"
log "deployed code to $RUNTIME"

# Capture optional proxy env for systemd, Pi, agent shells, and GitHub.
# Prefer the system environment file over the installer's own environment:
# agent/exec shells may carry short-lived credentialed proxy URLs that die
# with the shell session, and capturing those poisons the long-lived pilot
# (every provider call fails with proxy 407). The system file holds the
# host's durable proxy configuration; ambient values only fill variables
# the system file does not set.
: > "$RUNTIME/proxy.env"
chmod 600 "$RUNTIME/proxy.env" # proxy URLs may carry credentials
ETC_ENVIRONMENT="${MUSE_CODE_SPACE_ETC_ENVIRONMENT:-/etc/environment}"
for v in http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY no_proxy NO_PROXY; do
  val=""
  if [ -r "$ETC_ENVIRONMENT" ]; then
    val="$(sed -n "s/^[[:space:]]*${v}=//p" "$ETC_ENVIRONMENT" | head -n 1)"
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
  fi
  [ -n "$val" ] || val="${!v:-}"
  case "$val" in
    ""|*$'\n'*) continue ;;
  esac
  printf '%s=%s\n' "$v" "$val" >> "$RUNTIME/proxy.env"
done
log "wrote $RUNTIME/proxy.env"

# ---- GitHub broker session wiring (sentinel only; never a real credential) ----
# The broker's loopback TLS cert: gh forces https for its api_host override,
# so sessions trust this cert via the generated CA bundle (system roots +
# broker cert). Cert is public material; the key stays 600 in the runtime.
# Generated once and kept stable across reinstalls so trust doesn't churn.
if [ ! -f "$RUNTIME/github-broker-cert.pem" ] || [ ! -f "$RUNTIME/github-broker-key.pem" ]; then
  command -v openssl >/dev/null || fail "openssl not found (needed for the broker loopback cert)"
  openssl req -x509 -newkey rsa:2048 -keyout "$RUNTIME/github-broker-key.pem" \
    -out "$RUNTIME/github-broker-cert.pem" -days 3650 -nodes -subj "/CN=localhost" \
    -addext "subjectAltName=IP:127.0.0.1,DNS:localhost" >/dev/null 2>&1 \
    || fail "failed to generate the broker loopback cert"
  chmod 600 "$RUNTIME/github-broker-key.pem"
  log "generated broker loopback cert"
fi
SYSTEM_CA=""
for candidate in "${SSL_CERT_FILE:-}" /etc/ssl/certs/ca-certificates.crt /run/hatch/egress-tls/ca-bundle.pem; do
  if [ -n "$candidate" ] && [ -f "$candidate" ]; then SYSTEM_CA="$candidate"; break; fi
done
{ [ -n "$SYSTEM_CA" ] && cat "$SYSTEM_CA"; cat "$RUNTIME/github-broker-cert.pem"; } > "$RUNTIME/github-broker-ca.pem"
chmod 644 "$RUNTIME/github-broker-ca.pem"
# Session gitconfig (pilot sets GIT_CONFIG_GLOBAL to this for sessions only;
# ~/.gitconfig is never read or written here). A [user] section set by hand
# (e.g. `git config --global` in a session terminal writes this file) is
# preserved across regeneration; the pilot's git-identity.json, when
# present, is the source of truth and wins over it.
SAVED_GIT_NAME=""
SAVED_GIT_EMAIL=""
if [ -f "$RUNTIME/gitconfig" ]; then
  SAVED_GIT_NAME="$(git config --file "$RUNTIME/gitconfig" user.name 2>/dev/null || true)"
  SAVED_GIT_EMAIL="$(git config --file "$RUNTIME/gitconfig" user.email 2>/dev/null || true)"
fi
cat > "$RUNTIME/gitconfig" <<EOF
[url "https://127.0.0.1:$BROKER_PORT/"]
	insteadOf = https://github.com/
[http "https://127.0.0.1:$BROKER_PORT"]
	sslCAInfo = $RUNTIME/github-broker-cert.pem
[credential "https://127.0.0.1:$BROKER_PORT"]
	username = x-access-token
	helper = "!f() { test \\"\$1\\" = get && printf 'username=x-access-token\\npassword=broker-provided-sentinel\\n'; }; f"
EOF
chmod 644 "$RUNTIME/gitconfig"
if [ -f "$RUNTIME/git-identity.json" ] && command -v python3 >/dev/null 2>&1; then
  IDENTITY_PAIR="$(python3 -c 'import json,sys
try:
 d=json.load(open(sys.argv[1])); print(d.get("name","")); print(d.get("email",""))
except Exception: pass' "$RUNTIME/git-identity.json")"
  SAVED_GIT_NAME="$(printf '%s\n' "$IDENTITY_PAIR" | sed -n '1p')"
  SAVED_GIT_EMAIL="$(printf '%s\n' "$IDENTITY_PAIR" | sed -n '2p')"
fi
if [ -n "$SAVED_GIT_NAME" ] && [ -n "$SAVED_GIT_EMAIL" ]; then
  git config --file "$RUNTIME/gitconfig" user.name "$SAVED_GIT_NAME"
  git config --file "$RUNTIME/gitconfig" user.email "$SAVED_GIT_EMAIL"
  log "session gitconfig carries commit author $SAVED_GIT_NAME <$SAVED_GIT_EMAIL>"
fi
# Session gh config (pilot sets GH_CONFIG_DIR to this for sessions only).
# gh validates api_host as a bare hostname in some commands (gh pr create
# rejects host:port), so on the default port the port is omitted entirely.
mkdir -p "$RUNTIME/gh-config"
if [ "$BROKER_PORT" = "443" ]; then API_HOST="127.0.0.1"; else API_HOST="127.0.0.1:$BROKER_PORT"; fi
cat > "$RUNTIME/gh-config/hosts.yml" <<EOF
github.com:
    user: x-access-token
    oauth_token: broker-provided-sentinel
    git_protocol: https
    api_host: $API_HOST
EOF
printf 'git_protocol: https\n' > "$RUNTIME/gh-config/config.yml"
chmod 644 "$RUNTIME/gh-config/hosts.yml" "$RUNTIME/gh-config/config.yml"
# Interactive App provisioning entry point (prompts, validates, restarts).
printf '#!/bin/sh\nexec python3 "%s/setup_github_broker.py" "$@"\n' "$RUNTIME" > "$RUNTIME/setup-github-broker"
chmod +x "$RUNTIME/setup-github-broker"
# Login terminals re-export the egress CA from /etc/profile.d *after* the
# pilot spawns them, clobbering the session CA pins — so git in a terminal
# fails broker TLS verification even though agent shells work. The user's
# own ~/.profile runs after the system profile; keep a small managed block
# there that re-pins the combined CA bundle (system roots + broker cert)
# for interactive terminals. Marker-delimited and idempotent; removing the
# block restores stock behavior. Scoped to GitHub support: the block is
# only present while a broker credential is provisioned (the setup script
# adds it on successful setup; installs without a credential remove it).
PROFILE_FILE="${HOME}/.profile"
touch "$PROFILE_FILE"
if [ -f "${HOME}/.config/muse-code-space-pilot/github-broker.json" ]; then
  PROFILE_MODE=add
else
  PROFILE_MODE=remove
fi
python3 - "$PROFILE_FILE" "$RUNTIME/github-broker-ca.pem" "$PROFILE_MODE" <<'PY'
import pathlib, sys
profile = pathlib.Path(sys.argv[1])
ca, mode = sys.argv[2], sys.argv[3]
begin, end = "# >>> muse-code-space github broker >>>", "# <<< muse-code-space github broker <<<"
lines = profile.read_text().splitlines()
kept, skipping = [], False
for line in lines:
    if line.strip() == begin: skipping = True
    if not skipping: kept.append(line)
    if line.strip() == end: skipping = False
if mode == "add":
    block = [begin,
             f'export GIT_SSL_CAINFO="{ca}"',
             f'export SSL_CERT_FILE="{ca}"',
             end]
    kept = kept + ([""] if kept and kept[-1] else []) + block
profile.write_text("\n".join(kept) + "\n")
PY
if [ "$PROFILE_MODE" = "add" ]; then
  log "pinned broker CA for login terminals in $PROFILE_FILE"
else
  log "no GitHub credential provisioned; login-terminal CA block left absent in $PROFILE_FILE"
fi
log "wrote session gitconfig + gh config (sentinel only)"
# The real credential is host-local and provisioned separately via Secure
# Vault (see docs); install never creates or overwrites it.
if [ -f "${HOME}/.config/muse-code-space-pilot/github-broker.json" ]; then
  log "found host-local GitHub credential file (left untouched)"
else
  log "no GitHub credential file yet — sessions will fail with a clear broker credential error until one is provisioned (see docs/INSTALL_GUIDE_FOR_MUSE_ASSISTENT.md)"
fi

# Spotify is connected through the app, not provisioned by the installer.
if [ -f "${HOME}/.config/muse-code-space-pilot/spotify.json" ]; then
  log "found host-local Spotify config (left untouched)"
else
  log "no Spotify config yet — companion music stays disconnected until the user connects Spotify in the app"
fi

# ---- systemd units (rendered from repo templates) ----
render_unit() {
  sed -e "s|@PILOT_DIR@|${RUNTIME}|g" \
      -e "s|@PILOT_USER@|${PILOT_USER}|g" \
      -e "s|@PILOT_HOME@|${HOME}|g" \
      -e "s|@PI_BIN@|${PI_BIN}|g" \
      -e "s|@PILOT_PORT@|${PILOT_PORT}|g" \
      -e "s|@BROKER_PORT@|${BROKER_PORT}|g" \
      "$REPO_DIR/systemd/$1" > "$RUNTIME/$1"
}
render_unit muse-code-space-pilot.service
render_unit muse-code-space-github-broker.service

if [ "$ENABLE" = "1" ]; then
  command -v systemctl >/dev/null || fail "no systemctl; re-run with --no-enable and supervise via watchdog/cron"
  [ -d /run/systemd/system ] || fail "systemd not running; re-run with --no-enable"
  [ "$(id -u)" = "0" ] || fail "unit install needs root; re-run as root or with sudo"
  cp "$RUNTIME/muse-code-space-pilot.service" /etc/systemd/system/muse-code-space-pilot.service
  cp "$RUNTIME/muse-code-space-github-broker.service" /etc/systemd/system/muse-code-space-github-broker.service
  systemctl daemon-reload
  systemctl enable muse-code-space-github-broker.service muse-code-space-pilot.service || fail "unit enable failed"
  # --now does not reload an already-running process after copying new code.
  systemctl restart muse-code-space-github-broker.service || fail "broker unit failed to restart"
  systemctl restart muse-code-space-pilot.service || fail "pilot unit failed to restart"
  log "units enabled and restarted"
fi

# ---- watchdog cron (every 2m, silent unless recovery fails) ----
if [ "$CRON" = "1" ] && command -v crontab >/dev/null; then
  if crontab -l 2>/dev/null | grep -Fq "$RUNTIME/watchdog.sh"; then
    log "watchdog cron already present"
  else
    (crontab -l 2>/dev/null; echo "*/2 * * * * MUSE_CODE_SPACE_PILOT_DIR=$RUNTIME MUSE_CODE_SPACE_PILOT_PORT=$PILOT_PORT MUSE_CODE_SPACE_GITHUB_BROKER_PORT=$BROKER_PORT MUSE_CODE_SPACE_PI_BIN=$PI_BIN $RUNTIME/watchdog.sh") | crontab -
    log "watchdog cron installed"
  fi
fi

# ---- verify ----
if [ "$ENABLE" = "1" ]; then
  PILOT_OK=0
  for ((i=1; i<=60; i++)); do
    if curl -fsS -m 5 "http://127.0.0.1:$PILOT_PORT/health" | grep -q '"ok":true'; then PILOT_OK=1; break; fi
    sleep 1
  done
  [ "$PILOT_OK" = "1" ] || fail "Pi pilot is down — check $RUNTIME/pilot.log"
  log "Pi pilot $PILOT_PORT: UP"
fi
log "done"
