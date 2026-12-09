// Settings come from $VOLTA_HOME/config.env (KEY=VALUE lines, also usable as a
// systemd EnvironmentFile), overridden by the process environment.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HIGH_RISK_TOOLS, type ConfirmationMode } from './commands';
import { checkApiUrl } from './volta';

export type Mode = 'cli' | 'stdio' | 'serve';

export type Config = {
  home: string;
  apiUrl: string;
  commandsEnabled: boolean;
  confirmation: ConfirmationMode;
  highRisk: Set<string>;
  shareLocation: boolean;
  defaultVehicleId: number | null;
  timeZone: string;
  notifyFile: string | null;
  hostname: string;
  port: number;
  allowedHosts: Set<string>;
  allowedOrigins: Set<string>;
};

const KEYS = new Set([
  'VOLTA_HOME', 'VOLTA_API_URL', 'VOLTA_ENCRYPTION_KEY', 'VOLTA_COMMANDS_ENABLED', 'VOLTA_CONFIRMATION',
  'VOLTA_ENABLE_HIGH_RISK', 'VOLTA_SHARE_LOCATION', 'VOLTA_VEHICLE_ID', 'VOLTA_TIME_ZONE', 'VOLTA_NOTIFY_FILE',
  'VOLTA_MCP_LISTEN', 'VOLTA_MCP_ALLOWED_HOSTS', 'VOLTA_MCP_ALLOWED_ORIGINS',
]);

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (!m) throw new Error(`config.env line ${i + 1}: expected KEY=VALUE`);
    const [, key, value] = m as unknown as [string, string, string];
    if (!KEYS.has(key)) throw new Error(`config.env line ${i + 1}: unknown setting ${key}`);
    out[key] = value.replace(/^(['"])(.*)\1$/, '$2');
  });
  return out;
}

export function voltaHome(env: Record<string, string | undefined>) {
  return env.VOLTA_HOME || join(homedir(), '.config', 'volta-cli');
}

// File settings first, then the environment on top.
export function settings(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const home = voltaHome(env);
  let file: Record<string, string> = {};
  try { file = parseEnvFile(readFileSync(join(home, 'config.env'), 'utf8')); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { ...file, ...Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('VOLTA_'))), VOLTA_HOME: home };
}

const list = (v: string | undefined) => (v ?? '').split(',').map(s => s.trim()).filter(Boolean);
const flag = (v: string | undefined, name: string) => {
  if (v === undefined || v === '' || v === 'false') return false;
  if (v === 'true') return true;
  throw new Error(`${name} must be true or false`);
};

export function loadConfig(s: Record<string, string | undefined>, mode: Mode): Config {
  const [hostname = '', portText = ''] = (s.VOLTA_MCP_LISTEN ?? '127.0.0.1:8860').split(/:(?=\d+$)/);
  // Loopback only. `tailscale serve` (tailnet-only HTTPS) proxies to it.
  if (!['127.0.0.1', '::1', 'localhost'].includes(hostname)) throw new Error('VOLTA_MCP_LISTEN must be a loopback address');
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('VOLTA_MCP_LISTEN needs a port');

  // The CLI asks at the terminal and an agent host asks before each tool call,
  // so in-conversation confirmation is the default there. A remote HTTP client
  // (Grok Bot) gets out-of-band codes by default.
  const confirmation = (s.VOLTA_CONFIRMATION ?? (mode === 'serve' ? 'out_of_band' : 'chat')) as ConfirmationMode;
  if (confirmation !== 'chat' && confirmation !== 'out_of_band') throw new Error('VOLTA_CONFIRMATION must be chat or out_of_band');
  const commandsEnabled = flag(s.VOLTA_COMMANDS_ENABLED, 'VOLTA_COMMANDS_ENABLED');
  const highRisk = new Set(list(s.VOLTA_ENABLE_HIGH_RISK));
  for (const name of highRisk) if (!HIGH_RISK_TOOLS.includes(name)) throw new Error(`VOLTA_ENABLE_HIGH_RISK: unknown command ${name}`);
  if (highRisk.size && !commandsEnabled) throw new Error('VOLTA_ENABLE_HIGH_RISK needs VOLTA_COMMANDS_ENABLED=true');

  const vehicle = s.VOLTA_VEHICLE_ID;
  const defaultVehicleId = vehicle ? Number(vehicle) : null;
  if (defaultVehicleId !== null && (!Number.isInteger(defaultVehicleId) || defaultVehicleId < 1)) throw new Error('VOLTA_VEHICLE_ID must be a positive integer');

  const timeZone = s.VOLTA_TIME_ZONE || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone }); } catch { throw new Error('VOLTA_TIME_ZONE must be an IANA time zone'); }

  if (!s.VOLTA_API_URL) throw new Error('VOLTA_API_URL is not set (run `volta setup <url>`)');
  return {
    home: s.VOLTA_HOME ?? voltaHome({}),
    apiUrl: checkApiUrl(s.VOLTA_API_URL),
    commandsEnabled, confirmation, highRisk,
    shareLocation: flag(s.VOLTA_SHARE_LOCATION, 'VOLTA_SHARE_LOCATION'),
    defaultVehicleId, timeZone,
    notifyFile: s.VOLTA_NOTIFY_FILE || null,
    hostname, port,
    allowedHosts: new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...list(s.VOLTA_MCP_ALLOWED_HOSTS).map(h => h.toLowerCase())]),
    allowedOrigins: new Set(list(s.VOLTA_MCP_ALLOWED_ORIGINS)),
  };
}
