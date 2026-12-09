#!/usr/bin/env bun
// volta: Volta from the terminal, as a local MCP server for agent hosts, or as
// a tailnet-only Streamable HTTP MCP server for remote agents (Grok Bot).
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, open, rename, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { loadConfig, parseEnvFile, settings, voltaHome, type Config, type Mode } from './config';
import { FileNotifier } from './notify';
import { SecretStore, loadKey, sha256Hex } from './secrets';
import { createHandler } from './server';
import { serveStdio } from './stdio';
import { Tools, type ToolResult } from './tools';
import { HttpVoltaApi, checkApiUrl, pairDevice } from './volta';

const USAGE = `Usage: volta <command> [args]

Setup
  setup <api-url> [--vehicle N]   Point this machine at volta-api (writes config.env)
  pair <CODE> [--name NAME]       Pair with a code from \`bun run cli pair\` on the server

Read (recorded data; never wakes the car)
  status [--json]                 Battery, range, charging, lock, climate
  vehicles | location | battery | records
  summary [today|7d|30d]          Distance, energy, efficiency, cost
  drives [N] | charges [N]        Latest N (default 10, max 25)
  mileage [day|week|month]

Commands (need VOLTA_COMMANDS_ENABLED=true; asks before sending, --yes to skip)
  lock | climate on|off | temp <C> | charge start|stop | charge-limit <PCT>
  nav <destination...>

Agents
  mcp                             MCP over stdio for Claude Code, T3 Code, Codex
  serve                           Streamable HTTP MCP on loopback, for tailscale serve
  new-bearer <out-file>           Mint the bearer secret \`serve\` requires
  set-device-token                Store a device token read from stdin
`;

class UsageError extends Error {}

async function store(home: string, env: Record<string, string | undefined>, create = false) {
  return new SecretStore(home, await loadKey(home, env.VOLTA_ENCRYPTION_KEY, create));
}

async function build(mode: Mode) {
  const s = settings(process.env);
  const config = loadConfig(s, mode);
  const state = await (await store(config.home, s)).load();
  if (!state.voltaDeviceToken) throw new Error('Not paired: run `volta pair <code>`');
  const token = state.voltaDeviceToken;
  const auditPath = join(config.home, 'audit.jsonl');
  // Audit lines hold the tool, command name, a short reference and the
  // outcome: never destinations, coordinates, codes, tokens or VINs.
  const audit = (event: object) => appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), via: mode, ...event }) + '\n', { mode: 0o600 });
  const tools = new Tools({
    api: new HttpVoltaApi(config.apiUrl, () => token),
    commandsEnabled: config.commandsEnabled,
    notifier: config.notifyFile ? new FileNotifier(config.notifyFile) : null,
    confirmation: mode === 'cli' ? 'chat' : config.confirmation,
    // High-risk commands are only ever offered to MCP clients, with codes.
    highRisk: mode === 'cli' ? new Set() : config.highRisk,
    shareLocation: config.shareLocation,
    defaultVehicleId: config.defaultVehicleId,
    timeZone: config.timeZone,
    now: Date.now,
    audit,
  });
  return { config, state, tools };
}

function out(r: ToolResult) {
  if (r.isError) {
    const e = r.structuredContent as { error?: string; message?: string };
    throw new Error(`${e.message ?? 'Failed'} (${e.error ?? 'error'})`);
  }
  console.log(JSON.stringify(r.structuredContent, null, 2));
}

function statusLine(d: Record<string, any>, config: Config) {
  const age = d.dataAgeSeconds == null ? 'age unknown' : d.dataAgeSeconds < 120 ? 'just now' : d.dataAgeSeconds < 7200 ? `${Math.round(d.dataAgeSeconds / 60)} min ago` : `${Math.round(d.dataAgeSeconds / 3600)} h ago`;
  const range = config.timeZone.startsWith('America/') ? `${d.range.ratedMiles ?? '?'} mi` : `${d.range.ratedKm == null ? '?' : Math.round(d.range.ratedKm)} km`;
  const charging = d.charging.state === 'charging' ? `, charging at ${d.charging.powerKw ?? '?'} kW` : d.charging.state ? `, ${d.charging.state}` : '';
  const lock = d.security.locked == null ? 'lock unknown' : d.security.locked ? 'locked' : 'UNLOCKED';
  const climate = d.climate.on == null ? '' : d.climate.on ? ', climate on' : ', climate off';
  return `${d.battery.percent ?? '?'}% (${range})${charging}, ${lock}${climate}, ${d.state} — data ${age}`;
}

async function ask(question: string) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return /^y(es)?$/i.test((await rl.question(question)).trim()); } finally { rl.close(); }
}

async function command(tool: string, args: Record<string, unknown>, yes: boolean) {
  const { tools, config } = await build('cli');
  if (!config.commandsEnabled) throw new Error('Vehicle commands are off. Set VOLTA_COMMANDS_ENABLED=true in config.env to allow them.');
  const req = await tools.call(tool, args);
  if (req.isError) return out(req);
  const { confirmation_id: id, summary } = req.structuredContent as { confirmation_id: string; summary: string };
  if (!yes) {
    if (!process.stdin.isTTY) {
      await tools.call('cancel_command', { confirmation_id: id });
      throw new Error('Refusing to send without a terminal to confirm on; pass --yes');
    }
    if (!await ask(`${summary}? [y/N] `)) {
      await tools.call('cancel_command', { confirmation_id: id });
      console.error('Cancelled; nothing was sent.');
      return;
    }
  }
  const r = await tools.call('confirm_command', { confirmation_id: id });
  out(r);
}

async function setup(args: string[]) {
  const [url, ...rest] = args;
  if (!url) throw new UsageError('setup <api-url> [--vehicle N]');
  const values: Record<string, string> = { VOLTA_API_URL: checkApiUrl(url) };
  if (rest[0] === '--vehicle' && rest[1]) values.VOLTA_VEHICLE_ID = rest[1];
  else if (rest.length) throw new UsageError('setup <api-url> [--vehicle N]');
  const home = voltaHome(process.env);
  const path = join(home, 'config.env');
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(l => l.trim() && !Object.keys(values).some(k => l.startsWith(`${k}=`))) : ['# volta CLI settings; see cli/README.md'];
  const text = [...lines, ...Object.entries(values).map(([k, v]) => `${k}=${v}`)].join('\n') + '\n';
  parseEnvFile(text); // validates before writing
  await mkdir(home, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
  await rename(tmp, path);
  await chmod(home, 0o700);
  console.log(`Saved ${path}`);
}

async function pair(args: string[]) {
  const code = args[0]?.toUpperCase();
  if (!code) throw new UsageError('pair <CODE> [--name NAME]');
  const name = args[1] === '--name' && args[2] ? args[2] : `volta-cli on ${hostname()}`;
  const s = settings(process.env);
  if (!s.VOLTA_API_URL) throw new Error('Run `volta setup <api-url>` first');
  const result = await pairDevice(checkApiUrl(s.VOLTA_API_URL), code, name);
  const st = await store(s.VOLTA_HOME!, s, true);
  await st.save({ ...await st.load(), voltaDeviceToken: result.token });
  console.log(`Paired as "${name}"${result.deviceId ? ` (device ${result.deviceId}; revoke on the server with \`bun run cli revoke ${result.deviceId}\`)` : ''}. Token stored encrypted.`);
}

async function main(argv: string[]) {
  const yes = argv.includes('--yes');
  const json = argv.includes('--json');
  const [cmd, ...args] = argv.filter(a => a !== '--yes' && a !== '--json');
  const n = (v: string | undefined, fallback: number) => v === undefined ? fallback : Number(v);
  const read = async (tool: string, a: Record<string, unknown> = {}) => out(await (await build('cli')).tools.call(tool, a));

  switch (cmd) {
    case 'setup': return setup(args);
    case 'pair': return pair(args);
    case 'status': {
      const { tools, config } = await build('cli');
      const r = await tools.call('get_vehicle_status', {});
      if (json || r.isError) return out(r);
      return console.log(statusLine(r.structuredContent!, config));
    }
    case 'vehicles': return read('list_vehicles');
    case 'location': {
      const { tools, config } = await build('cli');
      if (!config.shareLocation) throw new Error('Location is off. Set VOLTA_SHARE_LOCATION=true in config.env to allow it.');
      return out(await tools.call('get_vehicle_location', {}));
    }
    case 'battery': return read('get_battery_health');
    case 'records': return read('get_records');
    case 'summary': return read('get_activity_summary', { range: args[0] ?? '7d' });
    case 'drives': return read('get_recent_drives', { limit: n(args[0], 10) });
    case 'charges': return read('get_recent_charges', { limit: n(args[0], 10) });
    case 'mileage': return read('get_mileage', { bucket: args[0] ?? 'month' });
    case 'lock': return command('lock_vehicle', {}, yes);
    case 'climate':
      if (args[0] !== 'on' && args[0] !== 'off') throw new UsageError('climate on|off');
      return command(args[0] === 'on' ? 'start_climate' : 'stop_climate', {}, yes);
    case 'temp': return command('set_cabin_temperature', { celsius: Number(args[0]) }, yes);
    case 'charge':
      if (args[0] !== 'start' && args[0] !== 'stop') throw new UsageError('charge start|stop');
      return command(args[0] === 'start' ? 'start_charging' : 'stop_charging', {}, yes);
    case 'charge-limit': return command('set_charge_limit', { percent: Number(args[0]) }, yes);
    case 'nav': return command('send_destination', { destination: args.join(' ') }, yes);
    case 'mcp': {
      const { tools } = await build('stdio');
      return serveStdio(tools);
    }
    case 'serve': {
      const { tools, config, state } = await build('serve');
      if (!state.bearerSha256) throw new Error('No bearer yet: run `volta new-bearer <out-file>`');
      const server = Bun.serve({
        hostname: config.hostname, port: config.port,
        fetch: createHandler({ tools, bearerSha256: () => state.bearerSha256, allowedHosts: config.allowedHosts, allowedOrigins: config.allowedOrigins, now: Date.now }),
      });
      console.error(`volta serve on ${server.hostname}:${server.port} (commands: ${config.commandsEnabled ? config.confirmation : 'off'}, high-risk: ${[...config.highRisk].join(',') || 'none'}, location: ${config.shareLocation})`);
      return new Promise<void>(() => {});
    }
    case 'new-bearer': {
      if (!args[0]) throw new UsageError('new-bearer <out-file>');
      const s = settings(process.env);
      const bearer = randomBytes(32).toString('base64url');
      const file = await open(args[0], 'wx', 0o600); // never overwrites
      try { await file.writeFile(bearer + '\n'); } finally { await file.close(); }
      const st = await store(s.VOLTA_HOME!, s, true);
      await st.save({ ...await st.load(), bearerSha256: sha256Hex(bearer) });
      return console.log(`Bearer written to ${args[0]}; only its hash is stored. Restart \`volta serve\` to apply.`);
    }
    case 'set-device-token': {
      const s = settings(process.env);
      const token = (await Bun.stdin.text()).trim();
      if (token.length < 16 || /\s/.test(token)) throw new Error('Expected one device token on stdin');
      const st = await store(s.VOLTA_HOME!, s, true);
      await st.save({ ...await st.load(), voltaDeviceToken: token });
      return console.log('Device token stored encrypted.');
    }
    case undefined: case 'help': case '--help': case '-h':
      return console.log(USAGE);
    default:
      throw new UsageError(`Unknown command: ${cmd}`);
  }
}

main(process.argv.slice(2)).catch(error => {
  if (error instanceof UsageError) { console.error(`${error.message}\n\n${USAGE}`); process.exit(2); }
  console.error(`volta: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
