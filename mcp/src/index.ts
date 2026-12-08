// volta-mcp: Streamable HTTP MCP server over volta-api for agent clients
// (Grok Bot). Loopback only; publish it tailnet-only with `tailscale serve`.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config';
import { FileNotifier } from './notify';
import { SecretStore, parseKey } from './secrets';
import { createHandler } from './server';
import { Tools } from './tools';
import { HttpVoltaApi } from './volta';

const config = loadConfig(process.env);
const store = new SecretStore(config.dataDir, parseKey(process.env.VOLTA_MCP_ENCRYPTION_KEY));
const state = await store.load();
if (!state.voltaDeviceToken || !state.bearerSha256) {
  console.error('volta-mcp: run `bun src/cli.ts set-device-token` and `bun src/cli.ts new-bearer <file>` first');
  process.exit(1);
}
const deviceToken = state.voltaDeviceToken;
const auditPath = join(config.dataDir, 'audit.jsonl');
// Audit lines hold the tool, command name, a short reference and the outcome:
// never destinations, coordinates, codes, tokens or VINs.
const audit = (event: object) => appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', { mode: 0o600 });

const tools = new Tools({
  api: new HttpVoltaApi(config.apiUrl, () => deviceToken),
  commandsEnabled: config.commandsEnabled,
  notifier: config.notifyFile ? new FileNotifier(config.notifyFile) : null,
  confirmation: config.confirmation,
  highRisk: config.highRisk,
  shareLocation: config.shareLocation,
  defaultVehicleId: config.defaultVehicleId,
  now: Date.now,
  audit,
});

const server = Bun.serve({
  hostname: config.hostname,
  port: config.port,
  fetch: createHandler({ tools, bearerSha256: () => state.bearerSha256, allowedHosts: config.allowedHosts, allowedOrigins: config.allowedOrigins, now: Date.now }),
});
console.log(`volta-mcp listening on ${server.hostname}:${server.port} (commands: ${config.commandsEnabled ? config.confirmation : 'off'}, high-risk enabled: ${[...config.highRisk].join(',') || 'none'}, location: ${config.shareLocation})`);
