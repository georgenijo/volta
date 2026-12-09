#!/usr/bin/env bash
# One-command setup of volta-mcp for Grok Bot on the Volta server.
#
#   sudo deploy/mcp/install.sh [--port 8862] [--dry-run]
#   sudo deploy/mcp/install.sh --uninstall
#
# Run from a checkout of main on the server that runs volta-api. It builds and
# installs volta-mcp, pairs it with volta-api, mints Grok Bot's bearer, starts
# the systemd service on loopback, and publishes it TAILNET-ONLY with
# `tailscale serve` (never Funnel). Safe to run again: finished steps are kept.
set -euo pipefail

ROOT=${VOLTA_MCP_ROOT:-}                     # path prefix, for tests only
API_URL=${VOLTA_MCP_API_URL:-http://127.0.0.1:8081}
LISTEN_PORT=${VOLTA_MCP_LISTEN_PORT:-8860}
PORT=
DRY=0
UNINSTALL=0
SVC_USER=volta-mcp

usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
die() { echo "install: $*" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }
run() { if ((DRY)); then printf '+ %s\n' "$*"; else "$@"; fi; }

while (($#)); do
  case $1 in
    --port)
      if ! [[ ${2:-} =~ ^[0-9]+$ ]] || (($2 < 1 || $2 > 65535)); then die '--port needs a number from 1 to 65535'; fi
      PORT=$2; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage ;;
    *) die "unknown option: $1" ;;
  esac
done
repo=$(cd "$(dirname "$0")/../.." && pwd)
BIN=$ROOT/usr/local/bin/volta-mcp
HOME_DIR=$ROOT/var/lib/volta-mcp
UNIT=$ROOT/etc/systemd/system/volta-mcp.service
BEARER=$HOME_DIR/grok-bearer
# The tailnet port this install published, for reruns and --uninstall. Kept
# outside the service user's directory so that account can't steer root.
PORT_FILE=$ROOT/etc/volta-mcp/serve-port
as_user() { runuser -u "$SVC_USER" -- env VOLTA_HOME="$HOME_DIR" "$BIN" "$@"; }

[[ -n $ROOT || $EUID -eq 0 ]] || die 'run with sudo'
# sudo's secure_path usually lacks ~/.bun/bin: fall back to the invoking user's bun.
BUN=${BUN:-$(command -v bun || true)}
if [[ -z $BUN && -n ${SUDO_USER:-} ]]; then
  candidate="$(getent passwd "$SUDO_USER" | cut -d: -f6 || true)/.bun/bin/bun"
  [[ -x $candidate ]] && BUN=$candidate
fi
if ((UNINSTALL)); then needed=(systemctl); else needed=(tailscale docker systemctl curl runuser); fi
for cmd in "${needed[@]}"; do
  command -v "$cmd" >/dev/null || die "missing $cmd"
done
((UNINSTALL)) || [[ -n $BUN ]] || die 'bun not found: install it, or run with BUN=/path/to/bun'

valid_port() { [[ $1 =~ ^[0-9]{1,5}$ ]] && (($1 >= 1 && $1 <= 65535)); }
OLD_PORT=$(cat "$PORT_FILE" 2>/dev/null || true)
if [[ -n $OLD_PORT ]] && ! valid_port "$OLD_PORT"; then die "bad port in $PORT_FILE"; fi
PORT=${PORT:-${OLD_PORT:-8862}}
[[ $PORT != "$LISTEN_PORT" ]] || die "--port must differ from the loopback port $LISTEN_PORT"

say 'Checking Tailscale'
dns=$( (tailscale status --json | "$BUN" -e 'const j = await Bun.stdin.json(); console.log((j.Self?.DNSName ?? "").replace(/\.$/, ""))') 2>/dev/null || true)
serve_json=$(tailscale serve status --json 2>/dev/null) || serve_json=FAILED
# Is <dns>:<port> free, already ours, taken by something else, or (never) funnelled?
serve_state() {
  if [[ $serve_json == FAILED || -z $dns ]]; then echo unknown; return; fi
  printf '%s' "$serve_json" | HP="$dns:$1" P="$1" TARGET="http://127.0.0.1:$LISTEN_PORT" "$BUN" -e '
    const text = await Bun.stdin.text();
    const j = text.trim() ? JSON.parse(text) : {};
    const { HP, P, TARGET } = process.env;
    if (j.AllowFunnel?.[HP]) { console.log("funnel"); process.exit(); }
    const web = j.Web?.[HP];
    if (web) { const hs = Object.values(web.Handlers ?? {}); console.log(hs.length && hs.every(h => h.Proxy === TARGET) ? "ours" : "taken"); process.exit(); }
    console.log(j.TCP?.[P] ? "taken" : "free");'
}
if ((UNINSTALL)); then
  say 'Removing volta-mcp (state in /var/lib/volta-mcp is kept)'
  # Only ever remove the serve route if it is the one this install made.
  if [[ -n $BUN && $(serve_state "$PORT") == ours ]]; then
    run tailscale serve --https="$PORT" off || echo "Could not remove the tailscale serve route on port $PORT; remove it with: tailscale serve --https=$PORT off" >&2
  else
    echo "No volta-mcp route found on port $PORT; tailscale serve left as is."
  fi
  run systemctl disable --now volta-mcp || true
  run rm -f "$UNIT" "$PORT_FILE"
  run rmdir --ignore-fail-on-non-empty "$(dirname "$PORT_FILE")" 2>/dev/null || true
  run systemctl daemon-reload
  echo "Also revoke its volta-api device: docker exec <api container> bun run cli devices, then cli revoke <id>."
  exit 0
fi

[[ $dns == *.ts.net ]] || die 'no MagicDNS name: is Tailscale up, with MagicDNS and HTTPS certificates on for the tailnet?'
[[ $serve_json != FAILED ]] || die 'tailscale serve status failed'
serve_state=$(serve_state "$PORT")
case $serve_state in
  funnel) die "$dns:$PORT is exposed with Funnel; turn that off first (tailscale funnel --https=$PORT off)" ;;
  taken) die "tailscale serve already uses port $PORT for something else; pick another with --port" ;;
esac
echo "Tailnet address: https://$dns:$PORT/mcp ($serve_state)"

say 'Building volta-mcp'
# Compiled straight from the checkout into a temporary directory: no packages
# to install (it has no runtime dependencies) and nothing written to the checkout.
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
run "$BUN" build --compile "$repo/mcp/src/main.ts" --outfile "$build/volta-mcp" >/dev/null
# Install beside the target, then rename over it: a running binary is replaced, not rewritten.
run install -D -m 0755 "$build/volta-mcp" "$BIN.new"
run mv -f "$BIN.new" "$BIN"

say 'Service account and state directory'
id -u "$SVC_USER" >/dev/null 2>&1 || run useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$SVC_USER"
run mkdir -p "$HOME_DIR"
run chown "$SVC_USER:$SVC_USER" "$HOME_DIR"
run chmod 0700 "$HOME_DIR"

say 'Writing config.env'
tz=$(timedatectl show -p Timezone --value 2>/dev/null || true)
managed='^(VOLTA_API_URL|VOLTA_MCP_LISTEN|VOLTA_MCP_ALLOWED_HOSTS|VOLTA_TIME_ZONE)='
cfg=$(umask 077; mktemp)
{
  if [[ -f $HOME_DIR/config.env ]]; then grep -Ev "$managed" "$HOME_DIR/config.env" || true; else echo '# volta-mcp settings; see mcp/README.md. install.sh rewrites the keys below.'; fi
  echo "VOLTA_API_URL=$API_URL"
  echo "VOLTA_MCP_LISTEN=127.0.0.1:$LISTEN_PORT"
  echo "VOLTA_MCP_ALLOWED_HOSTS=$dns:$PORT,$dns"
  if [[ -n $tz ]]; then echo "VOLTA_TIME_ZONE=$tz"; fi
} >"$cfg"
if ((DRY)); then sed 's/^/  | /' "$cfg"; fi
run install -m 0600 "$cfg" "$HOME_DIR/config.env"
rm -f "$cfg"
run chown "$SVC_USER:$SVC_USER" "$HOME_DIR/config.env"

if ((DRY)); then
  say 'Dry run: would pair with volta-api, mint the bearer, install the service and run'
  echo "+ tailscale serve --bg --https=$PORT http://127.0.0.1:$LISTEN_PORT"
  exit 0
fi

say 'Pairing with volta-api'
set +e; out=$(as_user check 2>&1); status=$?; set -e
if ((status == 3)); then
  code=${VOLTA_PAIR_CODE:-}
  if [[ -z $code ]]; then
    cid=$(docker ps -q --filter label=com.docker.compose.project=volta --filter label=com.docker.compose.service=api | head -n1)
    [[ -n $cid ]] || die "volta-api container not found; start it, or set VOLTA_PAIR_CODE to a code from volta-api's 'bun run cli pair'"
    code=$(docker exec "$cid" bun run cli pair | grep -oE '\b[A-HJ-NP-Z2-9]{8}\b' | tail -n1 || true)
    [[ -n $code ]] || die 'could not read a pairing code from volta-api'
  fi
  as_user pair "$code" --name 'Grok Bot (volta-mcp)'
  set +e; out=$(as_user check 2>&1); status=$?; set -e
fi
((status == 0)) || die "volta-api read failed: $out"
echo "$out"

say "Grok Bot's bearer"
if [[ -f $BEARER ]]; then echo "Keeping the existing bearer in $BEARER"; else as_user new-bearer "$BEARER"; fi

say 'Starting the service'
install -D -m 0644 "$repo/deploy/mcp/volta-mcp.service" "$UNIT"
systemctl daemon-reload
systemctl enable volta-mcp >/dev/null
systemctl restart volta-mcp
for _ in $(seq 50); do
  [[ $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$LISTEN_PORT/mcp" || true) == 401 ]] && break
  sleep 0.2
done

say 'Publishing on the tailnet (tailscale serve, not Funnel)'
[[ $serve_state == ours ]] || tailscale serve --bg --https="$PORT" "http://127.0.0.1:$LISTEN_PORT" >/dev/null
printf '%s\n' "$PORT" >"$build/serve-port"
install -D -m 0644 "$build/serve-port" "$PORT_FILE"

say 'Verifying through the tailnet'
url="https://$dns:$PORT/mcp"
anon=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$url" || true)
[[ $anon == 401 ]] || die "expected 401 without a bearer from $url, got $anon"
hdr=$(umask 077; mktemp)
trap 'rm -rf "$build" "$hdr"' EXIT
printf 'Authorization: Bearer %s\n' "$(tr -d '\n' <"$BEARER")" >"$hdr"
authed=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$url" -H @"$hdr" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}' || true)
[[ $authed == 200 ]] || die "MCP initialize through $url returned $authed (403 means a Host mismatch: add the Host tailscale sends to VOLTA_MCP_ALLOWED_HOSTS)"
echo "OK: MCP answers at $url with the bearer, and refuses without it."
# Moved with --port: drop the old route, but only if it is still ours.
if [[ -n $OLD_PORT && $OLD_PORT != "$PORT" && $(serve_state "$OLD_PORT") == ours ]]; then
  tailscale serve --https="$OLD_PORT" off >/dev/null
  echo "Removed the old route on port $OLD_PORT."
fi

cat <<EOF

Done. In Grok Bot:
  1. Settings → Connect Tailscale; allow "Bot computers can reach".
     In the Tailscale admin console, approve Grok Bot's device and let it reach
     only this server on tcp:$PORT.
  2. Add an MCP connector:
       URL:     $url
       Header:  Authorization: Bearer <token>
     Show the token here and paste it straight into Grok Bot:
       sudo cat $BEARER
  3. Ask Grok: "How's my car's battery?"

Read-only: no vehicle commands, no location. Rotate the bearer by deleting
$BEARER and running this again. Remove everything with: sudo $0 --uninstall
EOF
