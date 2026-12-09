# Volta for Grok Bot: setup

Grok Bot reads your car's battery, charging and driving history from Volta,
from anywhere. It reaches the server over your tailnet: nothing is public, and
Funnel is never used. It's read-only: no vehicle commands, and no location
unless you turn it on.

## 1. On the server (one command)

From a checkout of `main` on the machine that runs volta-api:

```sh
sudo deploy/mcp/install.sh            # add --port N to use a port other than 8862 (remembered)
```

It builds and installs `volta-mcp` and pairs it with volta-api automatically.
It also creates Grok Bot's token, starts the `volta-mcp` service on loopback,
and publishes it with `tailscale serve`. Then it checks the whole path through
the tailnet URL and prints what to paste into Grok Bot.

- **Rerunning:** safe. Finished steps are kept.
- **Preview:** `--dry-run` shows the plan without changing anything.
- **Remove:** `--uninstall` (no `--port` needed; it removes only its own
  `tailscale serve` route).

## 2. In Tailscale and Grok Bot (about 5 minutes)

1. **Grok Bot:** open **Settings → Connect Tailscale**, sign in to your
   tailnet, and allow "Bot computers can reach". This needs a Tailscale plan
   with custom node attributes.
2. **Tailscale admin console:** approve Grok Bot's device. Allow it only this
   server on the port the installer printed:

   ```json
   { "grants": [ { "src": ["<grok-bot device or tag>"], "dst": ["<server>"], "ip": ["tcp:8862"] } ] }
   ```

3. **Grok Bot:** add an MCP connector:
   - **URL:** the `https://<server>.<tailnet>.ts.net:8862/mcp` address the
     installer printed.
   - **Header:** `Authorization: Bearer <token>`. Get the token on the server
     with `sudo cat /var/lib/volta-mcp/grok-bearer` and paste it straight into
     Grok Bot.
4. Ask Grok: "How's my car's battery?" or "How efficient were my drives this
   week?"

## Changing things later

- **New token:** `sudo rm /var/lib/volta-mcp/grok-bearer && sudo deploy/mcp/install.sh`,
  then paste the new token into Grok Bot.
- **Share location** (Grok, and so xAI, would see where the car is): add
  `VOLTA_SHARE_LOCATION=true` to `/var/lib/volta-mcp/config.env`, then run
  `sudo systemctl restart volta-mcp`.
- **Cut off access:** `sudo deploy/mcp/install.sh --uninstall`. Then revoke
  the "Grok Bot (volta-mcp)" device in volta-api (`bun run cli devices`, then
  `bun run cli revoke <id>`).
