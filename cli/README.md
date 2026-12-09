# volta: Volta for the terminal and for agents

One command with three front ends over the same tools:

| Front end | Used from | Reaches volta-api through |
|---|---|---|
| `volta status`, `volta drives`, `volta lock`, … | Your terminal | Tailscale, from any of your machines |
| `volta mcp` (MCP over stdio) | Claude Code, T3 Code and Codex on your machines | Tailscale |
| `volta serve` (Streamable HTTP MCP) | Grok Bot, in xAI's cloud | `tailscale serve` on the server; Grok Bot joins the tailnet |

It is a thin client of volta-api and never talks to Tesla. Reads come from
recorded TeslaMate and Fleet Telemetry data, so they never wake the car and
cost nothing at Tesla. Commands go through volta-api → commander →
`tesla-http-proxy`. It holds no Tesla credentials: only its own revocable
Volta device token, stored encrypted. Background and plan:
[docs/tesla-integration-feasibility.md](../docs/tesla-integration-feasibility.md).

**Status:** tested against a fake volta-api only. Commands also need stage 2:
`share_destination` in commander and volta-api, and Tesla command consent.

## Install and pair a machine

```sh
cd cli && bun install --frozen-lockfile && bun run build
install -m 0755 dist/volta ~/.local/bin/volta     # or: alias volta="bun $PWD/src/main.ts"

volta setup https://<volta-api tailnet URL>       # the address the iPhone app uses
volta pair <CODE>                                 # code from the volta-api pairing CLI on the server
volta status
# 72% (240 mi), disconnected, locked, climate off, asleep — data 5 min ago
```

Each machine gets its own device token. Revoke one with `bun run cli revoke <id>`
in volta-api; `volta pair` prints the id.

## Commands

```text
volta status [--json] | vehicles | location | battery | records
volta summary [today|7d|30d] | drives [N] | charges [N] | mileage [day|week|month]
volta lock | climate on|off | temp <C> | charge start|stop | charge-limit <PCT> | nav <destination...>
volta mcp | serve | new-bearer <file> | setup <url> | pair <CODE>
```

Vehicle commands are off until `VOLTA_COMMANDS_ENABLED=true`. When enabled,
the CLI shows a summary and asks `[y/N]`. Without a terminal it refuses unless
you pass `--yes`.

## Agents

**Claude Code, T3 Code, Codex (stdio):**

```sh
claude mcp add volta -- volta mcp
```

For T3 Code and Codex, register the command `volta mcp`. Every command is two
tool calls: the command tool returns a `confirmation_id`, and `confirm_command`
sends it. It's safe to auto-approve the read tools and the command-request
tools, because they send nothing to the car. **Keep `confirm_command` on "ask
every time"**: the host's approval prompt is the human gate the model can't
bypass.

**Grok Bot (HTTP):** see [deploy/cli/README.md](../deploy/cli/README.md).
`volta serve` is read-only by default. If commands are enabled there, they
default to out-of-band confirmation: a 6-digit code goes to the owner through
a notifier the model can't read. Grok Bot has no host approval prompt we can
rely on.

## Tools

| Tool | Offered | Notes |
|---|---|---|
| `list_vehicles`, `get_vehicle_status` | Always | Status includes `dataAgeSeconds`; the car is not polled |
| `get_activity_summary`, `get_recent_drives`, `get_recent_charges`, `get_battery_health`, `get_records`, `get_mileage` | Always | Addresses, place names and coordinates are removed unless location sharing is on; route paths are always removed |
| `get_vehicle_location` | `VOLTA_SHARE_LOCATION=true` | Off by default: the agent's model provider sees whatever tools return |
| `lock_vehicle`, `start_climate`, `stop_climate`, `set_cabin_temperature`, `start_charging`, `stop_charging`, `set_charge_limit`, `send_destination`, `confirm_command`, `cancel_command` | `VOLTA_COMMANDS_ENABLED=true` | Two-step; max 5 pending, 2-minute expiry, 6 sends per minute; the confirmation id is volta-api's `Idempotency-Key` |
| `unlock_vehicle`, `open_trunk`, `open_frunk`, `remote_start` | MCP only, named in `VOLTA_ENABLE_HIGH_RISK` | Always confirmed out of band; never offered by the CLI |

## Settings

Settings live in `$VOLTA_HOME/config.env` (default `~/.config/volta-cli`) as
`KEY=VALUE` lines; environment variables override them. Unknown keys are
refused, so a typo can't silently leave a safety default in place.

| Setting | Default | Meaning |
|---|---|---|
| `VOLTA_API_URL` | – (set by `volta setup`) | volta-api; HTTPS, or loopback HTTP |
| `VOLTA_VEHICLE_ID` | only vehicle | Default vehicle |
| `VOLTA_TIME_ZONE` | system zone | Day boundaries for summaries and records |
| `VOLTA_COMMANDS_ENABLED` | `false` | Offer vehicle commands |
| `VOLTA_CONFIRMATION` | `chat` (CLI, `mcp`); `out_of_band` (`serve`) | How standard commands are confirmed |
| `VOLTA_NOTIFY_FILE` | – | Development notifier for out-of-band codes (0600 file) |
| `VOLTA_ENABLE_HIGH_RISK` | – | Comma list from `unlock_vehicle,open_trunk,open_frunk,remote_start` |
| `VOLTA_SHARE_LOCATION` | `false` | Offer location and keep addresses in history |
| `VOLTA_ENCRYPTION_KEY` | `$VOLTA_HOME/key` | Base64 of 32 bytes; overrides the key file (e.g. from a secret manager) |
| `VOLTA_MCP_LISTEN` | `127.0.0.1:8860` | `serve` address; loopback only |
| `VOLTA_MCP_ALLOWED_HOSTS` | loopback | Extra `Host` values for `serve`, e.g. the `tailscale serve` name and port |
| `VOLTA_MCP_ALLOWED_ORIGINS` | – | Browser origins `serve` admits |

## Security

- **Credentials.** The device token and the `serve` bearer hash are stored in
  `state.enc`:
  - sealed with AES-256-GCM, with a fresh nonce on every write and AAD that
    binds the format version;
  - written atomically, with 0600 files in a 0700 directory.

  The key comes from `VOLTA_ENCRYPTION_KEY` or the 0600 `key` file. The key file
  keeps the token out of backups and copies of the state file. It doesn't stop
  someone who can already read your files; use `VOLTA_ENCRYPTION_KEY` from a
  secret manager for that.
- **`serve`:**
  - listens on loopback only;
  - needs a bearer token, compared in constant time against the stored hash;
  - checks `Host` and `Origin` against allowlists, to block DNS rebinding;
  - caps requests at 64 KB and refuses batching;
  - caps sessions and expires them when idle.
- **Audit log.** `audit.jsonl` records the transport, tool, command, a
  6-character reference and the outcome. It never records destinations,
  coordinates, codes, tokens or VINs.
- **Dependencies.** None at runtime. The MCP subset (initialize, ping,
  tools/list, tools/call, and sessions over HTTP) is implemented directly. It
  has been checked against the official MCP TypeScript SDK client, version
  1.32.2, over both stdio and HTTP.

## Develop

```sh
cd cli
bun install --frozen-lockfile
bun run typecheck
bun test          # loopback fake volta-api, synthetic fixtures, spawns the real CLI
```
