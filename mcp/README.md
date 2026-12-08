# volta-mcp — agent access to Volta (prototype)

A Streamable HTTP [MCP](https://modelcontextprotocol.io) server that lets an
agent client such as Grok Bot read the car's state and request confirmed
vehicle commands. It is a thin adapter over volta-api. It never talks to Tesla
and holds no Tesla credentials: reads come from recorded TeslaMate and Fleet
Telemetry data, and commands go through volta-api → commander →
`tesla-http-proxy`. See
[docs/tesla-integration-feasibility.md](../docs/tesla-integration-feasibility.md)
for the design, the open blockers and the rollout plan.

**Status: prototype, tested only against fakes.** It has not been deployed or
connected to a live volta-api, and `share_destination` does not exist in
volta-api or commander yet (stage 2).

## Tools

| Tool | When offered | Effect |
|---|---|---|
| `list_vehicles`, `get_vehicle_status` | always | Read recorded data. Never wakes the car; costs nothing at Tesla. |
| `get_vehicle_location` | `VOLTA_MCP_SHARE_LOCATION=true` | Latest recorded coordinates and place name. Off by default because the agent's provider receives them. |
| `lock_vehicle`, `start_climate`, `stop_climate`, `set_cabin_temperature`, `start_charging`, `stop_charging`, `set_charge_limit`, `send_destination` | `VOLTA_MCP_COMMANDS_ENABLED=true` | Creates a pending command; nothing reaches the car yet. |
| `unlock_vehicle`, `open_trunk`, `open_frunk`, `remote_start` | also named in `VOLTA_MCP_ENABLE_HIGH_RISK` | Same, but always confirmed out of band. Off by default. |
| `confirm_command`, `cancel_command` | with commands | Sends or discards a pending command. |

## Confirmation

Every command takes two calls: the command tool returns a `confirmation_id`
and a one-line summary, and `confirm_command` sends it.

- `out_of_band` (default): a 6-digit code goes to the owner through the
  notifier. The model never sees it, so the user has to read it back. Three
  wrong codes discard the command.
- `chat`: no code. The model is told to ask the user first. Use this only for
  standard commands, and only if you accept that a prompt-injected model could
  confirm on its own.

Pending commands expire after 2 minutes, with at most 5 open at once. Commands
are capped at 6 sent per minute. The `confirmation_id` is volta-api's
`Idempotency-Key`, so a repeated confirm replays the stored result instead of
sending again. A transport failure reports `command_outcome_unknown` and is
never retried automatically. Behind this, commander enforces its own budgets,
idempotency and wake policy.

## Security

- Listens on loopback only; the config refuses any other address. Publish it
  tailnet-only with `tailscale serve`, never Funnel.
- A bearer token is required on every request. Only its SHA-256 hash is stored,
  and the comparison is constant-time.
- DNS-rebinding protection: `Host` must be in the allowlist, and a browser
  `Origin`, when sent, must be in `VOLTA_MCP_ALLOWED_ORIGINS`.
- Requests are capped at 64 KB. Batching is refused, and sessions are capped
  and expire when idle.
- Credentials (the volta-api device token and the bearer hash) are stored in
  `state.enc`:
  - sealed with AES-256-GCM, with a fresh nonce on every write and AAD that
    binds the format version;
  - written atomically with 0600 permissions in a 0700 directory;
  - encrypted with a key that comes from `VOLTA_MCP_ENCRYPTION_KEY` and is
    never stored on disk.
- `audit.jsonl` records the tool, the command, a 6-character reference and the
  outcome. It never records destinations, coordinates, codes, tokens or VINs.
- No runtime dependencies. The MCP subset (initialize, ping, tools/list,
  tools/call, sessions, DELETE) is implemented directly. It answers with JSON,
  not SSE, which the spec allows for tool-only servers.

## Run and verify without Tesla

```sh
cd mcp
bun install --frozen-lockfile
bun run typecheck
bun test            # fake volta-api on loopback, synthetic fixtures only
```

To run it locally against a fake:

```sh
export VOLTA_MCP_DATA_DIR=/tmp/volta-mcp VOLTA_MCP_ENCRYPTION_KEY="$(openssl rand -base64 32)"
bun src/cli.ts set-device-token < device-token-file     # stdin, never argv
bun src/cli.ts new-bearer /tmp/volta-mcp-bearer          # 0600 file; only its hash is kept
VOLTA_API_URL=http://127.0.0.1:<fake-port> VOLTA_MCP_COMMANDS_ENABLED=true \
  VOLTA_MCP_NOTIFY_FILE=/tmp/volta-mcp-codes bun src/index.ts
```

| Variable | Default | Meaning |
|---|---|---|
| `VOLTA_MCP_LISTEN` | `127.0.0.1:8860` | Loopback address and port |
| `VOLTA_MCP_ALLOWED_HOSTS` | – | Extra `Host` values, such as the `tailscale serve` name with its port |
| `VOLTA_MCP_ALLOWED_ORIGINS` | – | Browser origins to admit; requests without an Origin header are unaffected |
| `VOLTA_API_URL` | `http://127.0.0.1:8081` | volta-api; must be loopback HTTP or HTTPS |
| `VOLTA_MCP_DATA_DIR` | required | Holds `state.enc` and `audit.jsonl` |
| `VOLTA_MCP_ENCRYPTION_KEY` | required | Base64 of 32 random bytes |
| `VOLTA_MCP_COMMANDS_ENABLED` | `false` | Offer command tools |
| `VOLTA_MCP_CONFIRMATION` | `out_of_band` | `out_of_band` or `chat` (standard commands only) |
| `VOLTA_MCP_NOTIFY_FILE` | – | Development notifier: approval codes are appended to this 0600 file |
| `VOLTA_MCP_ENABLE_HIGH_RISK` | – | Comma list drawn from `unlock_vehicle,open_trunk,open_frunk,remote_start` |
| `VOLTA_MCP_SHARE_LOCATION` | `false` | Offer `get_vehicle_location` |
| `VOLTA_MCP_VEHICLE_ID` | – | Default vehicle when the agent does not name one |
