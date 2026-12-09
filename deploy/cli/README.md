# Deploying `volta serve` (Grok Bot, tailnet-only)

Not deployed yet. Each step below needs the owner's go-ahead. Nothing here is
public: `volta serve` listens on loopback, `tailscale serve` publishes it to the
tailnet only, and Grok Bot reaches it by joining the tailnet. Never use Funnel.

## On the server

```sh
# 1. Build and install the binary (from a checkout of main).
cd cli && bun install --frozen-lockfile && bun run build
sudo install -m 0755 dist/volta /usr/local/bin/volta
sudo useradd --system --no-create-home --shell /usr/sbin/nologin volta-cli

# 2. Configure (volta-api on loopback; read-only is the default).
sudo install -d -m 0700 -o volta-cli -g volta-cli /var/lib/volta-cli
sudo -u volta-cli env VOLTA_HOME=/var/lib/volta-cli volta setup http://127.0.0.1:8081
# Add the tailnet name and port Grok Bot will use, e.g.
#   VOLTA_MCP_ALLOWED_HOSTS=<host>.<tailnet>.ts.net:<port>
sudoedit /var/lib/volta-cli/config.env

# 3. Pair: make a code with volta-api's CLI, then redeem it as volta-cli.
#    (the volta-api pairing CLI prints a one-time 8-character code)
sudo -u volta-cli env VOLTA_HOME=/var/lib/volta-cli volta pair <CODE> --name "grok-bot (server)"

# 4. Bearer for Grok Bot: written to a 0600 file, only its hash is kept.
sudo -u volta-cli env VOLTA_HOME=/var/lib/volta-cli volta new-bearer /var/lib/volta-cli/grok-bearer

# 5. Service and tailnet-only HTTPS on an unused serve port.
sudo install -m 0644 deploy/cli/volta-serve.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now volta-serve
sudo tailscale serve --bg --https=<port> http://127.0.0.1:8860
```

Check that it works:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<host>.<tailnet>.ts.net:<port>/mcp   # 401 (no bearer)
tailscale serve status                                                                     # route listed, no Funnel
```

If every request through `tailscale serve` returns 403 `host_not_allowed`, the
proxy is forwarding a different `Host` header. Add the value it sends to
`VOLTA_MCP_ALLOWED_HOSTS`.

## Tailnet and Grok Bot (owner)

1. In Grok Bot, turn on **Connect Tailscale** and allow "Bot computers can
   reach". This needs a Tailscale plan with custom node attributes.
2. Add a tailnet policy rule that lets only Grok Bot's device reach the server
   on `<port>`. The rule names are placeholders until the device exists:

   ```json
   { "grants": [ { "src": ["<grok-bot device or tag>"], "dst": ["<server tag>"], "ip": ["tcp:<port>"] } ] }
   ```

3. Add the connector to Grok Bot:
   - URL: `https://<host>.<tailnet>.ts.net:<port>/mcp`
   - Header: `Authorization: Bearer <contents of grok-bearer>`

   Copy the bearer straight from the server file into Grok Bot's settings, not
   through a chat.

To revoke access: `volta new-bearer` (then restart the service) cuts off the
connector. `bun run cli revoke <device id>` in volta-api cuts off the device
token.
