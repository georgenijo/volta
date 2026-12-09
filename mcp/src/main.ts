#!/usr/bin/env bun
// volta-mcp: Volta's data for Grok Bot, as a Streamable HTTP MCP server on
// loopback, published tailnet-only with `tailscale serve`. Set up with
// deploy/mcp/install.sh.
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig, settings } from './config';
import { FileNotifier } from './notify';
import { SecretStore, loadKey, sha256Hex } from './secrets';
import { createHandler } from './server';
import { Tools } from './tools';
import { HttpVoltaApi, checkApiUrl, pairDevice } from './volta';

const USAGE = `Usage: volta-mcp <command>

  serve                       Run the MCP server (what the systemd unit runs)
  pair <CODE> [--name NAME]   Pair with a code from volta-api's \`bun run cli pair\`
  new-bearer <out-file>       Mint the bearer Grok Bot sends (0600 file; the server keeps its hash)
  check                       Read the car's status through volta-api once

Settings: $VOLTA_HOME/config.env (see mcp/README.md).`;

class UsageError extends Error {}
// Exit status 3 tells the installer that pairing is still needed.
class NotPaired extends Error {}

async function store(home: string, envKey: string | undefined, create = false) {
  return new SecretStore(home, await loadKey(home, envKey, create));
}

async function build() {
  const s = settings(process.env);
  const config = loadConfig(s);
  let state;
  try { state = await (await store(config.home, s.VOLTA_ENCRYPTION_KEY)).load(); } catch (error) {
    if (error instanceof Error && error.message.includes('volta-mcp pair')) throw new NotPaired('Not paired yet: run `volta-mcp pair <CODE>`');
    throw error;
  }
  if (!state.voltaDeviceToken) throw new NotPaired('Not paired yet: run `volta-mcp pair <CODE>`');
  const token = state.voltaDeviceToken;
  const auditPath = join(config.home, 'audit.jsonl');
  // Audit lines hold the tool, command name, a short reference and the
  // outcome: never destinations, coordinates, codes, tokens or VINs.
  const audit = (event: object) => appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', { mode: 0o600 });
  const tools = new Tools({
    api: new HttpVoltaApi(config.apiUrl, () => token),
    commandsEnabled: config.commandsEnabled,
    notifier: config.notifyFile ? new FileNotifier(config.notifyFile) : null,
    confirmation: config.confirmation,
    highRisk: config.highRisk,
    shareLocation: config.shareLocation,
    defaultVehicleId: config.defaultVehicleId,
    timeZone: config.timeZone,
    now: Date.now,
    audit,
  });
  return { config, state, tools };
}

async function main(argv: string[]) {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case 'serve': {
      const { tools, config, state } = await build();
      if (!state.bearerSha256) throw new Error('No bearer yet: run `volta-mcp new-bearer <out-file>`');
      const server = Bun.serve({
        hostname: config.hostname, port: config.port,
        fetch: createHandler({ tools, bearerSha256: () => state.bearerSha256, allowedHosts: config.allowedHosts, allowedOrigins: config.allowedOrigins, now: Date.now }),
      });
      console.error(`volta-mcp on ${server.hostname}:${server.port} (commands: ${config.commandsEnabled ? config.confirmation : 'off'}, location: ${config.shareLocation})`);
      return new Promise<void>(() => {});
    }
    case 'pair': {
      const code = args[0]?.toUpperCase();
      if (!code) throw new UsageError('pair <CODE> [--name NAME]');
      const name = args[1] === '--name' && args[2] ? args[2] : 'Grok Bot (volta-mcp)';
      const s = settings(process.env);
      if (!s.VOLTA_API_URL) throw new Error('VOLTA_API_URL is not set in config.env');
      const result = await pairDevice(checkApiUrl(s.VOLTA_API_URL), code, name);
      const st = await store(s.VOLTA_HOME!, s.VOLTA_ENCRYPTION_KEY, true);
      await st.save({ ...await st.load(), voltaDeviceToken: result.token });
      return console.log(`Paired as "${name}"${result.deviceId ? ` (volta-api device ${result.deviceId})` : ''}; token stored encrypted.`);
    }
    case 'new-bearer': {
      if (!args[0]) throw new UsageError('new-bearer <out-file>');
      const s = settings(process.env);
      const bearer = randomBytes(32).toString('base64url');
      const file = await open(args[0], 'wx', 0o600); // never overwrites
      try {
        try { await file.writeFile(bearer + '\n'); } finally { await file.close(); }
        const st = await store(s.VOLTA_HOME!, s.VOLTA_ENCRYPTION_KEY, true);
        await st.save({ ...await st.load(), bearerSha256: sha256Hex(bearer) });
      } catch (error) {
        // Never leave a token file whose hash the server doesn't have.
        await unlink(args[0]).catch(() => {});
        throw error;
      }
      return console.log(`Bearer written to ${args[0]} (0600); the server stores only its hash. Restart volta-mcp to apply.`);
    }
    case 'check': {
      const { tools } = await build();
      const r = await tools.call('get_vehicle_status', {});
      const d = r.structuredContent as Record<string, any>;
      if (r.isError) throw new Error(`volta-api read failed: ${d.message} (${d.error})`);
      const age = d.dataAgeSeconds == null ? 'unknown age' : `${Math.round(d.dataAgeSeconds / 60)} min old`;
      return console.log(`OK: vehicle ${d.vehicleId}, battery ${d.battery.percent ?? '?'}%, ${d.state}, data ${age}`);
    }
    case undefined: case 'help': case '--help': case '-h':
      return console.log(USAGE);
    default:
      throw new UsageError(`Unknown command: ${cmd}`);
  }
}

main(process.argv.slice(2)).catch(error => {
  if (error instanceof UsageError) { console.error(`${error.message}\n\n${USAGE}`); process.exit(2); }
  console.error(`volta-mcp: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(error instanceof NotPaired ? 3 : 1);
});
