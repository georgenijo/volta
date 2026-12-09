# Tesla control for agents (Grok Bot): feasibility

Checked **2026-12-08**. Desk research and fake-backed tests only. No Tesla
endpoint, live Volta service, developer portal or sign-in was used. Quotes from
Tesla, xAI and Tailscale pages come from documentation reads and should be
rechecked when each stage starts.

## Verdict

**Feasible, and most of it already exists.** Volta does not need Tessie or a
new Tesla client. The repo already has the hard parts:

| Need | Already in Volta |
|---|---|
| Registered Fleet API app, public key at `/.well-known/appspecific/com.tesla.3p.public-key.pem`, partner registration | [TESLA_SIGN_IN.md](TESLA_SIGN_IN.md): the app is registered on a domain George owns, and the key is served by `deploy/edge` |
| OAuth with PKCE, refresh rotation, tokens encrypted at rest | `commander/oauth.go`, `commander/store.go` (AES-256-GCM, atomic, single writer) |
| Signed commands through Tesla's `tesla-http-proxy` | [commander](../commander/README.md): pinned v0.4.1, loopback/private network only |
| Allowlisted command contract with idempotency, budgets and wake policy | `commander/commands.go`, `server/src/commands.ts`, [INTEGRATION.md](../commander/INTEGRATION.md) |
| Battery, range, charge, lock, climate and location reads with no wake and no Fleet cost | volta-api `GET /v1/vehicles/{id}/status`, from TeslaMate plus Fleet Telemetry |
| Virtual key | Modern Fleet Telemetry needs it, so it is probably paired already ([TELEMETRY_RUNBOOK.md](TELEMETRY_RUNBOOK.md)); confirm in the Tesla app |

The missing pieces are small:

1. **An agent front end.** Built in this PR as the [`volta` CLI](../cli/README.md),
   with a local MCP mode for Claude Code, T3 Code and Codex, and a
   tailnet-only HTTP MCP for Grok Bot.
2. A **`share_destination` command** in commander and volta-api for "send to
   navigation".
3. **Command consent**: Volta's Tesla grant is read-only today.
4. **A way for Grok Bot to reach it privately.**
5. **An out-of-band approval channel** if George wants confirmations a
   prompt-injected model cannot satisfy.

## Architecture

```text
terminal: volta status / drives / lock …        ─┐
Claude Code / T3 Code / Codex: `volta mcp` (stdio)├─ on George's machines, over Tailscale
                                                  │  Bearer <per-machine Volta device token>
Grok Bot (xAI cloud)                              │
  │  Streamable HTTP, Bearer <serve secret>       │
  │  joined to the tailnet ("Connect Tailscale")  │
  ▼                                               │
tailscale serve https://<host>.<tailnet>.ts.net:<port>/mcp   (tailnet-only, no Funnel)
  ▼                                               │
volta serve 127.0.0.1:8860 (systemd, read-only)   │
  │  Bearer <its own device token>                │
  ▼                                               ▼
volta-api  (tailnet HTTPS; loopback :8081 on the server)
  ├─ reads ──▶ TeslaMate Postgres + Fleet Telemetry tables     (no Tesla call, no wake)
  └─ commands ──▶ commander :8090  (internal secret; Tesla OAuth tokens AES-256-GCM;
                     idempotency, per-vehicle budget, one wake + one retry)
                     └─▶ tesla-http-proxy (signing key) ──▶ Fleet API ──▶ car
```

Every front end uses the same tools, validation and confirmation code. Each
machine, and the Grok Bot server, has its own device token, stored encrypted in
`$VOLTA_HOME/state.enc`.

Why this shape:

- **One credential owner.** Tesla tokens and the signing key stay where they
  already are. Each `volta` install holds only its own revocable Volta device token (and,
  for `serve`, the hash of its bearer secret). Revoke the device in volta-api
  (`bun run cli revoke <id>`) to cut the agent off without touching Tesla.
- **Reads are free and never wake the car.** Agents poll. Routing reads through
  recorded telemetry means a chatty agent costs nothing and does not drain the
  battery. The trade-off is staleness while the car sleeps, so every read
  returns `dataAgeSeconds`.
- **Commands reuse commander's guarantees**: allowlist, idempotency receipts,
  `command_outcome_unknown` instead of blind retries, a budget shared with
  telemetry, and at most one wake per command.

## Research findings

### Fleet API registration (personal use)

- Tesla allows a personal account. The access request still asks for "legal
  business details, application name, description, and purpose of usage", and
  needs a verified email and MFA
  ([what-is-fleet-api](https://developer.tesla.com/docs/fleet-api/getting-started/what-is-fleet-api)).
  No approval time is published.
- Volta's app is already approved for read scopes (Vehicle Information and
  Vehicle Location). Commands need **Vehicle Commands**, plus **Vehicle Charging
  Management** for start/stop charging and charge limit, added to the same app
  and then a fresh consent ([scopes](https://developer.tesla.com/docs/fleet-api/authentication/overview)).
- Refresh tokens are single-use and expire after 3 months. The previous token
  stays valid for 24 hours
  ([third-party tokens](https://developer.tesla.com/docs/fleet-api/authentication/third-party-tokens)).
  Commander already persists the rotated token before using it, and never wakes
  the car just to keep the login alive.

### Pricing and billing

The [developer home page](https://developer.tesla.com/) and
[billing and limits](https://developer.tesla.com/docs/fleet-api/billing-and-limits) say:

| Category | Rate | Per call |
|---|---|---|
| Commands | 1,000 per $1 | $0.001 |
| Data (live `vehicle_data`) | 500 per $1 | $0.002 |
| Wakes | 50 per $1 | $0.02 |
| Streaming signals | 150,000 per $1 | ≈ $0.0000067 |

- "Each account receives a $10 monthly discount."
- The default billing limit is 0. Usage stops at the cap.
- Every response below HTTP 500 is billed, **including 4xx errors**.
- Rate limits per vehicle: 30 commands, 3 wakes and 60 data requests per minute.

### Domain: is a `*.ts.net` Funnel hostname acceptable?

**Don't use one, and there is no need to.** Tesla requires the public key at
`https://<app domain>/.well-known/appspecific/com.tesla.3p.public-key.pem` and
says "the domain for this endpoint must match the root domain from the
allowed_origins"
([partner endpoints](https://developer.tesla.com/docs/fleet-api/endpoints/partner-endpoints)).

The docs say nothing about public suffixes. `ts.net` is on the
[Public Suffix List](https://publicsuffix.org/list/public_suffix_list.dat), so a
Funnel host's "root" would be the tailnet name. That might match, but it is
unverified, and the name shown to George during key pairing would be a
`*.ts.net` host.

Funnel would also make that host public, and changing the registered domain
means re-registering and re-pairing. Volta already serves the key from George's
own domain, so **the domain requirement is already met**. The MCP endpoint
itself has no Tesla domain requirement.

### Which commands need signing

Tesla's [command docs](https://developer.tesla.com/docs/fleet-api/endpoints/vehicle-commands)
say: "If a command is not signed, the vehicle will reject the request and
perform no action." The exceptions are most business vehicles and pre-2021
Model S/X.

| Command | Path |
|---|---|
| `door_lock`/`unlock`, `auto_conditioning_start`/`stop`, `set_temps`, `charge_start`/`stop`, `set_charge_limit`, `actuate_trunk`, `remote_start_drive` | Signed by `tesla-http-proxy` (all in commander except `remote_start_drive`) |
| `navigation_request` | **Plain REST.** In `pkg/proxy/command.go` (vehicle-command main, checked 2026-12-08) the proxy returns `ErrCommandUseRESTAPI` and forwards it unsigned. Commander can still route it through the proxy. |
| `navigation_gps_request`, `navigation_sc_request`, `navigation_waypoints_request` | Not handled by the proxy (`400 invalid_command`). Calling them directly over REST is unverified, so they are left out. |
| `wake_up` | Plain REST (commander already does this) |

The `navigation_request` body is the Android-share shape:

```json
{"type":"share_ext_content_raw","locale":"en-US","timestamp_ms":"…","value":{"android.intent.extra.TEXT":"<destination>"}}
```

This shape comes from community clients and older Tesla examples. **Verify it
against the current docs at stage 2.** Which OAuth scope it needs is also
undocumented; assume `vehicle_cmds`.

### Wake-up and battery

- Tesla: `vehicle_data` "makes a live call to the vehicle" and "should never be
  polled regularly". A sleeping car answers `408`.
- A wake "may take 10–60 seconds" and costs $0.02
  ([best practices](https://developer.tesla.com/docs/fleet-api/getting-started/best-practices)).
- The [2026-11-11 announcement](https://developer.tesla.com/docs/fleet-api/announcements)
  added `vehicle_data_cached`, which "never wakes" the car and omits location
  and drive state. It is a possible fallback if telemetry is stale, but it is
  still a billed data call.

The design keeps the car asleep:
- Agent reads never reach Tesla.
- Only a confirmed command can cause a wake: commander wakes once, only after
  an explicit asleep rejection, polls for up to 30 seconds, then retries once.
- Climate itself draws power, roughly a few kW while running. That is the
  user's explicit choice, and Tesla's own climate timeout still applies.

### Grok Bot connectivity

[Grok Bot MCP docs](https://docs.grok.com/grok-bot/mcp):
- Streamable HTTP, with legacy SSE as a fallback.
- Auth by OAuth 2.1 with PKCE, or a static Bearer token or custom headers.

[Grok Bot private networks](https://docs.grok.com/grok-bot/private-networks):
- **Connect Tailscale** lets bots reach MCP servers on a tailnet through a
  member's device, using the full MagicDNS name. Tailscale IPs and short names
  do not work.
- A tailnet admin must enable "Bot computers can reach". It is off by default.
- The Tailscale plan must support custom node attributes, and the tailnet
  policy must allow Grok Bot's app.

The grok.com consumer connectors are different: they require a public URL and
reject private addresses ([docs](https://docs.grok.com/grok/connectors)).

Tailscale itself: Serve is "available only within the tailnet", while Funnel is
public to "anyone … even if they don't use Tailscale"
([Serve](https://tailscale.com/kb/1312/serve), [Funnel](https://tailscale.com/kb/1223/funnel)).

So `tailscale serve` plus Connect Tailscale meets the "no public exposure"
rule. **Unverified:** no Grok Bot page explicitly shows a `tailscale serve` URL
working. That is inferred from the MagicDNS wording and is the first check in
stage 1.

## Candidate repos reviewed

Both repos were read only: nothing was built or run.

| | [supervised-nl/tesla-fleet-mcp](https://github.com/supervised-nl/tesla-fleet-mcp) @ `420c6e2` | [matthew-rutledge-dev/grokbot-vehicle-fleet](https://github.com/matthew-rutledge-dev/grokbot-vehicle-fleet) @ `bd23e94` |
|---|---|---|
| Shape | About 700 lines of TS, Streamable HTTP or stdio, MIT, 1 star | About 7,200 lines of TS, stdio only, MIT, 1 star, one maintainer, v0.9.3 |
| Command gating | **None in the server.** Every write goes straight to Tesla, including `door_unlock`, `remote_start_drive`, `erase_user_data` and the PIN clears. "Confirm" is only a prompt rule. | Confirm is a tool argument the **model sets itself** (`confirm: true` plus any 3-character `user_request`) |
| HTTP exposure | Binds `0.0.0.0`, `Access-Control-Allow-Origin: *`, no Origin or rebinding check. The bearer comparison is constant-time. | n/a (stdio) |
| Tokens | Plaintext JSON; refresh has no lock, so two requests can spend one single-use refresh token | Plaintext JSON, but atomic and locked, and rotation is persisted first |
| Signing | Uses the official proxy | Proxy for normal commands, plus its own protobuf signing for experimental commands (loads the private key in process) |
| Good ideas | – | Read-only by default, never auto-wakes, "outcome unknown, don't retry", coarse location, output scrubbing |

**Recommendation: write our own (done here as a thin adapter).**
- Forking the first repo means rewriting its security model.
- Forking the second means deleting about 80% of it (OAuth, token store,
  signing, rate limits) and keeping a second Tesla credential stack beside
  commander.
- Neither has a confirmation the model cannot satisfy.

The prototype borrows the second repo's good ideas.

## What this PR builds

[`cli/`](../cli/README.md): one dependency-free Bun program, `volta`. The
compiled binary needs no runtime.

- **Read tools:**
  - vehicles and status: battery, range in km and miles, charging, lock and
    sentry, climate, data age;
  - activity summary, recent drives, recent charges, battery health, personal
    records, mileage.

  Addresses, place names and coordinates are removed unless location sharing
  is on; drive paths are always removed. `get_vehicle_location` is opt-in.
- **Command tools,** off until `VOLTA_COMMANDS_ENABLED=true`:
  - lock, climate on and off, cabin temperature, charge start and stop,
    charge limit, `send_destination`;
  - every command takes two steps: request, then `confirm_command`.
- **How commands are confirmed:**
  - **CLI:** a `[y/N]` prompt; `--yes` is required without a terminal.
  - **`volta mcp`:** the agent host's per-tool approval on `confirm_command`.
  - **`volta serve`:** read-only by default. If commands are enabled there,
    they need out-of-band codes.
- **Disabled by default:** unlock, rear trunk, frunk and remote start. They
  are never offered by the CLI.
- **Security:**
  - per-machine pairing (`volta pair <CODE>`); the device token is encrypted
    at rest (AES-256-GCM, atomic writes, 0600);
  - `serve` listens on loopback only, needs a bearer token checked against a
    stored hash, and checks Host and Origin against allowlists;
  - the audit log never holds destinations, coordinates, codes or VINs.
- **Deploy files:** a hardened systemd unit and runbook in
  [`deploy/cli/`](../deploy/cli/README.md). Written, not deployed.

**Verified locally:**
- `bun test`: 62 tests against a loopback fake volta-api with synthetic
  fixtures, including spawning the real CLI.
- `tsc --noEmit`.
- `bun build --compile`.
- The **official MCP TypeScript SDK client (1.32.2)** against the compiled
  binary, over both transports:
  - **stdio (`volta mcp`):** listed tools, read the summary and drives, and a
    confirmed climate command reached the fake exactly once;
  - **HTTP (`volta serve`):** read-only by default, so only the 8 read tools
    were listed; a wrong bearer got 401;
  - no addresses or coordinates appeared in any history output.

**Not verified:**
- Grok Bot itself.
- A real volta-api.
- `tailscale serve` in front of it.
- Tesla's acceptance of `navigation_request`.
- Any vehicle.

## Blockers and decisions

1. **Command consent (George).** The current grant is read-only. Add the
   command scopes to the existing app, then use Volta's existing **Enable
   vehicle controls** consent-upgrade flow.
2. **`share_destination` does not exist yet (engineering, stage 2).** Add it to
   commander's allowlist (forwarded as `navigation_request`) and to volta-api's
   command list.
3. **Grok Bot's Tailscale access (George).** Check that the Tailscale plan
   supports custom node attributes and enable Grok Bot's "Connect Tailscale".
   If that is unavailable, the fallback is a public tunnel, which the backend's
   tailnet-only policy rules out without a separate explicit decision.
4. **Data leaving the house (George).** Anything a tool returns goes to the
   agent's model provider: xAI for Grok Bot, or Anthropic or OpenAI for local
   agents.
   Volta's data rule forbids sending addresses or coordinates to third-party
   services. Within that rule:
   - `get_vehicle_location` stays off unless George opts in.
   - `send_destination` sends the destination text, which the user typed into
     the agent anyway, to Tesla for the car's own navigation.
   George should explicitly approve both data flows.
5. **Confirmation per front end.**
   - **CLI and local agents:** a real human gate already exists, either the
     terminal `[y/N]` or the agent host's approval prompt on `confirm_command`.
     George must keep that prompt on "ask every time".
   - **Grok Bot:** no such gate is known. `volta serve` therefore stays
     read-only unless stage 3 adds a channel to George's phone. The prototype's
     notifier only writes codes to a local file.
6. **Prompt injection is the main risk for remote agents.** Grok Bot reads web
   pages and documents, and the tool instructions alone can't stop it from
   confirming a command. That is why `volta serve` is read-only by default and
   high-risk commands are off everywhere.

## Cost

Reads cost **$0** at Tesla. Commands cost $0.001 each. A command to a sleeping
car adds one wake ($0.02) and a few wake-state checks ($0.002 each), about
**$0.03 in total**.

| Usage | Estimate per month |
|---|---|
| 10 commands/day, half needing a wake | 300 × $0.001 + 150 × ~$0.03 ≈ **$4.80** |
| 3 commands/day, all needing a wake | 90 × ~$0.031 ≈ **$2.80** |

This shares the $10 monthly discount and commander's existing budget guard with
Fleet Telemetry. The marginal cost depends on how much of the credit telemetry
already uses. There is no subscription.

## George's one-time manual steps

None of these have been done by this work.

1. **Tesla developer portal:** on the existing Volta app, add the scopes
   **Vehicle Commands** and **Vehicle Charging Management**. Do not create a
   new app.
2. **Virtual key:** in the Tesla app, check under Locks that Volta's key is
   listed for the car. If it isn't, open `https://tesla.com/_ak/<registered
   domain>` on the phone and approve it.
3. **Billing:** confirm the Fleet API billing cap still fits the usage above.
4. **Consent:** in Volta, tap **Enable vehicle controls** (Controls, or the
   Tesla account screen) and approve the new scopes on Tesla's page. (Only after stage 2 is deployed.)
5. **Each machine** (laptop, mac-mini): install `volta`, run
   `volta setup <volta-api tailnet URL>`, then `volta pair <CODE>` with a
   code from the volta-api pairing CLI on the server. For agents, run
   `claude mcp add volta -- volta mcp`, or the T3 Code or Codex equivalent.
   Keep `confirm_command` on "ask every time".
6. **Tailscale and Grok Bot:**
   - enable Grok Bot's **Connect Tailscale**;
   - turn on "Bot computers can reach";
   - add an ACL that lets the bot device reach **only** the `volta serve`
     `tailscale serve` port.
7. **Grok Bot connector:** add `https://<host>.<tailnet>.ts.net:<port>/mcp`
   with header `Authorization: Bearer <secret>`. Paste the secret from the
   0600 file written by `volta new-bearer` on the server, never
   through chat.
8. **Decisions:** location sharing (yes or no), and whether Grok Bot should
   ever get commands (stage 3). High-risk commands stay off.

## Staged build plan

| Stage | Scope | Exit check |
|---|---|---|
| 0, this PR | Feasibility doc; `volta` CLI with stdio MCP and tailnet HTTP MCP; deploy files; all on fakes | Local tests, compiled binary, SDK end-to-end over both transports (done) |
| 1, read-only | On George's machines: `volta setup` + `volta pair`, then `claude mcp add volta -- volta mcp`. On the server: [deploy/cli](../deploy/cli/README.md) (systemd + `tailscale serve`), and connect Grok Bot. Commands off. | `volta status` works on a laptop away from home; Grok Bot answers a battery or history question over the tailnet; the URL is unreachable from outside the tailnet |
| 2, commands | Commander and volta-api: add `share_destination` (→ `navigation_request` REST pass-through) with tests. George completes steps 1–4. Enable commander's commands overlay and set `VOLTA_COMMANDS_ENABLED=true` for the CLI and local agents. | George-observed lock, climate and navigation from the CLI; audit and receipts match |
| 3, Grok Bot commands (optional) | A notifier to George's phone (tailnet ntfy, or Volta app approvals), then commands on `volta serve` with out-of-band codes | A code reaches the phone; a wrong code is refused; expiry works |
| 4, optional | OAuth 2.1 for the connector instead of a static bearer; MCP elicitation for confirmation if Grok Bot supports it; a separate decision on any high-risk command | Separate review per item |
