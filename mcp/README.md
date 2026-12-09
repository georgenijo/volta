# volta-mcp: Volta for Grok Bot

A small MCP server that gives Grok Bot read access to Volta: battery, range,
charging, lock and climate state, and driving and charging history.

- **How Grok Bot reaches it:** the server listens on loopback and is published
  tailnet-only with `tailscale serve`. Grok Bot joins the tailnet through its
  **Connect Tailscale** setting.
- **Where the data comes from:** volta-api's recorded TeslaMate and Fleet
  Telemetry data. It never calls Tesla, never wakes the car, and costs nothing
  at Tesla.

**Setup:** run `sudo deploy/mcp/install.sh` on the server, then follow
[deploy/mcp/README.md](../deploy/mcp/README.md).

Background and plan: [docs/tesla-integration-feasibility.md](../docs/tesla-integration-feasibility.md).

## Tools

| Tool | What Grok gets |
|---|---|
| `list_vehicles` | Your vehicles |
| `get_vehicle_status` | Battery %, range (km and mi), charging, lock and sentry, climate, and how old the data is |
| `get_activity_summary` | Distance, drives, charges, energy, efficiency and charging cost for today, 7 or 30 days |
| `get_recent_drives` / `get_recent_charges` | Latest 1–25, optionally within a date range |
| `get_battery_health` | Capacity, health %, range at 100%, idle drain |
| `get_records` / `get_mileage` | Personal bests; distance per day, week or month |
| `get_vehicle_location` | Only with `VOLTA_SHARE_LOCATION=true` |

Each history tool returns only a fixed list of fields, so anything new
volta-api adds stays out until it is listed. Addresses, place names and
coordinates are kept only when location sharing is on, and drive routes never
are. Whatever a tool returns goes to xAI.

Vehicle commands exist in the code but are off: lock, climate, charging and
charge limit. Send destination and remote start are never offered until
volta-api has those commands (stage 2 in the plan). Commands would also need
out-of-band approval codes. Unlock, the trunks and remote start are disabled by
default even then.

## Security

- **Network:**
  - listens on loopback only, and refuses any other address;
  - the systemd unit only allows loopback traffic;
  - the service runs as its own unprivileged user.
- **Requests:**
  - a bearer token is required, compared in constant time against a stored
    SHA-256 hash. The token itself stays in `/var/lib/volta-mcp/grok-bearer`
    (0600, root and the service user only) so you can paste it into Grok Bot;
  - `Host` and `Origin` are checked against allowlists, to block DNS rebinding;
  - requests are capped at 64 KB, batching is refused, and sessions are capped;
  - command requests are rate-limited, and five wrong approval codes lock out
    commands for 15 minutes.
- **Credentials:** the volta-api device token and the bearer hash are stored
  in `state.enc`:
  - sealed with AES-256-GCM, written atomically;
  - 0600 files in a 0700 directory;
  - the key is in a 0600 `key` file beside it, or in `VOLTA_ENCRYPTION_KEY`.
    The key file keeps a copied or backed-up `state.enc` unreadable on its
    own; it does not protect against someone who can read the whole directory.
- **Audit log:** `audit.jsonl` never records destinations, coordinates, codes,
  tokens or VINs.
- **Dependencies:** none at runtime. The MCP subset (initialize, ping,
  tools/list, tools/call, sessions) is implemented directly. It has been checked
  against the official MCP TypeScript SDK client, version 1.32.2.

## Settings

The installer writes `/var/lib/volta-mcp/config.env`. Extra keys you add there
are kept when it runs again. Unknown keys are refused, so a typo can't silently
leave a safety default in place.

| Setting | Default | Meaning |
|---|---|---|
| `VOLTA_API_URL` | set by installer | volta-api; HTTPS, or loopback HTTP |
| `VOLTA_MCP_LISTEN` | `127.0.0.1:8860` | Loopback address |
| `VOLTA_MCP_ALLOWED_HOSTS` | set by installer | The tailnet name and port Grok Bot uses |
| `VOLTA_MCP_ALLOWED_ORIGINS` | – | Browser origins to admit |
| `VOLTA_TIME_ZONE` | server zone | Day boundaries for summaries and records |
| `VOLTA_VEHICLE_ID` | the only vehicle | Default vehicle |
| `VOLTA_SHARE_LOCATION` | `false` | Offer location and keep addresses |
| `VOLTA_COMMANDS_ENABLED` | `false` | Offer vehicle commands (not ready; see the plan) |
| `VOLTA_CONFIRMATION`, `VOLTA_NOTIFY_FILE`, `VOLTA_ENABLE_HIGH_RISK` | out-of-band, –, – | Command confirmation; only relevant once commands exist |

## Develop

```sh
cd mcp
bun install --frozen-lockfile
bun run typecheck
bun test    # fake volta-api, synthetic fixtures; also runs install.sh end to end with stub system tools
```
